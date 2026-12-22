"""Footprint analytics: stacked imbalances, naked POCs, unfinished auctions, liquidity walls and
absorption hints. Pure functions over footprint bars, the book and the heatmap history, so they are
unit-tested with synthetic data. Everything here describes past order flow; nothing is a signal to trade,
and absorption is labelled as a hint because it is an interpretation, not a fact.

Conventions match the desktop footprint (model.ts `imbalances`):
- buy imbalance at row p: ask volume at p >= ratio x bid volume at the row below (p - step)
- sell imbalance at row p: bid volume at p >= ratio x ask volume at the row above (p + step)
"""
from __future__ import annotations

import bisect
import math
import statistics
from typing import Any, Iterable, Optional, Sequence

from .core import Bar, Book, bucket


def _k(p: float) -> float:
    return round(p, 10)


def _rows(bar: Bar) -> dict[float, tuple[float, float]]:
    return {_k(p): (r[0], r[1]) for p, r in bar.rows.items()}


def imbalance_rows(bar: Bar, step: float, ratio: float = 3.0, min_vol: float = 0.0) -> tuple[set[float], set[float]]:
    """(buy rows, sell rows) flagged as diagonal imbalances in one bar."""
    rows = _rows(bar)
    buy: set[float] = set()
    sell: set[float] = set()
    for p, (bid, ask) in rows.items():
        below = rows.get(_k(p - step), (0.0, 0.0))[0]
        if ask > min_vol and ask >= ratio * below:
            buy.add(p)
        above = rows.get(_k(p + step), (0.0, 0.0))[1]
        if bid > min_vol and bid >= ratio * above:
            sell.add(p)
    return buy, sell


_IMB_CACHE: dict[tuple, tuple[set[float], set[float]]] = {}


def _imbalance_cached(bar: Bar, step: float, ratio: float, min_vol: float) -> tuple[set[float], set[float]]:
    """Closed bars never change, so their imbalances are computed once (keyed by trade count too,
    which moves while a bar is forming)."""
    key = (bar.t, bar.trades, round(bar.volume, 8), step, ratio, min_vol)
    hit = _IMB_CACHE.get(key)
    if hit is None:
        if len(_IMB_CACHE) > 20_000:
            _IMB_CACHE.clear()
        hit = _IMB_CACHE[key] = imbalance_rows(bar, step, ratio, min_vol)
    return hit


def _runs(prices: Iterable[float], step: float) -> list[tuple[float, float, int]]:
    """Consecutive rows as (lowest row, highest row, count)."""
    ps = sorted(prices)
    out: list[tuple[float, float, int]] = []
    i = 0
    while i < len(ps):
        j = i
        while j + 1 < len(ps) and abs(ps[j + 1] - ps[j] - step) < step * 1e-6:
            j += 1
        out.append((ps[i], ps[j], j - i + 1))
        i = j + 1
    return out


def stacked_imbalances(bars: Sequence[Bar], step: float, ratio: float = 3.0, count: int = 3,
                       min_vol: float = 0.0) -> list[dict[str, Any]]:
    """Zones of `count` or more consecutive imbalanced rows on one side of a bar.

    A buy zone (aggressive buyers stacked up) usually acts as support: it ends when a later bar trades
    below its low. A sell zone acts as resistance: it ends when a later bar trades above its top.
    `ended_t` is the open time of that bar, or None while the zone is still intact.
    """
    count = max(2, int(count))
    zones: list[dict[str, Any]] = []
    for i, bar in enumerate(bars):
        buy, sell = _imbalance_cached(bar, step, ratio, min_vol)
        for side, rows in (("buy", buy), ("sell", sell)):
            for lo, hi, n in _runs(rows, step):
                if n < count:
                    continue
                top = _k(hi + step)
                ended = None
                for later in bars[i + 1:]:
                    if later.trades == 0:
                        continue
                    if (side == "buy" and later.l < lo) or (side == "sell" and later.h >= top):
                        ended = later.t
                        break
                zones.append({"t": bar.t, "side": side, "lo": lo, "hi": top, "rows": n, "ended_t": ended})
    return zones


class _Intervals:
    """Union of closed price intervals, for 'has a later bar traded here' queries."""

    def __init__(self) -> None:
        self.lo: list[float] = []
        self.hi: list[float] = []

    def add(self, lo: float, hi: float) -> None:
        i = bisect.bisect_left(self.hi, lo)  # first interval that ends at or after lo
        j = i
        while j < len(self.lo) and self.lo[j] <= hi:
            lo, hi = min(lo, self.lo[j]), max(hi, self.hi[j])
            j += 1
        self.lo[i:j] = [lo]
        self.hi[i:j] = [hi]

    def contains(self, p: float) -> bool:
        i = bisect.bisect_left(self.hi, p)
        return i < len(self.lo) and self.lo[i] <= p


