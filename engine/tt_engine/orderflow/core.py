"""Pure order-flow data structures. No I/O, so they are unit-tested directly."""
from __future__ import annotations

import math
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Iterable, Optional

# Memory caps for state that grows per tick / per price level in a long session. The desktop
# model caps its copies at the same profile/bar numbers (desktop/src/orderflow/model.ts);
# the book cap is larger here because the engine holds the real book: a Binance spot snapshot
# legitimately carries 5000 levels a side and the recorder may keep 2000, while the desktop
# only ever receives top(80). Within a cap nothing changes; over it, the least useful entries
# go (lowest-volume rows, farthest-from-touch levels) and the drop is counted and labelled in
# the JSON the UI receives (rows_dropped / profile_dropped / dropped_levels, present only
# when something was actually dropped, so within-cap output is byte-identical).
MAX_PROFILE_ROWS = 8192   # session volume-at-price rows
MAX_BAR_ROWS = 4096       # footprint rows in one bar
MAX_BOOK_LEVELS = 5000    # book levels per side (Binance spot snapshot limit)
MAX_HEAT_ROWS = 400       # heatmap rows each side of mid (routes cap venues at 400; sizes <= 801)
MAX_HEAT_COLS = 3600      # heatmap columns kept (desktop MAX_HEAT)


def _trim_volume_rows(rows: dict[float, list[float]], limit: int, last_price: float) -> int:
    """Evict lowest-volume rows down to `limit` (ties: farthest from `last_price` first).
    Returns how many rows went. Only called on overflow, and callers batch down to 90% of
    the cap, so the sort is amortised over hundreds of new rows — never per tick."""
    if len(rows) <= limit:
        return 0
    ref = last_price if math.isfinite(last_price) else 0.0
    order = sorted(rows, key=lambda p: (rows[p][0] + rows[p][1], -abs(p - ref)))
    drop = len(rows) - limit
    for p in order[:drop]:
        del rows[p]
    return drop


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
    max_rows: int = MAX_BAR_ROWS
    rows_dropped: int = 0  # rows evicted by the cap (volume/delta scalars stay exact)

    def __post_init__(self) -> None:
        if self.max_rows < 1:
            raise ValueError("bar row cap must be positive")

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
        key = bucket(tr.price, step)
        row = self.rows.get(key)
        new_row = row is None
        if new_row:
            row = self.rows[key] = [0.0, 0.0]
        row[1 if tr.buy else 0] += tr.qty
        if new_row and len(self.rows) > self.max_rows:
            # Batch to 90% so a bar ranging into new rows does not sort per tick.
            self.rows_dropped += _trim_volume_rows(
                self.rows, max(1, int(self.max_rows * 0.9)), tr.price)

    def poc(self) -> Optional[float]:
        if not self.rows:
            return None
        return max(self.rows.items(), key=lambda kv: kv[1][0] + kv[1][1])[0]

    def to_json(self) -> dict[str, Any]:
        rows = sorted(self.rows.items())
        out = {
            "t": self.t, "o": self.o, "h": self.h, "l": self.l, "c": self.c,
            "volume": round(self.volume, 8), "delta": round(self.delta, 8), "trades": self.trades,
            "max_delta": round(self.max_delta, 8), "min_delta": round(self.min_delta, 8),
            "poc": self.poc(),
            # flat for compactness: [price, bid_vol, ask_vol, price, ...]
            "rows": [x for p, (b, a) in rows for x in (p, round(b, 8), round(a, 8))],
        }
        if self.rows_dropped:
            out["rows_dropped"] = self.rows_dropped  # rows above are the highest-volume ones only
        return out


