"""Replay a recorded session through the normal order-flow pipeline.

ReplaySource is an ordinary Source (same callbacks as Binance or the simulator), so the footprint,
DOM, heatmap and CVD are built by the same code as live. A ReplayClock maps wall time to session time
at 1x-60x; pause and seek work while playing. Seeking rebuilds the stream: footprint bars from the
trades before the target, the book as of the target, and the heatmap columns of the minutes before it.

Open one with source "replay" and the session id as the symbol (or a plain symbol such as BTCUSDT for
its newest recording).
"""
from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable, Optional

from .core import Book, HeatmapHistory, Trade, auto_step
from .recorder import DELTA, SNAP, SessionReader, list_sessions, session_path, valid_session_id

log = logging.getLogger(__name__)

SPEEDS = (0.25, 0.5, 1, 2, 5, 10, 20, 30, 60)
MAX_SPEED = 60.0
WINDOW_MS = 20_000          # how much session time is read from disk at once
MAX_BATCH = 20_000          # trades handed over per loop step
MAX_QUEUE = 200_000         # events held ahead of the clock; near it, reads shrink to 1 s slices
                            # so one dense window cannot overshoot the cap by a whole window
HISTORY_MAX_MS = 4 * 3_600_000
HEAT_PRIME_MS = 10 * 60_000

_root: Optional[Path] = None


def set_root(root: Path) -> None:
    global _root
    _root = root


def get_root() -> Path:
    if _root is None:
        from ..config import data_dir
        return data_dir() / "orderflow" / "recordings"
    return _root


def resolve_session(name: str, root: Optional[Path] = None) -> Path:
    root = root or get_root()
    name = name.strip().upper()
    if valid_session_id(name) and session_path(root, name).exists():
        return session_path(root, name)
    sym = name.replace("/", "").replace("-", "")
    matches = [m for m in list_sessions(root) if str(m.get("symbol", "")).upper() == sym and m.get("trades")]
    if matches:
        return session_path(root, matches[0]["id"])  # newest first
    raise ValueError(f"no recorded session '{name}'")


class ReplayClock:
    """Session time = anchor + (wall - wall_anchor) x speed, frozen while paused."""

    def __init__(self, start_ms: int, speed: float = 1.0, paused: bool = False,
                 wall: Callable[[], float] = time.monotonic) -> None:
        self.wall = wall
        self._anchor = float(start_ms)
        self._wall0 = wall()
        self.speed = self._check(speed)
        self.paused = paused

    @staticmethod
    def _check(speed: float) -> float:
        speed = float(speed)
        if not 0.05 <= speed <= MAX_SPEED:
            raise ValueError(f"speed must be between 0.05x and {MAX_SPEED:g}x")
        return speed

    def now(self) -> int:
        if self.paused:
            return int(self._anchor)
        return int(self._anchor + (self.wall() - self._wall0) * 1000 * self.speed)

    def _rebase(self) -> None:
        self._anchor = float(self.now())
        self._wall0 = self.wall()

    def set_speed(self, speed: float) -> None:
        speed = self._check(speed)
        self._rebase()
        self.speed = speed

    def pause(self) -> None:
        if not self.paused:
            self._rebase()
            self.paused = True

    def play(self) -> None:
        if self.paused:
            self._wall0 = self.wall()
            self.paused = False

    def seek(self, t_ms: int) -> None:
        self._anchor = float(t_ms)
        self._wall0 = self.wall()

    def wall_seconds_until(self, t_ms: int) -> float:
        if self.paused:
            return 0.05
        return max(0.0, (t_ms - self.now()) / 1000 / self.speed)


