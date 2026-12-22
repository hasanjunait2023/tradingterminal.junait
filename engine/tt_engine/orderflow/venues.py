"""Multi-venue order flow: Bybit and OKX public streams next to Binance, an aggregated liquidity heatmap
across venues, and cumulative delta per venue for a spot-vs-perp comparison.

All public market data, no account or key:
- Bybit v5 public WebSocket: wss://stream.bybit.com/v5/public/{spot|linear}, topics
  orderbook.200.{SYMBOL} (snapshot, then deltas; a new snapshot resets the book) and publicTrade.{SYMBOL}
  (S is the taker side). Bybit asks for a {"op":"ping"} every 20 s.
- OKX v5 public WebSocket: wss://ws.okx.com:8443/ws/v5/public, channels books (400 levels, snapshot then
  updates; each update's prevSeqId must equal the last seqId, else resubscribe) and trades (side is the
  taker side). OKX swap sizes are contracts: multiplied by ctVal from /api/v5/public/instruments so every
  venue counts in the base coin. A text "ping" keeps the connection open.
- Binance spot and USD-M futures: the existing BinanceSource.

The parsers are pure functions, so the message handling is unit-tested without the network.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import statistics
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

import httpx

from .core import Book, Trade, auto_step, bucket
from .sources import BinanceSource, OnBook, OnStatus, OnTrades, SimSource

log = logging.getLogger(__name__)

# venue id -> (label, market kind)
VENUES: dict[str, tuple[str, str]] = {
    "binance-futures": ("Binance USD-M perp", "perp"),
    "binance-spot": ("Binance spot", "spot"),
    "bybit-linear": ("Bybit USDT perp", "perp"),
    "bybit-spot": ("Bybit spot", "spot"),
    "okx-swap": ("OKX USDT swap", "perp"),
    "okx-spot": ("OKX spot", "spot"),
}
DEFAULT_VENUES = ["binance-futures", "binance-spot", "bybit-linear", "bybit-spot", "okx-swap", "okx-spot"]


def _lv(raw) -> list[tuple[float, float]]:
    return [(float(x[0]), float(x[1])) for x in raw]


# ----- Bybit --------------------------------------------------------------------------------------
def parse_bybit(msg: dict) -> Optional[tuple[str, Any]]:
    """('book', (bids, asks, is_snapshot)) | ('trades', [Trade]) | None for acks and pongs."""
    topic = str(msg.get("topic", ""))
    data = msg.get("data")
    if topic.startswith("orderbook.") and isinstance(data, dict):
        snap = msg.get("type") == "snapshot" or int(data.get("u", 0) or 0) == 1
        return "book", (_lv(data.get("b") or []), _lv(data.get("a") or []), snap)
    if topic.startswith("publicTrade.") and isinstance(data, list):
        out = []
        for x in data:
            try:
                out.append(Trade(int(x["T"]), float(x["p"]), float(x["v"]), str(x["S"]).lower() == "buy"))
            except (KeyError, TypeError, ValueError):
                continue
        return "trades", out
    return None


class BybitSource:
    WS = "wss://stream.bybit.com/v5/public/"

    def __init__(self, symbol: str, category: str = "linear") -> None:
        if category not in ("linear", "spot"):
            raise ValueError("Bybit category must be linear or spot")
        self.symbol = symbol.upper().replace("/", "").replace("-", "")
        self.category = category
        self.name = f"bybit-{category}"

    async def backfill(self, minutes: int) -> list[Trade]:
        return []

    async def run(self, on_trades: OnTrades, on_book: OnBook, on_status: OnStatus, on_liq=None) -> None:
        import websockets

        url = self.WS + self.category
        sub = {"op": "subscribe", "args": [f"orderbook.200.{self.symbol}", f"publicTrade.{self.symbol}"]}
        backoff = 1.0
        while True:
            try:
                async with websockets.connect(url, ping_interval=None, max_size=2**22) as ws:
                    on_status("connecting", url)
                    await ws.send(json.dumps(sub))
                    last_ping = time.monotonic()
                    while True:
                        if time.monotonic() - last_ping > 18:
                            await ws.send(json.dumps({"op": "ping"}))
                            last_ping = time.monotonic()
                        raw = await asyncio.wait_for(ws.recv(), timeout=25)
                        msg = json.loads(raw)
                        if msg.get("success") is False:
                            raise ValueError(f"Bybit refused the subscription: {msg.get('ret_msg', '')}"[:200])
                        r = parse_bybit(msg)
                        if r is None:
                            continue
                        if r[0] == "book":
                            bids, asks, snap = r[1]
                            on_book(bids, asks, snap)
                            if snap:
                                on_status("live", "")
                                backoff = 1.0
                        elif r[1]:
                            on_trades(r[1])
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                log.info("%s %s stream error: %s", self.name, self.symbol, e)
                on_status("reconnecting", str(e)[:200])
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 30)


# ----- OKX ----------------------------------------------------------------------------------------
class OkxBookSync:
    """OKX books sequencing: snapshot, then each update's prevSeqId must equal the previous seqId."""

    def __init__(self) -> None:
        self.seq: Optional[int] = None

    def accept(self, action: str, d: dict) -> bool:
        seq, prev = int(d.get("seqId", -1)), int(d.get("prevSeqId", -1))
        if action == "snapshot":
            self.seq = seq
            return True
        if self.seq is None:
            raise ValueError("update before snapshot")
        if prev != self.seq:
            raise ValueError(f"gap: prevSeqId {prev} != {self.seq}")
        self.seq = seq
        return True


