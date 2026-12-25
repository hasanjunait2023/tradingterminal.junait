"""Runs order-flow streams and pushes throttled updates to the UI over the engine's event bus.

One stream per (source, symbol, bar length, row step). Windows hold a stream open by watching it;
a stream with no watcher stops after a grace period, so a reload doesn't drop history.
"""
from __future__ import annotations

import asyncio
import logging
import math
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from .core import Book, FootprintAggregator, HeatmapHistory, Trade, auto_step
from .sources import SOURCES, Source, make_source

log = logging.getLogger(__name__)

PUSH_MS = 100          # trades, book and DOM
BAR_PUSH_MS = 250      # the forming footprint bar
IDLE_STOP_S = 60       # keep an unwatched stream this long
MAX_TRADES_PER_PUSH = 400
# Push-queue caps: these lists grow per tick and are drained by the 100 ms pump, so in normal
# use they never approach the caps. They exist for a stalled pump / a stream still backfilling
# (out_liq and pending accumulate until ready): oldest entries go first, the snapshot in
# state() is the resync path, and every drop is counted in state()["dropped"].
MAX_PENDING_TRADES = 100_000  # live trades held while history backfills (<= 15 s by timeout)
MAX_OUT_CLOSED = 600          # closed-bar pushes awaiting the pump (= aggregator max_bars)
MAX_OUT_LIQ = 2000            # liquidation pushes awaiting the pump (= liqs kept for windows)


def _now() -> int:
    return int(time.time() * 1000)


@dataclass
class Stream:
    key: str
    source: Source
    bar_ms: int
    step: Optional[float]
    agg: Optional[FootprintAggregator] = None
    book: Book = field(default_factory=Book)
    heat: HeatmapHistory = field(default_factory=HeatmapHistory)
    heat_preload: Optional[dict[str, Any]] = None  # recorded columns primed at open (heatprime.py)
    heat_preload_tried: bool = False  # prime attempted once; reconnects don't rescan sessions
    watchers: int = 0
    idle_since: float = field(default_factory=time.monotonic)
    status: str = "starting"
    detail: str = ""
    ready: bool = False
    pending: list[Trade] = field(default_factory=list)
    out_trades: list[list[Any]] = field(default_factory=list)
    out_closed: list[dict[str, Any]] = field(default_factory=list)
    out_liq: list[list[Any]] = field(default_factory=list)
    liqs: list[list[Any]] = field(default_factory=list)  # recent liquidations, for new windows
    dropped: dict[str, int] = field(default_factory=dict)  # queue name -> entries dropped by a cap
    book_dirty: bool = False
    status_dirty: bool = True
    last_bar_push: int = 0
    tasks: list[asyncio.Task] = field(default_factory=list)
    ready_event: asyncio.Event = field(default_factory=asyncio.Event)

    def ensure_agg(self, price: float) -> FootprintAggregator:
        if self.agg is None:
            # Feed-agnostic: every source normalizes to Trade/Book and runs this same
            # aggregator/analytics. Row step precedence: Boss's explicit step, then the
            # source's exchange tick (Rithmic GC = 0.10, ATAS-style), then generic auto.
            tick = getattr(self.source, "tick_size", None)
            step = self.step or (tick if tick and tick > 0 else auto_step(price))
            self.agg = FootprintAggregator(self.bar_ms, step)
        return self.agg

    def _cap_queue(self, name: str, q: list, cap: int) -> None:
        if len(q) > cap:
            self.dropped[name] = self.dropped.get(name, 0) + len(q) - cap
            del q[: len(q) - cap]

    def feed(self, trades: list[Trade]) -> None:
        if not trades:
            return
        agg = self.ensure_agg(trades[0].price)
        for tr in trades:
            closed = agg.add(tr)
            if closed is not None:
                self.out_closed.append(closed.to_json())
            self.out_trades.append([tr.time_ms, tr.price, tr.qty, 1 if tr.buy else 0])
        if len(self.out_trades) > MAX_TRADES_PER_PUSH * 4:
            del self.out_trades[: len(self.out_trades) - MAX_TRADES_PER_PUSH * 4]
        self._cap_queue("closed", self.out_closed, MAX_OUT_CLOSED)

    def state(self) -> dict[str, Any]:
        agg = self.agg
        b, a = self.book.best()
        out = {
            "key": self.key, "source": self.source.name, "symbol": self.source.symbol,
            "tick_size": getattr(self.source, "tick_size", None),
            "status": self.status, "detail": self.detail,
            "footprint": agg.snapshot() if agg else None,
            "big_trade": agg.big_trade if agg else 0,
            "book": self.book.top(80), "best_bid": b, "best_ask": a,
            "heatmap": self.heat.snapshot(),
            "liquidations": self.liqs[-500:],
            "heat_every_ms": self.heat.every_ms,
        }
        if self.dropped:
            out["dropped"] = dict(self.dropped)  # push-queue entries a cap dropped, by queue
        if self.heat_preload:
            out["heat_preload"] = dict(self.heat_preload)  # UI labels these columns preloaded, not live
        return out