class FootprintAggregator:
    """Builds footprint bars of a fixed length from a trade stream, plus CVD and a session profile."""

    def __init__(self, bar_ms: int, step: float, max_bars: int = 600, big_trade: float = 0.0,
                 max_profile_rows: int = MAX_PROFILE_ROWS, max_bar_rows: int = MAX_BAR_ROWS) -> None:
        if bar_ms <= 0 or step <= 0:
            raise ValueError("bar length and row step must be positive")
        if max_profile_rows < 1 or max_bar_rows < 1:
            raise ValueError("profile/bar row caps must be positive")
        self.bar_ms = bar_ms
        self.step = step
        self.bars: deque[Bar] = deque(maxlen=max_bars)
        self.cvd = 0.0
        self.cvd_points: deque[tuple[int, float]] = deque(maxlen=max_bars)  # CVD at each bar close
        self.profile: dict[float, list[float]] = {}  # session volume at price, [bid, ask]
        self.max_profile_rows = max_profile_rows
        self.max_bar_rows = max_bar_rows
        self.profile_dropped = 0  # profile rows evicted by the cap over the session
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
            self.bars.append(Bar(t=t0, max_rows=self.max_bar_rows))
        self.bars[-1].add(tr, self.step)
        self.cvd += tr.qty if tr.buy else -tr.qty
        key = bucket(tr.price, self.step)
        row = self.profile.get(key)
        new_row = row is None
        if new_row:
            row = self.profile[key] = [0.0, 0.0]
        row[1 if tr.buy else 0] += tr.qty
        if new_row and len(self.profile) > self.max_profile_rows:
            # Batch to 90% so price exploring new rows does not sort per tick. A row that
            # trades again after eviction restarts from the new volume only.
            self.profile_dropped += _trim_volume_rows(
                self.profile, max(1, int(self.max_profile_rows * 0.9)), tr.price)
        self.last_price, self.last_time = tr.price, tr.time_ms
        return closed

    def extend(self, trades: Iterable[Trade]) -> None:
        for tr in trades:
            self.add(tr)

    def is_big(self, tr: Trade) -> bool:
        return self.big_trade > 0 and tr.qty >= self.big_trade

    def snapshot(self, n: int = 300) -> dict[str, Any]:
        bars = list(self.bars)[-n:]
        out = {
            "bar_ms": self.bar_ms, "step": self.step, "cvd": round(self.cvd, 8),
            "bars": [b.to_json() for b in bars],
            "cvd_points": [[t, round(v, 8)] for t, v in list(self.cvd_points)[-n:]],
            "profile": [x for p, (b, a) in sorted(self.profile.items()) for x in (p, round(b, 8), round(a, 8))],
        }
        if self.profile_dropped:
            out["profile_dropped"] = self.profile_dropped  # lowest-volume rows were evicted
        return out


class Book:
    """A price-level order book: price -> size per side. Size 0 removes a level.

    Each side is capped at `max_levels` nearest-to-touch levels: diff streams keep adding
    levels as price travels and only zero the ones that change, so without a cap a long
    session accumulates every level it ever visited. Evicted far levels are not re-sent by
    a diff stream until they change, so the cap sits at the deepest legitimate snapshot
    (Binance spot, 5000) rather than at what the UI shows (top 80)."""

    def __init__(self, max_levels: int = MAX_BOOK_LEVELS) -> None:
        if max_levels < 1:
            raise ValueError("book level cap must be positive")
        self.bids: dict[float, float] = {}
        self.asks: dict[float, float] = {}
        self.update_id = 0
        self.max_levels = max_levels
        self.dropped_levels = 0  # levels evicted by the cap, both sides, since construction

    def _trim_side(self, side: dict[float, float], bid_side: bool,
                   limit: Optional[int] = None) -> dict[float, float]:
        limit = self.max_levels if limit is None else limit
        if len(side) <= limit:
            return side
        keep = sorted(side, reverse=bid_side)[:limit]  # nearest to touch first
        self.dropped_levels += len(side) - limit
        return {p: side[p] for p in keep}

    def reset(self, bids: Iterable[tuple[float, float]], asks: Iterable[tuple[float, float]], update_id: int = 0) -> None:
        self.bids = self._trim_side({p: q for p, q in bids if q > 0}, True)
        self.asks = self._trim_side({p: q for p, q in asks if q > 0}, False)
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
        # Batch to 90% on overflow: exact-to-cap would sort+rebuild a 5000-level side on
        # every diff that adds a level. 4500 retained levels still far exceed every consumer
        # (UI top 80, recorder depth <= 2000, heat band <= 801 rows); reset() stays exact.
        if len(self.bids) > self.max_levels:
            self.bids = self._trim_side(self.bids, True, max(1, int(self.max_levels * 0.9)))
        if len(self.asks) > self.max_levels:
            self.asks = self._trim_side(self.asks, False, max(1, int(self.max_levels * 0.9)))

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
        out: dict[str, Any] = {"bids": [x for p, q in bids for x in (p, q)],
                               "asks": [x for p, q in asks for x in (p, q)]}
        if self.dropped_levels:
            out["dropped_levels"] = self.dropped_levels  # far levels beyond the cap were evicted
        return out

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
        rows = max(1, min(MAX_HEAT_ROWS, int(rows)))  # bounds the sizes allocation below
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
        self.rows = max(1, min(MAX_HEAT_ROWS, int(rows)))
        max_cols = max(1, min(MAX_HEAT_COLS, int(max_cols)))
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