def parse_okx(msg: dict, ct_val: float = 1.0, sync: Optional[OkxBookSync] = None) -> Optional[tuple[str, Any]]:
    """('book', (bids, asks, is_snapshot)) | ('trades', [Trade]) | None. Sizes are multiplied by ct_val."""
    arg = msg.get("arg") or {}
    ch = arg.get("channel")
    data = msg.get("data")
    if not isinstance(data, list) or not data:
        return None
    if ch == "books":
        d = data[0]
        action = msg.get("action", "update")
        if sync is not None:
            sync.accept(action, d)
        conv = lambda raw: [(float(x[0]), float(x[1]) * ct_val) for x in raw]  # noqa: E731
        return "book", (conv(d.get("bids") or []), conv(d.get("asks") or []), action == "snapshot")
    if ch == "trades":
        out = []
        for x in data:
            try:
                out.append(Trade(int(x["ts"]), float(x["px"]), float(x["sz"]) * ct_val, str(x["side"]).lower() == "buy"))
            except (KeyError, TypeError, ValueError):
                continue
        return "trades", out
    return None


def okx_inst(symbol: str, swap: bool) -> str:
    s = symbol.upper().replace("/", "").replace("-", "")
    for q in ("USDT", "USDC", "USD"):
        if s.endswith(q) and len(s) > len(q):
            base = f"{s[:-len(q)]}-{q}"
            return base + "-SWAP" if swap else base
    raise ValueError(f"can't map {symbol} to an OKX instrument")


class OkxSource:
    WS = "wss://ws.okx.com:8443/ws/v5/public"
    REST = "https://www.okx.com/api/v5/public/instruments"

    def __init__(self, symbol: str, swap: bool = True) -> None:
        self.symbol = symbol.upper()
        self.swap = swap
        self.inst = okx_inst(symbol, swap)
        self.name = "okx-swap" if swap else "okx-spot"
        self.ct_val = 1.0

    async def backfill(self, minutes: int) -> list[Trade]:
        return []

    async def _contract_value(self) -> float:
        if not self.swap:
            return 1.0
        async with httpx.AsyncClient(timeout=10) as c:
            r = await c.get(self.REST, params={"instType": "SWAP", "instId": self.inst})
            r.raise_for_status()
            d = (r.json().get("data") or [{}])[0]
            v = float(d.get("ctVal") or 0)
            if not v > 0:
                raise ValueError("OKX did not give a contract value")
            return v

    async def run(self, on_trades: OnTrades, on_book: OnBook, on_status: OnStatus, on_liq=None) -> None:
        import websockets

        sub = {"op": "subscribe", "args": [{"channel": "books", "instId": self.inst}, {"channel": "trades", "instId": self.inst}]}
        backoff = 1.0
        while True:
            try:
                if self.swap and self.ct_val == 1.0:
                    self.ct_val = await self._contract_value()
                async with websockets.connect(self.WS, ping_interval=None, max_size=2**22) as ws:
                    on_status("connecting", self.WS)
                    await ws.send(json.dumps(sub))
                    sync = OkxBookSync()
                    last_ping = time.monotonic()
                    while True:
                        if time.monotonic() - last_ping > 20:
                            await ws.send("ping")
                            last_ping = time.monotonic()
                        raw = await asyncio.wait_for(ws.recv(), timeout=28)
                        if raw == "pong":
                            continue
                        msg = json.loads(raw)
                        if msg.get("event") == "error":
                            raise ValueError(f"OKX: {msg.get('msg', '')}"[:200])
                        r = parse_okx(msg, self.ct_val, sync)
                        if r is None:
                            continue
                        if r[0] == "book":
                            bids, asks, snap = r[1]
                            on_book(bids, asks, snap)
                            if snap:
                                on_status("live", "")
                                backoff = 1.0
                        elif r[1]:
                            on_trades(r[1])
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                log.info("%s %s stream error: %s", self.name, self.inst, e)
                on_status("reconnecting", str(e)[:200])
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 30)


