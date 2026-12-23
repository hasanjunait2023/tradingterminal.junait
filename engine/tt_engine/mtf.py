"""Multi-timeframe operands for the condition language (alerts and the screener).

Any series in a condition may name its own timeframe:
    {"all": [{"left": {"ind": "ema", "len": 50, "tf": "60"}, "op": "rising"},
             {"left": {"ind": "ema", "len": 9}, "op": "crosses_above", "right": {"ind": "ema", "len": 21}}]}
reads "H1 EMA(50) rising AND (rule timeframe, e.g. M5) EMA(9) crosses above EMA(21)". A series without "tf" uses the
rule's own timeframe, as before.

No look-ahead. A series on another timeframe is computed on that timeframe's *closed* bars only and stepped onto the
rule's bars: each rule bar takes the value of the last other-timeframe bar that had closed when that rule bar was
evaluated, i.e. at the rule bar's close for a closed bar and at `now` for the bar still forming. A higher-timeframe
bar that is still forming is never used, so its moving close cannot make an alert fire early or a screener row
match and then unmatch. Everything inside a timeframe series (its "src", an "of" shift, the "rising" comparison)
runs in that timeframe: H1 EMA rising compares the last closed H1 value with the H1 value one H1 bar before it.

Limits keep a pass cheap: at most MAX_TFS other timeframes per condition, at most MAX_HTF_BARS bars fetched for each.
Tick bars ("100T") can be the rule's timeframe but not an operand's (they have no fixed close time).
"""
from __future__ import annotations

import contextvars
import datetime as dt
import json
import math
from typing import Any, Awaitable, Callable, Optional, Sequence

import numpy as np

from . import conditions as cnd
from .brokers.base import TIMEFRAME_MINUTES, normalize_timeframe, sub_minute

Bars = Sequence[dict[str, Any]]
MAX_TFS = 4
MAX_HTF_BARS = 1500
_CUR_TF: contextvars.ContextVar = contextvars.ContextVar("tt_mtf_current_tf", default=None)


# ----- timeframes ---------------------------------------------------------------------------------------------
def norm_tf(tf: Any, operand: bool = True) -> str:
    """A timeframe string in its canonical form ('1h' -> '60', '1D' -> 'D'); ConditionError if unknown."""
    if not isinstance(tf, str) or not 0 < len(tf) <= 8:
        raise cnd.ConditionError(f"bad timeframe {tf!r}")
    sub = sub_minute(tf)
    if sub:
        if sub[0] == "T" and operand:
            raise cnd.ConditionError("tick bars can't be an operand's timeframe")
        return f"{sub[1]}{sub[0]}"
    t = normalize_timeframe(tf)
    if t not in TIMEFRAME_MINUTES:
        raise cnd.ConditionError(f"unknown timeframe {tf!r}")
    return t


def duration_ms(tf: str) -> Optional[int]:
    """Fixed bar length in ms, or None (calendar month, tick bars)."""
    sub = sub_minute(tf)
    if sub:
        return sub[1] * 1000 if sub[0] == "S" else None
    t = normalize_timeframe(tf)
    if t == "M":
        return None
    return TIMEFRAME_MINUTES[t] * 60_000


def _month_close(t_open: int) -> int:
    # the open may sit a few hours before the 1st in UTC (server time zone), so read the month from mid-bar
    d = dt.datetime.fromtimestamp((t_open + 12 * 3_600_000) / 1000, dt.timezone.utc)
    nxt = dt.datetime(d.year + (d.month == 12), d.month % 12 + 1, 1, tzinfo=dt.timezone.utc)
    first = dt.datetime(d.year, d.month, 1, tzinfo=dt.timezone.utc)
    return t_open + int((nxt - first).total_seconds() * 1000)


def close_times(bars: Bars, tf: str, now: int) -> np.ndarray:
    """When each bar closes (ms). Tick bars close when the next one opens; the last one is open until `now`."""
    t = np.fromiter((int(b["time"]) for b in bars), dtype=np.int64, count=len(bars))
    d = duration_ms(tf)
    if d is not None:
        return t + d
    if normalize_timeframe(tf) == "M" and not sub_minute(tf):
        return np.fromiter((_month_close(int(x)) for x in t), dtype=np.int64, count=len(t))
    out = np.empty(len(t), dtype=np.int64)  # tick bars
    if len(t):
        out[:-1] = t[1:]
        out[-1] = max(int(now), int(t[-1]) + 1)
    return out


def closed_bars(bars: Bars, tf: str, now: int) -> list[dict[str, Any]]:
    """Only the bars that had closed by `now` (a bar followed by a newer one is closed whatever its stamp says)."""
    if not bars:
        return []
    c = close_times(bars, tf, now)
    keep = [i for i in range(len(bars)) if c[i] <= now or i < len(bars) - 1]
    return [bars[i] for i in keep]