class OrderFlowService:
    def __init__(self, emit: Callable[[dict[str, Any]], None], source_factory: Callable[[str, str], Source] = make_source) -> None:
        self.emit = emit
        self.factory = source_factory
        self.streams: dict[str, Stream] = {}
        self._pump: Optional[asyncio.Task] = None

    @staticmethod
    def sources() -> list[dict[str, str]]:
        return SOURCES

    @staticmethod
    def make_key(source: str, symbol: str, bar_ms: int, step: Optional[float]) -> str:
        return f"{source}:{symbol.upper()}:{bar_ms}:{step or 'auto'}"

    async def open(self, source: str, symbol: str, bar_ms: int = 60_000, step: Optional[float] = None,
                   backfill_min: int = 30, wait_s: float = 20.0) -> dict[str, Any]:
        if bar_ms < 1000 or bar_ms > 86_400_000:
            raise ValueError("bar length must be between 1 second and 1 day")
        if step is not None and not (step > 0 and math.isfinite(step)):
            raise ValueError("row step must be positive")
        key = self.make_key(source, symbol, bar_ms, step)
        st = self.streams.get(key)
        if st is not None and st.status == "error":
            self._stop(st)  # a stream that failed on setup is retried with the current settings
            st = None
        if st is None:
            st = Stream(key=key, source=self.factory(source, symbol), bar_ms=bar_ms, step=step)
            self.streams[key] = st
            st.tasks.append(asyncio.create_task(self._run(st, backfill_min)))
            if self._pump is None or self._pump.done():
                self._pump = asyncio.create_task(self._pump_loop())
        try:
            await asyncio.wait_for(st.ready_event.wait(), timeout=wait_s)
        except asyncio.TimeoutError:
            pass  # return what we have; live updates follow
        return st.state()

    def state(self, key: str) -> dict[str, Any]:
        st = self.streams.get(key)
        if st is not None and st.status == "error":
            self._stop(st)  # a stream that failed on setup is retried with the current settings
            st = None
        if st is None:
            raise KeyError(key)
        return st.state()

    def watch(self, key: str, on: bool) -> None:
        st = self.streams.get(key)
        if st is not None and st.status == "error":
            self._stop(st)  # a stream that failed on setup is retried with the current settings
            st = None
        if st is None:
            return
        st.watchers = max(0, st.watchers + (1 if on else -1))
        if st.watchers == 0:
            st.idle_since = time.monotonic()

    async def close_all(self) -> None:
        for st in list(self.streams.values()):
            self._stop(st)
        if self._pump:
            self._pump.cancel()

    def _stop(self, st: Stream) -> None:
        for t in st.tasks:
            t.cancel()
        self.streams.pop(st.key, None)

    async def _run(self, st: Stream, backfill_min: int) -> None:
        def on_trades(trades: list[Trade]) -> None:
            if st.ready:
                st.feed(trades)
            else:
                st.pending.extend(trades)
                st._cap_queue("pending", st.pending, MAX_PENDING_TRADES)

        def on_book(bids, asks, snapshot: bool) -> None:
            (st.book.reset if snapshot else st.book.apply)(bids, asks)
            st.book_dirty = True

        def on_status(state: str, detail: str) -> None:
            st.status, st.detail, st.status_dirty = state, detail, True

        def on_liq(liq: list) -> None:
            st.liqs.append(liq)
            del st.liqs[:-2000]
            st.out_liq.append(liq)
            st._cap_queue("liq", st.out_liq, MAX_OUT_LIQ)

        live = asyncio.create_task(st.source.run(on_trades, on_book, on_status, on_liq))
        st.tasks.append(live)
        history: list[Trade] = []
        if backfill_min > 0:
            try:
                history = await asyncio.wait_for(st.source.backfill(backfill_min), timeout=15)
            except Exception as e:  # noqa: BLE001
                log.info("order-flow backfill skipped for %s: %s", st.key, e)
        first_live = st.pending[0].time_ms if st.pending else math.inf
        history = [t for t in history if t.time_ms < first_live]
        if history or st.pending:
            seed = (history or st.pending)
            agg = st.ensure_agg(seed[-1].price)
            qty = sorted(t.qty for t in seed)
            agg.big_trade = qty[int(len(qty) * 0.995)] if len(qty) >= 200 else 0.0
            agg.extend(history)
            pend, st.pending = st.pending, []
            st.feed(pend)
        st.ready = True
        st.out_closed.clear()  # history is in the state snapshot, not in the push stream
        st.ready_event.set()
        await live

    def _push_one(self, st: Any, now: int) -> None:
        """One push for one stream (called by the pump every PUSH_MS)."""
        if st.watchers == 0 and time.monotonic() - st.idle_since > IDLE_STOP_S:
            self._stop(st)
            return
        if not st.ready:
            return
        if st.agg is None:
            mid = st.book.mid()
            if mid is None:
                return
            st.ensure_agg(mid)
        ev: dict[str, Any] = {"type": "of", "key": st.key}
        if st.out_trades:
            ev["trades"], st.out_trades = st.out_trades[-MAX_TRADES_PER_PUSH:], []
        if st.out_closed:
            ev["closed"], st.out_closed = st.out_closed, []
        if st.out_liq:
            ev["liq"], st.out_liq = st.out_liq, []
        if st.book_dirty:
            ev["book"] = st.book.top(80)
            st.book_dirty = False
        col = st.heat.sample(st.source.clock_ms() if hasattr(st.source, "clock_ms") else now, st.book, st.agg.step)
        if col is not None:
            ev["col"] = list(col)
        if st.agg.bars and now - st.last_bar_push >= BAR_PUSH_MS:
            ev["bar"] = st.agg.bars[-1].to_json()
            ev["cvd"] = st.agg.cvd
            st.last_bar_push = now
        if st.status_dirty:
            ev["status"], ev["detail"] = st.status, st.detail
            st.status_dirty = False
        if len(ev) > 2:
            self.emit(ev)

    async def _pump_loop(self) -> None:
        while self.streams:
            await asyncio.sleep(PUSH_MS / 1000)
            now = _now()
            for st in list(self.streams.values()):
                try:
                    self._push_one(st, now)
                except Exception:  # noqa: BLE001 - one bad stream must not freeze every open panel
                    log.exception("order flow push for %s failed", st.key)
        self._pump = None