def make_venue_source(venue: str, symbol: str):
    if venue == "binance-futures":
        return BinanceSource(symbol, futures=True)
    if venue == "binance-spot":
        return BinanceSource(symbol, futures=False)
    if venue == "bybit-linear":
        return BybitSource(symbol, "linear")
    if venue == "bybit-spot":
        return BybitSource(symbol, "spot")
    if venue == "okx-swap":
        return OkxSource(symbol, swap=True)
    if venue == "okx-spot":
        return OkxSource(symbol, swap=False)
    if venue.startswith("sim-"):  # development and tests: one simulator per venue id
        seed = sum(map(ord, venue))
        return SimSource(symbol, seed=seed)
    raise ValueError(f"unknown venue: {venue}")


# ----- aggregation --------------------------------------------------------------------------------
def grouped_at(book: Book, base: float, step: float, n: int) -> list[float]:
    """Book sizes in n rows of `step` starting at `base` (a common grid, so venues can be added up)."""
    out = [0.0] * n
    for side in (book.bids, book.asks):
        for p, q in side.items():
            i = int(round((bucket(p, step) - base) / step))
            if 0 <= i < n:
                out[i] += q
    return [round(x, 8) for x in out]


def reference_mid(books: dict[str, Book]) -> Optional[float]:
    mids = [m for m in (b.mid() for b in books.values()) if m is not None and math.isfinite(m) and m > 0]
    return statistics.median(mids) if mids else None


@dataclass
class VenueFeed:
    venue: str
    source: Any
    kind: str
    book: Book = field(default_factory=Book)
    cvd: float = 0.0
    volume: float = 0.0
    last: float = math.nan
    status: str = "starting"
    detail: str = ""
    task: Optional[asyncio.Task] = None


@dataclass
class MultiStream:
    key: str
    symbol: str
    step: Optional[float]
    rows: int
    feeds: dict[str, VenueFeed]
    cols: deque = field(default_factory=lambda: deque(maxlen=1200))      # (t, base, step, {venue: sizes})
    cvd: deque = field(default_factory=lambda: deque(maxlen=3600))       # (t, {venue: cvd})
    every_ms: int = 500
    cvd_every_ms: int = 1000
    last_col: int = 0
    last_cvd: int = 0
    seen: float = field(default_factory=time.monotonic)
    status_dirty: bool = True

    def sample(self, now_ms: int) -> dict[str, Any]:
        """One push: a heatmap column and/or a CVD point when due."""
        ev: dict[str, Any] = {}
        books = {v: f.book for v, f in self.feeds.items() if f.book.bids or f.book.asks}
        mid = reference_mid(books)
        if mid is not None and now_ms - self.last_col >= self.every_ms:
            step = self.step or auto_step(mid / 5)  # finer than the footprint's rows: a liquidity map wants detail
            if self.step is None:
                self.step = step  # fix the grid once, so columns line up over time
            base = round(bucket(mid, step) - self.rows * step, 10)
            sizes = {v: grouped_at(b, base, step, 2 * self.rows + 1) for v, b in books.items()}
            col = (now_ms, base, step, sizes)
            self.cols.append(col)
            self.last_col = now_ms
            ev["col"] = list(col)
            ev["mid"] = mid
        if now_ms - self.last_cvd >= self.cvd_every_ms:
            pt = (now_ms, {v: round(f.cvd, 8) for v, f in self.feeds.items()})
            self.cvd.append(pt)
            self.last_cvd = now_ms
            ev["cvd"] = list(pt)
        if self.status_dirty:
            ev["venues"] = self.venues()
            self.status_dirty = False
        return ev

    def venues(self) -> list[dict[str, Any]]:
        return [{"id": v, "label": VENUES.get(v, (v, ""))[0], "kind": f.kind, "status": f.status, "detail": f.detail,
                 "last": f.last if math.isfinite(f.last) else None, "cvd": round(f.cvd, 8), "volume": round(f.volume, 8)}
                for v, f in self.feeds.items()]

    def state(self) -> dict[str, Any]:
        return {"key": self.key, "symbol": self.symbol, "step": self.step, "rows": self.rows, "every_ms": self.every_ms,
                "venues": self.venues(), "cols": [list(c) for c in self.cols], "cvd": [list(p) for p in self.cvd]}