def _bar_range(bar: Bar, step: float) -> tuple[float, float]:
    return bucket(bar.l, step), bucket(bar.h, step)


def naked_pocs(bars: Sequence[Bar], step: float, scope: str = "bar", limit: int = 40) -> list[dict[str, Any]]:
    """Points of control that no later bar has traded at yet ("virgin" POCs), newest first.

    scope "bar": each bar's own POC (the forming last bar is skipped). scope "day": the POC of each
    UTC day's volume profile; days are complete except the last, which is skipped.
    """
    traded = [b for b in bars if b.trades > 0]
    out: list[dict[str, Any]] = []
    if scope == "day":
        days: dict[int, dict[float, float]] = {}
        last_t: dict[int, int] = {}
        for b in traded:
            d = b.t - b.t % 86_400_000
            prof = days.setdefault(d, {})
            for p, (bid, ask) in _rows(b).items():
                prof[p] = prof.get(p, 0.0) + bid + ask
            last_t[d] = max(last_t.get(d, 0), b.t)
        ordered = sorted(days)
        for d in ordered[:-1]:
            prof = days[d]
            if not prof:
                continue
            poc = max(prof.items(), key=lambda kv: (kv[1], -kv[0]))[0]
            touched = any(lo <= poc <= hi for b in traded if b.t > last_t[d] for lo, hi in [_bar_range(b, step)])
            if not touched:
                out.append({"t": d, "price": poc, "scope": "day", "volume": round(prof[poc], 8)})
        out.reverse()
        return out[:limit]
    later = _Intervals()
    for i in range(len(traded) - 1, -1, -1):
        b = traded[i]
        if i < len(traded) - 1:  # the forming bar has no finished POC
            poc = b.poc()
            if poc is not None and not later.contains(_k(poc)):
                row = b.rows.get(poc) or [0.0, 0.0]
                out.append({"t": b.t, "price": _k(poc), "scope": "bar", "volume": round(row[0] + row[1], 8)})
                if len(out) >= limit:
                    break
        later.add(*_bar_range(b, step))
    return out


def unfinished_auctions(bars: Sequence[Bar], step: float, limit: int = 20) -> list[dict[str, Any]]:
    """Bar extremes where both sides traded (bid and ask volume at the high or the low row).

    Order-flow readers expect price to come back to such an extreme; it stays listed until a later
    bar trades beyond it. The forming bar is skipped. Newest first.
    """
    traded = [b for b in bars if b.trades > 0]
    out: list[dict[str, Any]] = []
    for i, b in enumerate(traded[:-1]):
        rows = _rows(b)
        hi, lo = bucket(b.h, step), bucket(b.l, step)
        for edge, p in (("high", hi), ("low", lo)):
            bid, ask = rows.get(_k(p), (0.0, 0.0))
            if bid > 0 and ask > 0:
                beyond = any((x.h >= p + step) if edge == "high" else (x.l < p) for x in traded[i + 1:])
                if not beyond:
                    out.append({"t": b.t, "price": _k(p), "edge": edge})
    out.reverse()
    return out[:limit]


def _col_median(sizes: Sequence[float]) -> float:
    nz = [s for s in sizes if s > 0]
    return statistics.median(nz) if nz else 0.0


def liquidity_walls(book: Book, step: float, heat_cols: Sequence[Sequence[Any]] = (), mult: float = 4.0,
                    min_size: float = 0.0, persist_ms: int = 5_000, band_rows: int = 150, now_ms: Optional[int] = None,
                    limit: int = 12) -> list[dict[str, Any]]:
    """Large resting size in the book: rows (grouped by `step`, within `band_rows` of mid) holding at
    least `mult` x the median row size and at least `min_size`.

    `since_ms` is how long the row has stayed that large, read back through the heatmap columns
    (t, base, step, sizes). With heatmap history, rows held for less than `persist_ms` are left out
    (flash orders); `persistent` says whether history backed the call. Largest first.
    """
    base, sizes = book.grouped(step, band_rows)
    if not sizes:
        return []
    med = _col_median(sizes)
    if med <= 0:
        return []
    b, a = book.best()
    mid = book.mid() or 0.0
    cols = [c for c in heat_cols if abs(float(c[2]) - step) < step * 1e-9]
    now = now_ms if now_ms is not None else (int(cols[-1][0]) if cols else 0)
    col_meds = [_col_median(c[3]) for c in cols]
    out: list[dict[str, Any]] = []
    for i, s in enumerate(sizes):
        if s < mult * med or s < min_size:
            continue
        price = _k(base + i * step)
        since = now
        for c, cm in zip(reversed(cols), reversed(col_meds)):
            j = int(round((price - float(c[1])) / step))
            z = c[3][j] if 0 <= j < len(c[3]) else 0.0
            if cm <= 0 or z < mult * cm or z < min_size:
                break
            since = int(c[0])
        persistent = bool(cols)
        if persistent and now - since < persist_ms:
            continue
        if b is not None and price <= bucket(b, step):
            side = "bid"
        elif a is not None and price >= bucket(a, step):
            side = "ask"
        else:
            side = "bid" if price < mid else "ask"
        out.append({"price": price, "side": side, "size": round(s, 8), "ratio": round(s / med, 2),
                    "since_ms": since, "persistent": persistent})
    out.sort(key=lambda w: -w["size"])
    return out[:limit]