def align(base: Bars, base_tf: str, other: Bars, other_tf: str, now: int) -> np.ndarray:
    """For each base bar, the index of the last `other` bar closed at that base bar's evaluation time, or -1.
    `other` must already be closed bars only (closed_bars)."""
    if not base:
        return np.zeros(0, dtype=np.int64)
    x = np.minimum(close_times(base, base_tf, now), int(now))
    if not other:
        return np.full(len(base), -1, dtype=np.int64)
    oc = close_times(other, other_tf, now)
    return np.searchsorted(oc, x, side="right").astype(np.int64) - 1


# ----- condition walking ----------------------------------------------------------------------------------------
_SERIES_KEYS = ("left", "right")


def _walk_series(spec: Any, out: set[str], inside: Optional[str], depth: int = 0) -> None:
    if depth > 10 or not isinstance(spec, dict):
        return
    if "tf" in spec:
        tf = norm_tf(spec["tf"])
        if inside is not None and tf != inside:
            raise cnd.ConditionError("an operand inside a timeframe operand can't name another timeframe")
        out.add(tf)
        inside = tf
    for k in ("of", "src"):
        if isinstance(spec.get(k), dict):
            _walk_series(spec[k], out, inside, depth + 1)


def timeframes(cond: Any, depth: int = 0) -> set[str]:
    """Every operand timeframe named in a condition (canonical), validated."""
    out: set[str] = set()
    if depth > 12 or not isinstance(cond, dict):
        return out
    if "tf" in cond and "op" in cond:
        raise cnd.ConditionError("put the timeframe on each operand, not on the comparison")
    for k in ("all", "any"):
        for c in cond.get(k, []) if isinstance(cond.get(k), list) else []:
            out |= timeframes(c, depth + 1)
    if isinstance(cond.get("not"), dict):
        out |= timeframes(cond["not"], depth + 1)
    for k in _SERIES_KEYS:
        _walk_series(cond.get(k), out, None)
    return out


def other_timeframes(cond: Any, base_tf: str) -> list[str]:
    tfs = timeframes(cond) - {norm_tf(base_tf, operand=False)}
    if len(tfs) > MAX_TFS:
        raise cnd.ConditionError(f"at most {MAX_TFS} other timeframes in one condition")
    return sorted(tfs)


def _lengths(spec: Any, depth: int = 0) -> int:
    """The longest look-back in a series (len, slow, signal, shift...), for how many bars to fetch."""
    if depth > 10 or not isinstance(spec, dict):
        return 0
    best = 0
    for k in ("len", "fast", "slow"):
        v = spec.get(k)
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            best = max(best, int(v))
    if isinstance(spec.get("signal"), (int, float)) and not isinstance(spec.get("signal"), bool):
        slow = spec.get("slow", 26)
        best = max(best, (int(slow) if isinstance(slow, (int, float)) else 26) + int(spec["signal"]))
    if isinstance(spec.get("of"), dict):
        sh = spec.get("shift", 1)
        best = max(best, _lengths(spec["of"], depth + 1) + (int(sh) if isinstance(sh, (int, float)) else 1))
    if isinstance(spec.get("src"), dict):
        best = max(best, _lengths(spec["src"], depth + 1))
    return best


def lookback(cond: Any, tf: Optional[str] = None, depth: int = 0) -> int:
    """The longest look-back among the series on timeframe `tf` (None = the rule's own, series without "tf")."""
    if depth > 12 or not isinstance(cond, dict):
        return 0
    best = 0
    for k in ("all", "any"):
        for c in cond.get(k, []) if isinstance(cond.get(k), list) else []:
            best = max(best, lookback(c, tf, depth + 1))
    if isinstance(cond.get("not"), dict):
        best = max(best, lookback(cond["not"], tf, depth + 1))
    extra = int(cond.get("bars", 1)) if cond.get("op") in ("rising", "falling") and isinstance(cond.get("bars", 1), int) else 0
    for k in _SERIES_KEYS:
        s = cond.get(k)
        if not isinstance(s, dict):
            continue
        s_tf = norm_tf(s["tf"]) if "tf" in s else None
        if s_tf == tf:
            best = max(best, _lengths(s) + (extra if k == "left" else 0))
    return best


def warmup(n: int) -> int:
    """Bars an indicator of look-back n needs before its value is settled (EMA/RMA converge in ~4n)."""
    return 4 * n + 10


def base_limit(cond: Any, floor: int = 150, cap: int = 600) -> int:
    """Bars of the rule's own timeframe to fetch (watchlist alerts fetch only this many per symbol)."""
    return max(floor, min(cap, warmup(lookback(cond, None)) + 5))


def other_limit(cond: Any, tf: str, base_tf: str, base_count: int) -> int:
    """Bars of another timeframe to fetch: its warm-up plus enough to cover the rule's bars."""
    need = warmup(lookback(cond, tf))
    bd, od = duration_ms(norm_tf(base_tf, operand=False)), duration_ms(tf)
    if bd and od:
        need += math.ceil(base_count * bd / od) + 3
    else:
        need += 50
    return max(50, min(MAX_HTF_BARS, need))


