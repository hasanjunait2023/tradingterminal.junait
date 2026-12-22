"""Pure order-flow data structures. No I/O, so they are unit-tested directly."""
from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Iterable, Optional


@dataclass(slots=True)
class Trade:
    time_ms: int
    price: float
    qty: float
    buy: bool  # True when the aggressor bought (lifted the offer)


def auto_step(price: float) -> float:
    """A readable default row size: about 1/1000 of price, rounded to 1, 2 or 5 x 10^n."""
    if price <= 0 or not math.isfinite(price):
        return 1.0
    raw = price / 1000
    exp = math.floor(math.log10(raw))
    base = raw / 10 ** exp
    nice = 1 if base < 1.5 else 2 if base < 3.5 else 5 if base < 7.5 else 10
    return round(nice * 10 ** exp, 12)


def bucket(price: float, step: float) -> float:
    """Row (lower edge) that a price falls in, rounded to kill float tails."""
    return round(math.floor(price / step + 1e-9) * step, 10)


@dataclass
class Bar:
    t: int  # bar open time, ms
    o: float = math.nan
    h: float = -math.inf
    l: float = math.inf
    c: float = math.nan
    volume: float = 0.0
    delta: float = 0.0
    trades: int = 0
    # row price -> [sell-aggressor volume (hit the bid), buy-aggressor volume (lifted the ask)]
    rows: dict[float, list[float]] = field(default_factory=dict)
    max_delta: float = 0.0
    min_delta: float = 0.0

    def add(self, tr: Trade, step: float) -> None:
        if self.trades == 0:
            self.o = tr.price
        self.h = max(self.h, tr.price)
        self.l = min(self.l, tr.price)
        self.c = tr.price
        self.volume += tr.qty
        self.delta += tr.qty if tr.buy else -tr.qty
        self.max_delta = max(self.max_delta, self.delta)
        self.min_delta = min(self.min_delta, self.delta)
        self.trades += 1
        row = self.rows.setdefault(bucket(tr.price, step), [0.0, 0.0])
        row[1 if tr.buy else 0] += tr.qty

    def poc(self) -> Optional[float]:
        if not self.rows:
            return None
        return max(self.rows.items(), key=lambda kv: kv[1][0] + kv[1][1])[0]

    def to_json(self) -> dict[str, Any]:
        rows = sorted(self.rows.items())
        return {
            "t": self.t, "o": self.o, "h": self.h, "l": self.l, "c": self.c,
            "volume": round(self.volume, 8), "delta": round(self.delta, 8), "trades": self.trades,
            "max_delta": round(self.max_delta, 8), "min_delta": round(self.min_delta, 8),
            "poc": self.poc(),
            # flat for compactness: [price, bid_vol, ask_vol, price, ...]
            "rows": [x for p, (b, a) in rows for x in (p, round(b, 8), round(a, 8))],
        }


class FootprintAggregator:
    """Builds footprint bars of a fixed length from a trade stream, plus CVD and a session profile."""

    def __init__(self, bar_ms: int, step: float, max_bars: int = 600, big_trade: float = 0.0) -> None:
        if bar_ms <= 0 or step <= 0:
            raise ValueError("bar length and row step must be positive")
        self.bar_ms = bar_ms
        self.step = step
        self.bars: deque[Bar] = deque(maxlen=max_bars)
        self.cvd = 0.0
        self.cvd_points: deque[tuple[int, float]] = deque(maxlen=max_bars)  # CVD at each bar close
        self.profile: dict[float, list[float]] = {}  # session volume at price, [bid, ask]
        self.big_trade = big_trade
        self.last_price = math.nan
        self.last_time = 0

    def add(self, tr: Trade) -> Optional[Bar]:
        """Adds a trade. Returns the bar that just closed, if this trade opened a new one."""
        if tr.qty <= 0 or not math.isfinite(tr.price):
            return None
        if tr.time_ms < self.last_time:  # late print: count it in the current bar rather than reorder
            tr = Trade(self.last_time, tr.price, tr.qty, tr.buy)
        t0 = tr.time_ms - tr.time_ms % self.bar_ms
        closed = None
        if not self.bars or t0 > self.bars[-1].t:
            if self.bars:
                closed = self.bars[-1]
                self.cvd_points.append((closed.t, self.cvd))
            self.bars.append(Bar(t=t0))
        self.bars[-1].add(tr, self.step)
        self.cvd += tr.qty if tr.buy else -tr.qty
        row = self.profile.setdefault(bucket(tr.price, self.step), [0.0, 0.0])
        row[1 if tr.buy else 0] += tr.qty
        self.last_price, self.last_time = tr.price, tr.time_ms
        return closed

    def extend(self, trades: Iterable[Trade]) -> None:
        for tr in trades:
            self.add(tr)

    def is_big(self, tr: Trade) -> bool:
        return self.big_trade > 0 and tr.qty >= self.big_trade

    def snapshot(self, n: int = 300) -> dict[str, Any]:
        bars = list(self.bars)[-n:]
        return {
            "bar_ms": self.bar_ms, "step": self.step, "cvd": round(self.cvd, 8),
            "bars": [b.to_json() for b in bars],
            "cvd_points": [[t, round(v, 8)] for t, v in list(self.cvd_points)[-n:]],
            "profile": [x for p, (b, a) in sorted(self.profile.items()) for x in (p, round(b, 8), round(a, 8))],
        }


