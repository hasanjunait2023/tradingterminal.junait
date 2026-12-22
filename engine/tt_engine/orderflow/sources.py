"""Market-data sources for order flow.

A source streams trades and order-book updates for one symbol into callbacks. It never trades.

- BinanceSource: Binance public streams (spot or USD-M futures). Free, no account, no key.
  Book sync follows Binance's documented diff-depth procedure, and a gap in update ids
  triggers a fresh snapshot instead of a silently wrong book.
- SimSource: a synthetic market for development and tests.
- Rithmic (CME futures) plugs in as another Source; see docs/RITHMIC.md.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import random
import time
from typing import Awaitable, Callable, Optional, Protocol

import httpx

from .core import Trade

log = logging.getLogger(__name__)

OnTrades = Callable[[list[Trade]], None]
OnBook = Callable[[list[tuple[float, float]], list[tuple[float, float]], bool], None]  # bids, asks, is_snapshot
OnStatus = Callable[[str, str], None]  # state, detail


class Source(Protocol):
    name: str
    symbol: str

    async def backfill(self, minutes: int) -> list[Trade]: ...
    async def run(self, on_trades: OnTrades, on_book: OnBook, on_status: OnStatus, on_liq=None) -> None: ...


def _levels(raw) -> list[tuple[float, float]]:
    return [(float(p), float(q)) for p, q in raw]


def parse_force_order(data: dict) -> Optional[list]:
    """Binance futures liquidation (forceOrder) -> [time_ms, price, qty, side]; side 'SELL' means a long was liquidated."""
    o = data.get("o") or {}
    try:
        price = float(o.get("ap") or o.get("p"))
        qty = float(o.get("z") or o.get("q"))
        return [int(o.get("T") or data.get("E")), price, qty, str(o.get("S", "")).upper()]
    except (TypeError, ValueError):
        return None


def parse_agg_trade(data: dict) -> Trade:
    """Binance aggTrade (spot and USD-M futures share the shape) -> Trade; m=True means the buyer was the maker."""
    return Trade(int(data["T"]), float(data["p"]), float(data["q"]), not data["m"])


class BookSyncError(Exception):
    pass


class BinanceSync:
    """Diff-depth sequencing for one market, separated from I/O so it can be tested.

    Spot: first event must have U <= lastUpdateId+1 <= u, then each U == previous u + 1.
    Futures: first event must have U <= lastUpdateId <= u, then each pu == previous u.
    Events with u < lastUpdateId are dropped.
    """

    def __init__(self, futures: bool) -> None:
        self.futures = futures
        self.last_id: Optional[int] = None  # snapshot id until the first event applies
        self.prev_u: Optional[int] = None

    def snapshot(self, last_update_id: int) -> None:
        self.last_id, self.prev_u = last_update_id, None

    def accept(self, ev: dict) -> bool:
        """True to apply the event, False to drop it. Raises BookSyncError on a gap."""
        if self.last_id is None:
            raise BookSyncError("no snapshot")
        U, u = int(ev["U"]), int(ev["u"])
        if u < self.last_id or (not self.futures and u == self.last_id):
            return False  # already in the snapshot (spot: u <= lastUpdateId; futures: u < lastUpdateId)
        if self.prev_u is None:
            lo = self.last_id if self.futures else self.last_id + 1
            if not (U <= lo <= u):
                raise BookSyncError(f"first event {U}-{u} does not cover snapshot {self.last_id}")
        elif self.futures:
            if int(ev.get("pu", -1)) != self.prev_u:
                raise BookSyncError(f"gap: pu {ev.get('pu')} != {self.prev_u}")
        elif U != self.prev_u + 1:
            raise BookSyncError(f"gap: U {U} != {self.prev_u + 1}")
        self.prev_u = u
        return True


class BinanceSource:
    SPOT_WS = "wss://stream.binance.com:9443/stream?streams="
    SPOT_REST = "https://api.binance.com/api/v3"
    # USD-M futures websockets are routed: depth/bookTicker push only on /public, aggTrade/
    # forceOrder only on /market. The legacy root /stream still accepts a combined
    # subscription but silently delivers the /public streams only (book live, zero trades).
    FUT_PUBLIC_WS = "wss://fstream.binance.com/public/stream?streams="
    FUT_MARKET_WS = "wss://fstream.binance.com/market/stream?streams="
    FUT_REST = "https://fapi.binance.com/fapi/v1"

    def __init__(self, symbol: str, futures: bool = True) -> None:
        self.symbol = symbol.upper().replace("/", "").replace("-", "")
        self.futures = futures
        self.name = "binance-futures" if futures else "binance-spot"
        self.rest = self.FUT_REST if futures else self.SPOT_REST

    def stream_urls(self) -> list[tuple[str, bool]]:
        """(url, carries_book) per connection. Futures needs two routed connections; spot one combined."""
        s = self.symbol.lower()
        if self.futures:
            return [
                (f"{self.FUT_MARKET_WS}{s}@aggTrade/{s}@forceOrder", False),
                (f"{self.FUT_PUBLIC_WS}{s}@depth@100ms", True),
            ]
        return [(f"{self.SPOT_WS}{s}@aggTrade/{s}@depth@100ms", True)]

    async def backfill(self, minutes: int) -> list[Trade]:
        """Recent aggregated trades so a footprint opens with history. Bounded to 30 requests."""
        end = int(time.time() * 1000)
        start = end - minutes * 60_000
        out: list[Trade] = []
        async with httpx.AsyncClient(timeout=10) as c:
            params: dict = {"symbol": self.symbol, "startTime": start, "endTime": min(end, start + 3_599_000), "limit": 1000}
            for _ in range(30):
                r = await c.get(f"{self.rest}/aggTrades", params=params)
                r.raise_for_status()
                rows = r.json()
                if not rows:
                    break
                out.extend(Trade(int(x["T"]), float(x["p"]), float(x["q"]), not x["m"]) for x in rows)
                if len(rows) < 1000:
                    break
                params = {"symbol": self.symbol, "fromId": int(rows[-1]["a"]) + 1, "limit": 1000}
        return [t for t in out if t.time_ms >= start]

    async def _snapshot(self, c: httpx.AsyncClient) -> dict:
        limit = 1000 if self.futures else 5000
        r = await c.get(f"{self.rest}/depth", params={"symbol": self.symbol, "limit": limit})
        r.raise_for_status()
        return r.json()

    async def run(self, on_trades: OnTrades, on_book: OnBook, on_status: OnStatus, on_liq=None) -> None:
        # One task per routed connection (futures: /market trades + /public book; spot: one
        # combined). Each reconnects independently; the book connection drives live/resync
        # status, a trades-connection drop reports reconnecting until it is back.
        state = {"book_live": False}
        tasks = [asyncio.create_task(self._run_connection(url, book, state, on_trades, on_book, on_status, on_liq))
                 for url, book in self.stream_urls()]
        try:
            await asyncio.gather(*tasks)
        finally:
            for t in tasks:
                t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _run_connection(self, url: str, book: bool, state: dict, on_trades: OnTrades,
                              on_book: OnBook, on_status: OnStatus, on_liq=None) -> None:
        import websockets  # uvicorn[standard] ships it

        backoff = 1.0
        while True:
            sync = BinanceSync(self.futures)
            try:
                async with websockets.connect(url, ping_interval=20, max_size=2**22) as ws, httpx.AsyncClient(timeout=10) as c:
                    if book:
                        on_status("connecting", url.split("?")[0])
                    elif state["book_live"]:
                        on_status("live", "")  # trades connection is back
                    buffered: list[dict] = []
                    snap_task = asyncio.create_task(self._snapshot(c)) if book else None
                    while True:
                        raw = await asyncio.wait_for(ws.recv(), timeout=30)
                        msg = json.loads(raw)
                        data, stream = msg.get("data", {}), msg.get("stream", "")
                        if stream.endswith("@aggTrade"):
                            on_trades([parse_agg_trade(data)])
                            continue
                        if stream.endswith("@forceOrder"):
                            liq = parse_force_order(data)
                            if liq and on_liq:
                                on_liq(liq)
                            continue
                        if not book:
                            continue
                        if snap_task is not None:
                            buffered.append(data)
                            if not snap_task.done():
                                continue
                            snap = snap_task.result()
                            snap_task = None
                            sync.snapshot(int(snap["lastUpdateId"]))
                            on_book(_levels(snap["bids"]), _levels(snap["asks"]), True)
                            pending, buffered = buffered, []
                            for ev in pending:
                                if sync.accept(ev):
                                    on_book(_levels(ev["b"]), _levels(ev["a"]), False)
                            state["book_live"] = True
                            on_status("live", "")
                            backoff = 1.0
                            continue
                        if sync.accept(data):
                            on_book(_levels(data["b"]), _levels(data["a"]), False)
            except asyncio.CancelledError:
                raise
            except BookSyncError as e:
                log.info("%s %s book resync: %s", self.name, self.symbol, e)
                on_status("resync", str(e))
                # fall through to the backoff: snapshots are heavy on Binance's rate limit
            except Exception as e:  # noqa: BLE001
                log.info("%s %s stream error: %s", self.name, self.symbol, e)
                on_status("reconnecting", str(e)[:200])
            if book:
                state["book_live"] = False
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 30)

class SimSource:
    """Synthetic order flow: random-walk price, bursts of aggression, a book with walls that move."""

    def __init__(self, symbol: str = "SIMBTC", price: float = 60_000.0, seed: Optional[int] = None,
                 speed: float = 1.0) -> None:
        self.symbol = symbol
        self.name = "sim"
        self.price = price
        self.rng = random.Random(seed)
        self.speed = speed
        self.tick = 0.1 if price > 1000 else 0.01

    def _trades(self, now_ms: int, n: int) -> list[Trade]:
        out = []
        bias = self.rng.gauss(0, 1)
        for i in range(n):
            buy = self.rng.random() < (0.5 + 0.15 * math.tanh(bias))
            self.price = max(self.tick, self.price + self.rng.gauss(0.02 * bias, 1.0) * self.tick * 20)
            px = round(round(self.price / self.tick) * self.tick, 8)
            qty = round(abs(self.rng.lognormvariate(-2.5, 1.2)), 4) or 0.001
            out.append(Trade(now_ms + i, px, qty, buy))
        return out

    def _book(self) -> tuple[list[tuple[float, float]], list[tuple[float, float]]]:
        mid = round(self.price / self.tick) * self.tick
        bids, asks = [], []
        for k in range(1, 400):
            size = abs(self.rng.lognormvariate(0, 1)) * (1 + 0.02 * k)
            if self.rng.random() < 0.01:
                size *= 25  # a wall
            bids.append((round(mid - k * self.tick * 5, 8), round(size, 3)))
            asks.append((round(mid + k * self.tick * 5, 8), round(size, 3)))
        return bids, asks

    async def backfill(self, minutes: int) -> list[Trade]:
        now = int(time.time() * 1000)
        out: list[Trade] = []
        t = now - minutes * 60_000
        while t < now:
            out.extend(self._trades(t, self.rng.randint(1, 6)))
            t += 250
        return out

    async def run(self, on_trades: OnTrades, on_book: OnBook, on_status: OnStatus, on_liq=None) -> None:
        on_status("live", "simulated data")
        bids, asks = self._book()
        on_book(bids, asks, True)
        while True:
            await asyncio.sleep(0.1 / self.speed)
            now = int(time.time() * 1000)
            on_trades(self._trades(now, self.rng.randint(0, 8)))
            if on_liq and self.rng.random() < 0.02:
                on_liq([now, round(self.price, 2), round(self.rng.uniform(0.5, 5), 3), self.rng.choice(["BUY", "SELL"])])
            bids, asks = self._book()
            on_book(bids, asks, True)


def make_source(kind: str, symbol: str, settings=None) -> Source:
    if kind == "rithmic":
        from .. import secrets
        from .rithmic import RithmicSource
        return RithmicSource(symbol, getattr(settings, "rithmic", None), secrets.get_secret)
    if kind == "binance-futures":
        return BinanceSource(symbol, futures=True)
    if kind == "binance-spot":
        return BinanceSource(symbol, futures=False)
    if kind == "sim":
        return SimSource(symbol or "SIMBTC")
    if kind == "replay":  # a recorded session (replay.py); the symbol is its id or a plain symbol
        from .replay import make_replay_source
        return make_replay_source(symbol)
    if kind in ("bybit-linear", "bybit-spot", "okx-swap", "okx-spot"):
        from .venues import make_venue_source
        return make_venue_source(kind, symbol)
    raise ValueError(f"unknown order-flow source: {kind}")


SOURCES = [
    {"id": "binance-futures", "label": "Binance USD-M futures (free, public)"},
    {"id": "binance-spot", "label": "Binance spot (free, public)"},
    {"id": "bybit-linear", "label": "Bybit USDT perp (free, public)"},
    {"id": "bybit-spot", "label": "Bybit spot (free, public)"},
    {"id": "okx-swap", "label": "OKX USDT swap (free, public)"},
    {"id": "okx-spot", "label": "OKX spot (free, public)"},
    {"id": "rithmic", "label": "Rithmic: CME futures (your login)"},
    {"id": "replay", "label": "Replay (a recorded session)"},
    {"id": "sim", "label": "Simulator (test data)"},
]