def validate(cond: Any, base_tf: str) -> None:
    """Raise ConditionError for a bad condition; works with timeframe operands too."""
    other = other_timeframes(cond, base_tf)
    dummy = [{"time": i * 60_000, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 1} for i in range(3)]
    evaluate(dummy, base_tf, cond, {tf: dummy for tf in other}, now=10 * 60_000)


def _hoist_series(spec: Any, depth: int = 0) -> Any:
    """{"of": {..., "tf": "60"}, "shift": 1} means one H1 bar ago, not one rule bar ago: move the timeframe out."""
    if depth > 10 or not isinstance(spec, dict):
        return spec
    out = dict(spec)
    for k in ("of", "src"):
        if isinstance(out.get(k), dict):
            out[k] = _hoist_series(out[k], depth + 1)
    inner = out.get("of")
    if "tf" not in out and isinstance(inner, dict) and "tf" in inner:
        out = {**out, "of": {k: v for k, v in inner.items() if k != "tf"}, "tf": inner["tf"]}
    return out


def hoist(cond: Any, depth: int = 0) -> Any:
    if depth > 12 or not isinstance(cond, dict):
        return cond
    out = dict(cond)
    for k in ("all", "any"):
        if isinstance(out.get(k), list):
            out[k] = [hoist(c, depth + 1) for c in out[k]]
    if isinstance(out.get("not"), dict):
        out["not"] = hoist(out["not"], depth + 1)
    for k in _SERIES_KEYS:
        if isinstance(out.get(k), dict):
            out[k] = _hoist_series(out[k])
    return out


# ----- evaluation -------------------------------------------------------------------------------------------------
def evaluate(bars: Bars, base_tf: str, cond: Any, frames: dict[str, Bars], now: int) -> np.ndarray:
    """One boolean per bar of `bars` (the rule's timeframe), with timeframe operands resolved from `frames`
    ({timeframe: bars}, as fetched; still-forming bars are dropped here). A condition without timeframe
    operands evaluates exactly as conditions.evaluate."""
    base = norm_tf(base_tf, operand=False)
    if not timeframes(cond):
        return cnd.evaluate(bars, cond)
    cond = hoist(cond)
    other = other_timeframes(cond, base)
    frames_n = {norm_tf(k): v for k, v in frames.items()}
    closed = {tf: closed_bars(frames_n.get(tf) or [], tf, now) for tf in other}
    idx_cache: dict[str, np.ndarray] = {}
    val_cache: dict[tuple[str, str, int], np.ndarray] = {}

    def hook(cur_bars: Bars, spec: dict[str, Any], depth: int) -> np.ndarray:
        tf = norm_tf(spec["tf"])
        inner = {k: v for k, v in spec.items() if k != "tf"}
        cur = _CUR_TF.get()
        if tf == cur or (cur is None and tf == base):
            return cnd.series(cur_bars, inner, depth + 1)
        if cur is not None:
            raise cnd.ConditionError("an operand inside a timeframe operand can't name another timeframe")
        key = (tf, json.dumps(inner, sort_keys=True, default=str), len(cur_bars))
        if key in val_cache:
            return val_cache[key]
        hb = closed[tf]
        tok = _CUR_TF.set(tf)
        try:
            vals = cnd.series(hb, inner, depth + 1) if hb else np.zeros(0)
        finally:
            _CUR_TF.reset(tok)
        ik = f"{tf}|{len(cur_bars)}"
        if ik not in idx_cache:
            idx_cache[ik] = align(cur_bars, base, hb, tf, now)
        idx = idx_cache[ik]
        out = np.full(len(cur_bars), np.nan)
        ok = idx >= 0
        if len(vals):
            out[ok] = vals[idx[ok]]
        val_cache[key] = out
        return out

    tok_h = cnd.TF_HOOK.set(hook)
    try:
        return cnd.evaluate(bars, cond)
    finally:
        cnd.TF_HOOK.reset(tok_h)


FetchBars = Callable[[str, str, str, int], Awaitable[list[dict[str, Any]]]]


async def fetch_frames(fetch: FetchBars, account_id: str, symbol: str, base_tf: str, cond: Any, base_count: int,
                       cache: Optional[dict[tuple[str, str, str], tuple[int, list[dict[str, Any]]]]] = None
                       ) -> dict[str, list[dict[str, Any]]]:
    """The other-timeframe bars a condition needs, fetched once per (account, symbol, timeframe) and pass through
    `cache` (fetched again only when a later rule needs more bars than the first one did)."""
    out: dict[str, list[dict[str, Any]]] = {}
    for tf in other_timeframes(cond, base_tf):
        key = (account_id, symbol, tf)
        limit = other_limit(cond, tf, base_tf, base_count)
        if cache is not None and key in cache and cache[key][0] >= limit:
            out[tf] = cache[key][1]
            continue
        got = await fetch(account_id, symbol, tf, limit)
        if cache is not None:
            cache[key] = (limit, got)
        out[tf] = got
    return out


def match_last(bars: Bars, base_tf: str, cond: Any, frames: dict[str, Bars], now: int) -> bool:
    """Screener: does the condition hold on the latest bar."""
    return bool(len(bars) and evaluate(bars, base_tf, cond, frames, now)[-1])