class MultiVenueService:
    """One aggregated stream per (symbol, venue set, step). Kept alive by keepalive calls from the UI."""

    IDLE_S = 60

    def __init__(self, emit: Callable[[dict], None], factory: Callable[[str, str], Any] = make_venue_source,
                 now: Callable[[], int] = lambda: int(time.time() * 1000)) -> None:
        self.emit = emit
        self.factory = factory
        self.now = now
        self.streams: dict[str, MultiStream] = {}
        self._pump: Optional[asyncio.Task] = None

    @staticmethod
    def venue_list() -> list[dict[str, str]]:
        return [{"id": k, "label": v[0], "kind": v[1]} for k, v in VENUES.items()]

    @staticmethod
    def make_key(symbol: str, venues: list[str], step: Optional[float]) -> str:
        return f"mv:{symbol.upper()}:{','.join(sorted(venues))}:{step or 'auto'}"

    async def open(self, symbol: str, venues: Optional[list[str]] = None, step: Optional[float] = None,
                   rows: int = 150) -> dict[str, Any]:
        symbol = symbol.upper().replace("/", "").replace("-", "")
        if not symbol.isalnum() or not 3 <= len(symbol) <= 20:
            raise ValueError("bad symbol")
        venues = list(dict.fromkeys(venues or DEFAULT_VENUES))
        if not venues or len(venues) > 8:
            raise ValueError("pick 1 to 8 venues")
        for v in venues:
            if v not in VENUES and not v.startswith("sim-"):
                raise ValueError(f"unknown venue: {v}")
        if step is not None and not (step > 0 and math.isfinite(step)):
            raise ValueError("row step must be positive")
        key = self.make_key(symbol, venues, step)
        ms = self.streams.get(key)
        if ms is None:
            feeds = {}
            for v in venues:
                kind = VENUES.get(v, (v, "perp" if "perp" in v or "swap" in v or "fut" in v else "spot"))[1]
                feeds[v] = VenueFeed(v, self.factory(v, symbol), kind)
            ms = MultiStream(key, symbol, step, max(20, min(400, int(rows))), feeds)
            self.streams[key] = ms
            for f in feeds.values():
                f.task = asyncio.create_task(self._run_feed(ms, f))
            if self._pump is None or self._pump.done():
                self._pump = asyncio.create_task(self._pump_loop())
        ms.seen = time.monotonic()
        return ms.state()

    def keepalive(self, key: str) -> bool:
        ms = self.streams.get(key)
        if ms is None:
            return False
        ms.seen = time.monotonic()
        return True

    def state(self, key: str) -> dict[str, Any]:
        ms = self.streams.get(key)
        if ms is None:
            raise KeyError(key)
        return ms.state()

    def close(self, key: str) -> None:
        ms = self.streams.pop(key, None)
        if ms:
            for f in ms.feeds.values():
                if f.task:
                    f.task.cancel()

    async def close_all(self) -> None:
        for k in list(self.streams):
            self.close(k)
        if self._pump:
            self._pump.cancel()

    async def _run_feed(self, ms: MultiStream, f: VenueFeed) -> None:
        def on_trades(trades: list[Trade]) -> None:
            for t in trades:
                f.cvd += t.qty if t.buy else -t.qty
                f.volume += t.qty
                f.last = t.price

        def on_book(bids, asks, snapshot: bool) -> None:
            (f.book.reset if snapshot else f.book.apply)(bids, asks)

        def on_status(state: str, detail: str) -> None:
            if (state, detail) != (f.status, f.detail):
                f.status, f.detail = state, detail
                ms.status_dirty = True

        try:
            await f.source.run(on_trades, on_book, on_status, None)
        except asyncio.CancelledError:
            raise
        except Exception as e:  # noqa: BLE001
            on_status("error", str(e)[:200])

    async def _pump_loop(self) -> None:
        while self.streams:
            await asyncio.sleep(0.25)
            for ms in list(self.streams.values()):
                if time.monotonic() - ms.seen > self.IDLE_S:
                    self.close(ms.key)
                    continue
                try:
                    ev = ms.sample(self.now())
                    if ev:
                        self.emit({"type": "ofmv", "key": ms.key, **ev})
                except Exception:  # noqa: BLE001 - one bad stream must not freeze the others
                    log.exception("multi-venue push for %s failed", ms.key)
        self._pump = None