def absorption_hints(bars: Sequence[Bar], step: float, lookback: int = 50, vol_mult: float = 2.0,
                     range_frac: float = 0.6, delta_frac: float = 0.2, limit: int = 30) -> list[dict[str, Any]]:
    """Bars with heavy volume but little price progress, where the aggressive side did not get paid.

    A bar qualifies when its volume is at least `vol_mult` x the median of the previous `lookback` bars,
    its range (in rows) is at most `range_frac` x their median range, and its delta is one-sided
    (|delta| >= delta_frac x volume) while the close sits on the other half of the bar:
    heavy selling that closes in the upper half reads as passive buyers absorbing ("buy" side, at the
    row with the most bid volume), heavy buying that closes in the lower half as passive sellers ("sell").
    These are hints for study, labelled so on the chart. Newest first.
    """
    traded = [b for b in bars if b.trades > 0]
    vols = [b.volume for b in traded]
    rngs = [(bucket(b.h, step) - bucket(b.l, step)) / step + 1 for b in traded]
    out: list[dict[str, Any]] = []
    for i, b in enumerate(traded):
        lo = max(0, i - lookback)
        if i - lo < 10 or b.volume <= 0:
            continue
        med_vol = statistics.median(vols[lo:i])
        rng = rngs[i]
        if b.volume < vol_mult * med_vol:
            continue  # most bars stop here, before the range median
        med_rng = statistics.median(rngs[lo:i])
        if rng > max(1.0, range_frac * med_rng):
            continue
        mid = (b.h + b.l) / 2
        rows = _rows(b)
        if b.delta <= -delta_frac * b.volume and b.c >= mid:
            price = max(rows.items(), key=lambda kv: kv[1][0])[0]
            side = "buy"
        elif b.delta >= delta_frac * b.volume and b.c <= mid:
            price = max(rows.items(), key=lambda kv: kv[1][1])[0]
            side = "sell"
        else:
            continue
        out.append({"t": b.t, "side": side, "price": price, "volume": round(b.volume, 8),
                    "delta": round(b.delta, 8), "vol_ratio": round(b.volume / med_vol, 2) if med_vol else None,
                    "label": "absorption hint"})
    out.reverse()
    return out[:limit]


def compute(bars: Sequence[Bar], step: float, book: Optional[Book] = None, heat_cols: Sequence[Sequence[Any]] = (),
            *, ratio: float = 3.0, count: int = 3, min_vol: float = 0.0, npoc: str = "both",
            wall_mult: float = 4.0, wall_min: float = 0.0, wall_persist_ms: int = 5_000,
            abs_vol_mult: float = 2.0, now_ms: Optional[int] = None) -> dict[str, Any]:
    if not (step > 0 and math.isfinite(step)):
        raise ValueError("row step must be positive")
    zones = stacked_imbalances(bars, step, ratio, count, min_vol)
    pocs: list[dict[str, Any]] = []
    if npoc in ("bar", "both"):
        pocs += naked_pocs(bars, step, "bar")
    if npoc in ("day", "both"):
        pocs += naked_pocs(bars, step, "day")
    walls = liquidity_walls(book, step, heat_cols, wall_mult, wall_min, wall_persist_ms, now_ms=now_ms) if book else []
    return {
        "step": step,
        "stacked": [z for z in zones if z["ended_t"] is None][-60:] + [z for z in zones if z["ended_t"] is not None][-40:],
        "naked_pocs": pocs,
        "unfinished": unfinished_auctions(bars, step),
        "walls": walls,
        "absorption": absorption_hints(bars, step, vol_mult=abs_vol_mult),
        "params": {"ratio": ratio, "count": count, "min_vol": min_vol, "npoc": npoc, "wall_mult": wall_mult,
                   "wall_min": wall_min, "wall_persist_ms": wall_persist_ms, "abs_vol_mult": abs_vol_mult},
    }