class ReplaySource:
    """A Source that plays a recorded session. `bind(stream, emit)` lets seek rebuild the stream."""

    def __init__(self, path: Path, speed: float = 1.0, wall: Callable[[], float] = time.monotonic,
                 sleep: Callable[[float], Any] = asyncio.sleep) -> None:
        self.path = path
        self.reader = SessionReader(path)
        meta = self.reader.meta()
        self.meta = meta
        self.session_id = path.stem
        self.symbol = self.session_id
        self.name = "replay"
        lo, hi = self.reader.span()
        if lo is None:
            raise ValueError("the session has no data yet")
        self.start_ms, self.end_ms = int(lo), int(hi)
        self.clock = ReplayClock(self.start_ms, speed, wall=wall)
        self.sleep = sleep
        self.lock = asyncio.Lock()
        self.cursor = self.start_ms          # session time read from disk up to (exclusive)
        self.queue: deque[tuple[int, int, Any]] = deque()  # (t, kind 0 book 1 trade 2 liq, payload)
        self.ended = False
        self.gen = 0                          # bumps on seek, so a read in flight is dropped
        self.stream: Any = None
        self.emit: Callable[[dict], None] = lambda e: None
        self._cbs: Optional[tuple] = None
        self._cols: list[list[Any]] = []      # heatmap columns sampled in session time, pushed in batches
        self._cols_at = 0.0

    # --- Source protocol ------------------------------------------------------------------------
    async def backfill(self, minutes: int) -> list[Trade]:
        return []  # playback starts at the session start

    def clock_ms(self) -> int:
        return min(self.clock.now(), self.end_ms) if self.ended else self.clock.now()

    async def run(self, on_trades, on_book, on_status, on_liq=None) -> None:
        self._cbs = (on_trades, on_book, on_status, on_liq)
        book0 = await asyncio.to_thread(self.reader.book_at, self.start_ms)
        if book0 is not None:
            on_book(sorted(book0.bids.items(), reverse=True), sorted(book0.asks.items()), True)
        on_status("live", self.detail())
        last_detail = 0.0
        try:
            while True:
                await self._fill()
                async with self.lock:
                    now = self.clock.now()
                    self._release(now)
                    if not self.queue and self.cursor > self.end_ms and not self.ended:
                        self.ended = True
                        self._refresh_end()
                        if self.cursor > self.end_ms:
                            on_status("ended", self.detail())
                    nxt = self.queue[0][0] if self.queue else self.cursor
                    wait = self.clock.wall_seconds_until(nxt)
                    if self._cols and (time.monotonic() - self._cols_at >= 0.1 or len(self._cols) > 200):
                        self.emit({"type": "of", "key": self.stream.key, "cols": self._cols})
                        self._cols, self._cols_at = [], time.monotonic()
                if time.monotonic() - last_detail > 1.0 and not self.ended:
                    last_detail = time.monotonic()
                    on_status("live", self.detail())
                await self.sleep(min(0.1, max(0.005, wait)) if not self.ended else 0.2)
                if self.ended:
                    self._refresh_end()  # a session still being recorded keeps growing
                    if self.cursor <= self.end_ms:
                        self.ended = False
                        on_status("live", self.detail())
        finally:
            self.reader.close()

    # --- internals ------------------------------------------------------------------------------
    def detail(self) -> str:
        return f"replay {self.session_id} at {self.clock.speed:g}x" + (" (paused)" if self.clock.paused else "")

    def _refresh_end(self) -> None:
        _, hi = self.reader.span()
        if hi is not None:
            self.end_ms = int(hi)

    async def _fill(self) -> None:
        """Keeps about WINDOW_MS of session time ahead of the clock in memory."""
        target = self.clock.now() + WINDOW_MS
        while self.cursor <= self.end_ms and self.cursor <= target and len(self.queue) < MAX_QUEUE:
            step = WINDOW_MS if len(self.queue) < MAX_QUEUE // 2 else 1000
            a, b, gen = self.cursor, self.cursor + step, self.gen
            trades, book, liqs = await asyncio.to_thread(self._read, a, b)
            if gen != self.gen:
                return  # a seek moved the cursor while this window was read
            events: list[tuple[int, int, Any]] = [(t, 0, (k, bids, asks)) for t, k, bids, asks in book]
            events += [(t.time_ms, 1, t) for t in trades]
            events += [(int(x[0]), 2, x) for x in liqs]
            events.sort(key=lambda e: (e[0], e[1]))
            self.queue.extend(events)
            self.cursor = b

    def _read(self, a: int, b: int):
        return self.reader.trades(a, b), self.reader.book_records(a, b), self.reader.liqs(a, b)

    def _release(self, now: int) -> None:
        on_trades, on_book, _, on_liq = self._cbs
        batch: list[Trade] = []
        while self.queue and self.queue[0][0] <= now and len(batch) < MAX_BATCH:
            t, kind, payload = self.queue.popleft()
            if kind == 1:
                batch.append(payload)
                continue
            if batch:
                on_trades(batch)
                batch = []
            if kind == 0:
                k, bids, asks = payload
                on_book(bids, asks, k == SNAP)
                st = self.stream
                if st is not None and st.agg is not None:
                    # sample the heatmap at the recorded book times, so it keeps its detail at 60x
                    col = st.heat.sample(t, st.book, st.agg.step)
                    if col is not None:
                        self._cols.append(list(col))
            elif on_liq:
                on_liq(list(payload))
        if batch:
            on_trades(batch)

    # --- control (called from the routes, on the event loop) ------------------------------------
    def status(self) -> dict[str, Any]:
        return {"session_id": self.session_id, "symbol": self.meta.get("symbol"), "source": self.meta.get("source"),
                "start_ms": self.start_ms, "end_ms": self.end_ms, "now_ms": self.clock_ms(),
                "speed": self.clock.speed, "paused": self.clock.paused, "ended": self.ended,
                "wall_ms": int(time.time() * 1000)}

    def bind(self, stream: Any, emit: Callable[[dict], None]) -> None:
        self.stream, self.emit = stream, emit

    async def control(self, action: str, value: Optional[float] = None) -> dict[str, Any]:
        if action == "pause":
            self.clock.pause()
        elif action == "play":
            if self.ended and self.clock_ms() >= self.end_ms:
                await self.seek(self.start_ms)
            self.clock.play()
        elif action == "speed":
            if value is None:
                raise ValueError("speed needs a value")
            self.clock.set_speed(value)
        elif action == "seek":
            if value is None:
                raise ValueError("seek needs a time")
            await self.seek(int(value))
        elif action == "step":  # jump forward by value ms of session time (default one second)
            await self.seek(self.clock.now() + int(value or 1000))
        else:
            raise ValueError(f"unknown replay action: {action}")
        if self._cbs:
            self._cbs[2]("ended" if self.ended else "live", self.detail())
        return self.status()

    async def seek(self, t_ms: int) -> None:
        """Rebuilds the bound stream as it was at t_ms, then plays on from there."""
        t_ms = max(self.start_ms, min(int(t_ms), self.end_ms))
        st = self.stream
        async with self.lock:
            bar_ms = getattr(st, "bar_ms", 60_000) if st is not None else 60_000
            hist_from = max(self.start_ms, t_ms - min(HISTORY_MAX_MS, bar_ms * 300))
            heat_from = max(self.start_ms, t_ms - HEAT_PRIME_MS)
            trades, records, book_start = await asyncio.to_thread(self._seek_data, hist_from, heat_from, t_ms)
            self.gen += 1
            self._cols = []
            self.queue.clear()
            self.cursor = t_ms
            self.ended = False
            self.clock.seek(t_ms)
            if st is None or self._cbs is None:
                return
            on_trades, on_book, _, _ = self._cbs
            # reset the stream the service built for this source
            st.agg = None
            st.book = Book()
            every = st.heat.every_ms
            st.heat = HeatmapHistory(every_ms=every, max_cols=st.heat.cols.maxlen or 1200, rows=st.heat.rows)
            st.liqs.clear()
            st.out_trades.clear(); st.out_closed.clear(); st.out_liq.clear()
            for i in range(0, len(trades), 50_000):
                on_trades(trades[i:i + 50_000])
                await asyncio.sleep(0)
            step = st.agg.step if st.agg is not None else (st.step or auto_step(trades[-1].price if trades else 1.0))
            # heatmap columns for the minutes before t: replay the book records, sampling as live would
            if book_start is not None:
                st.book.reset(sorted(book_start.bids.items(), reverse=True), sorted(book_start.asks.items()))
            for t, kind, bids, asks in records:
                (st.book.reset if kind == SNAP else st.book.apply)(bids, asks)
                st.heat.sample(t, st.book, step)
            st.out_trades.clear(); st.out_closed.clear(); st.out_liq.clear()
            st.book_dirty = True
            state = st.state()
            state["replay"] = self.status()
        self.emit({"type": "of", "key": st.key, "reset": state})

    def _seek_data(self, hist_from: int, heat_from: int, t_ms: int):
        trades = self.reader.trades(hist_from, t_ms)
        book_start = self.reader.book_at(heat_from)
        records = self.reader.book_records(heat_from + 1, t_ms + 1)
        if book_start is None:  # no snapshot before heat_from: start from the first one after it
            first = [r for r in records if r[1] == SNAP]
            if first:
                i = records.index(first[0])
                records = records[i:]
            else:
                records = []
        return trades, records, book_start


def make_replay_source(name: str) -> ReplaySource:
    return ReplaySource(resolve_session(name))


__all__ = ["ReplayClock", "ReplaySource", "SPEEDS", "make_replay_source", "resolve_session", "set_root", "get_root",
           "DELTA", "SNAP"]