class Book:
    """A price-level order book: price -> size per side. Size 0 removes a level."""

    def __init__(self) -> None:
        self.bids: dict[float, float] = {}
        self.asks: dict[float, float] = {}
        self.update_id = 0

    def reset(self, bids: Iterable[tuple[float, float]], asks: Iterable[tuple[float, float]], update_id: int = 0) -> None:
        self.bids = {p: q for p, q in bids if q > 0}
        self.asks = {p: q for p, q in asks if q > 0}
        self.update_id = update_id

    def apply(self, bids: Iterable[tuple[float, float]], asks: Iterable[tuple[float, float]], update_id: int = 0) -> None:
        for side, levels in ((self.bids, bids), (self.asks, asks)):
            for p, q in levels:
                if q <= 0:
                    side.pop(p, None)
                else:
                    side[p] = q
        if update_id:
            self.update_id = update_id
        self._uncross()

    def _uncross(self) -> None:
        # A diff stream can leave stale levels on the wrong side of the spread for a moment.
        if not self.bids or not self.asks:
            return
        bb, ba = max(self.bids), min(self.asks)
        if bb < ba:
            return
        for p in [p for p in self.bids if p >= ba]:
            if p > ba or self.bids[p] <= self.asks.get(ba, 0):
                self.bids.pop(p, None)
        bb = max(self.bids) if self.bids else -math.inf
        for p in [p for p in self.asks if p <= bb]:
            self.asks.pop(p, None)

    def best(self) -> tuple[Optional[float], Optional[float]]:
        return (max(self.bids) if self.bids else None, min(self.asks) if self.asks else None)

    def mid(self) -> Optional[float]:
        b, a = self.best()
        if b is None or a is None:
            return b if a is None else a
        return (a + b) / 2

    def top(self, n: int = 50) -> dict[str, Any]:
        bids = sorted(self.bids.items(), reverse=True)[:n]
        asks = sorted(self.asks.items())[:n]
        return {"bids": [x for p, q in bids for x in (p, q)], "asks": [x for p, q in asks for x in (p, q)]}

    def grouped(self, step: float, rows: int) -> tuple[float, list[float]]:
        """Sizes bucketed by step around mid, `rows` buckets each side. Returns (lowest row price, sizes)."""
        base, sizes, _depth = self.grouped_depth(step, rows)
        return (base, sizes)

    def grouped_depth(self, step: float, rows: int) -> tuple[float, list[float], list[float]]:
        """grouped() plus depth=[mid, bid_total, ask_total] inside the same band, so the UI can
        draw a depth-history strip (resting size per side over time) without re-splitting the
        merged heatmap sizes. Totals count only levels that land in the band."""
        m = self.mid()
        if m is None:
            return (0.0, [], [])
        base = bucket(m, step) - rows * step
        out = [0.0] * (2 * rows + 1)
        totals = [0.0, 0.0]  # bids, asks
        for k, side in enumerate((self.bids, self.asks)):
            for p, q in side.items():
                i = int(round((bucket(p, step) - base) / step))
                if 0 <= i < len(out):
                    out[i] += q
                    totals[k] += q
        depth = [round(m, 10), round(totals[0], 8), round(totals[1], 8)]
        return (round(base, 10), [round(x, 8) for x in out], depth)


class HeatmapHistory:
    """Depth snapshots over time (the liquidity heatmap), sampled at a fixed interval."""

    def __init__(self, every_ms: int = 500, max_cols: int = 1200, rows: int = 150) -> None:
        self.every_ms = every_ms
        self.rows = rows
        self.cols: deque[tuple[int, float, float, list[float], list[float]]] = deque(maxlen=max_cols)  # (t, base, step, sizes, depth)
        self._last = 0

    def sample(self, now_ms: int, book: Book, step: float) -> Optional[tuple[int, float, float, list[float], list[float]]]:
        if now_ms - self._last < self.every_ms:
            return None
        base, sizes, depth = book.grouped_depth(step, self.rows)
        if not sizes:
            return None
        self._last = now_ms
        col = (now_ms, base, step, sizes, depth)
        self.cols.append(col)
        return col

    def snapshot(self, n: int = 1200) -> list[list[Any]]:
        return [[t, b, s, z, d] for t, b, s, z, d in list(self.cols)[-n:]]
