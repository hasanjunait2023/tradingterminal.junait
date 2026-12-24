"""A small, safe condition language over bar series, shared by alerts, the screener and the
backtester (and the AI, which writes conditions as JSON instead of code).

A *series* is a JSON object:
    {"src": "close"}                         open/high/low/close/hl2/hlc3/ohlc4/volume
    {"ind": "ema", "len": 50}                sma/ema/wma/rma/rsi/atr/cci/roc/stdev/highest/lowest
    {"ind": "macd", "fast": 12, "slow": 26, "signal": 9, "out": "hist"}   out = macd/signal/hist
    {"ind": "bb", "len": 20, "mult": 2, "out": "upper"}                   out = upper/basis/lower
    {"ind": "stoch", "len": 14, "smooth": 3, "out": "k"}                  out = k/d
    {"ind": "supertrend", "len": 10, "mult": 3}                            the line
    {"ind": "vwap"}                                                        session (UTC day) VWAP
    {"ind": "donchian", "len": 20, "out": "upper"}
    {"value": 70}                            a constant
    {"line": [t1, p1, t2, p2]}               a drawn line through two (time ms, price) points, extended
    {"of": <series>, "shift": 1}             the series one bar ago
Any indicator takes "src" (default close) where it reads one series.

A *condition* is:
    {"left": <series>, "op": ">"|"<"|">="|"<="|"crosses_above"|"crosses_below"|"crosses", "right": <series>}
    {"all": [<condition>, ...]}   {"any": [<condition>, ...]}   {"not": <condition>}
    {"session": "London"}         bar opens inside a session (UTC): Sydney, Tokyo, London, New York
    {"hours": [7, 16]}            bar opens between these UTC hours (end exclusive, wraps past midnight)
    {"channel": {"upper": <series>, "lower": <series>}, "mode": "enter|exit|inside|outside"}
    {"move": {"pct": 0.5, "bars": 5, "dir": "up|down|either"}}   % move over N bars
    {"volume_spike": {"mult": 2, "len": 20}}                     volume vs its SMA
    {"session_event": {"session": "London", "edge": "open|close"}}
    {"time_alert": {"utc": "07:00"}}                             first bar of that UTC minute
    {"touch": {"line": [t1,p1,t2,p2], "tol_pct": 0.05}}          price within tolerance of a drawing
    {"event": {"kind": "spread|signals_go|news|position_near|orderflow", ...}}
        context events (alerts only): evaluated against a context dict the engine supplies
        (spread_pips, signals_go symbols, news_minutes, position_near_sl/tp pct, orderflow metrics);
        with no context they are False, never a guess.

Evaluation returns one boolean per bar (numpy array); warm-up bars are False.
"""
from __future__ import annotations

from typing import Any, Sequence

import numpy as np

Bars = Sequence[dict[str, Any]]
MAX_LEN = 2000
SESSIONS = {"Sydney": (21 * 60, 6 * 60), "Tokyo": (0, 9 * 60), "London": (7 * 60, 16 * 60), "New York": (12 * 60, 21 * 60)}


class ConditionError(ValueError):
    pass


def _arr(bars: Bars, key: str) -> np.ndarray:
    return np.fromiter((float(b.get(key) or 0.0) for b in bars), dtype=float, count=len(bars))


def _length(spec: dict[str, Any], key: str = "len", default: int = 14) -> int:
    v = spec.get(key, default)
    if not isinstance(v, (int, float)) or v < 1 or v > MAX_LEN:
        raise ConditionError(f"{key} must be 1..{MAX_LEN}")
    return int(v)


def sma(x: np.ndarray, n: int) -> np.ndarray:
    out = np.full(len(x), np.nan)
    if len(x) >= n:
        c = np.cumsum(np.insert(x, 0, 0.0))
        out[n - 1:] = (c[n:] - c[:-n]) / n
    return out


def _exp(x: np.ndarray, n: int, alpha: float) -> np.ndarray:
    out = np.full(len(x), np.nan)
    valid = np.where(~np.isnan(x))[0]
    if len(valid) < n:
        return out
    start = valid[0]
    seed_end = start + n - 1
    if np.isnan(x[start:seed_end + 1]).any():
        return out
    prev = float(np.mean(x[start:seed_end + 1]))
    out[seed_end] = prev
    for i in range(seed_end + 1, len(x)):
        v = x[i]
        if not np.isnan(v):
            prev = alpha * v + (1 - alpha) * prev
        out[i] = prev
    return out


def ema(x: np.ndarray, n: int) -> np.ndarray:
    return _exp(x, n, 2.0 / (n + 1))


def rma(x: np.ndarray, n: int) -> np.ndarray:
    return _exp(x, n, 1.0 / n)


def wma(x: np.ndarray, n: int) -> np.ndarray:
    out = np.full(len(x), np.nan)
    if len(x) >= n:
        w = np.arange(1, n + 1, dtype=float)
        out[n - 1:] = np.convolve(x, w[::-1], mode="valid") / w.sum()
    return out


def _rolling(x: np.ndarray, n: int, fn) -> np.ndarray:
    out = np.full(len(x), np.nan)
    if len(x) >= n:
        win = np.lib.stride_tricks.sliding_window_view(x, n)
        out[n - 1:] = fn(win, axis=1)
    return out


def true_range(h: np.ndarray, lo: np.ndarray, c: np.ndarray) -> np.ndarray:
    pc = np.roll(c, 1)
    pc[0] = c[0]
    tr = np.maximum(h - lo, np.maximum(np.abs(h - pc), np.abs(lo - pc)))
    tr[0] = h[0] - lo[0]
    return tr


def rsi(x: np.ndarray, n: int) -> np.ndarray:
    d = np.diff(x, prepend=np.nan)
    up = rma(np.where(np.isnan(d), np.nan, np.maximum(d, 0)), n)
    dn = rma(np.where(np.isnan(d), np.nan, np.maximum(-d, 0)), n)
    with np.errstate(divide="ignore", invalid="ignore"):
        r = 100 - 100 / (1 + up / dn)
    r = np.where(dn == 0, 100.0, r)
    return np.where(np.isnan(up) | np.isnan(dn), np.nan, r)


def series(bars: Bars, spec: Any, _depth: int = 0) -> np.ndarray:
    if _depth > 8:
        raise ConditionError("series nested too deep")
    n = len(bars)
    if isinstance(spec, (int, float)):
        return np.full(n, float(spec))
    if not isinstance(spec, dict):
        raise ConditionError(f"bad series: {spec!r}")
    if "value" in spec:
        return np.full(n, float(spec["value"]))
    if "line" in spec:
        t1, p1, t2, p2 = (float(v) for v in spec["line"])
        t = np.fromiter((float(b["time"]) for b in bars), dtype=float, count=n)
        return np.full(n, p1) if t2 == t1 else p1 + (p2 - p1) * (t - t1) / (t2 - t1)
    if "of" in spec:
        k = int(spec.get("shift", 1))
        if not 0 <= k <= MAX_LEN:
            raise ConditionError("shift out of range")
        base = series(bars, spec["of"], _depth + 1)
        out = np.full(n, np.nan)
        if k < n:
            out[k:] = base[: n - k]
        return out
    if "src" in spec and "ind" not in spec:
        return _source(bars, spec["src"])
    ind = spec.get("ind")
    src = _source(bars, spec.get("src", "close")) if isinstance(spec.get("src", "close"), str) else series(bars, spec["src"], _depth + 1)
    h, lo, c = _arr(bars, "high"), _arr(bars, "low"), _arr(bars, "close")
    if ind == "sma":
        return sma(src, _length(spec))
    if ind == "ema":
        return ema(src, _length(spec))
    if ind == "wma":
        return wma(src, _length(spec))
    if ind == "rma":
        return rma(src, _length(spec))
    if ind == "rsi":
        return rsi(src, _length(spec))
    if ind == "atr":
        return rma(true_range(h, lo, c), _length(spec))
    if ind == "stdev":
        return _rolling(src, _length(spec, default=20), np.std)
    if ind == "highest":
        return _rolling(src if "src" in spec else h, _length(spec, default=20), np.max)
    if ind == "lowest":
        return _rolling(src if "src" in spec else lo, _length(spec, default=20), np.min)
    if ind == "roc":
        k = _length(spec, default=10)
        prev = np.concatenate([np.full(k, np.nan), src[:-k]]) if k < n else np.full(n, np.nan)
        with np.errstate(divide="ignore", invalid="ignore"):
            return 100 * (src - prev) / prev
    if ind == "cci":
        k = _length(spec, default=20)
        tp = (h + lo + c) / 3 if "src" not in spec else src
        m = sma(tp, k)
        md = _rolling(tp, k, lambda w, axis: np.mean(np.abs(w - w.mean(axis=1, keepdims=True)), axis=axis))
        with np.errstate(divide="ignore", invalid="ignore"):
            return np.where(md == 0, 0.0, (tp - m) / (0.015 * md))
    if ind == "macd":
        f, s, g = _length(spec, "fast", 12), _length(spec, "slow", 26), _length(spec, "signal", 9)
        line = ema(src, f) - ema(src, s)
        sig = ema(line, g)
        return {"macd": line, "signal": sig, "hist": line - sig}[spec.get("out", "macd")]
    if ind == "bb":
        k, m = _length(spec, default=20), float(spec.get("mult", 2))
        basis, sd = sma(src, k), _rolling(src, k, np.std)
        return {"upper": basis + m * sd, "basis": basis, "lower": basis - m * sd}[spec.get("out", "basis")]
    if ind == "stoch":
        k, sm = _length(spec, default=14), _length(spec, "smooth", 3)
        hh, ll = _rolling(h, k, np.max), _rolling(lo, k, np.min)
        with np.errstate(divide="ignore", invalid="ignore"):
            raw = np.where(hh == ll, 50.0, 100 * (c - ll) / (hh - ll))
        kk = sma(raw, sm)
        return kk if spec.get("out", "k") == "k" else sma(kk, sm)
    if ind == "donchian":
        k = _length(spec, default=20)
        up, dn = _rolling(h, k, np.max), _rolling(lo, k, np.min)
        return {"upper": up, "lower": dn, "basis": (up + dn) / 2}[spec.get("out", "basis")]
    if ind == "vwap":
        tp = (h + lo + c) / 3
        v = _arr(bars, "volume")
        v = np.where(v <= 0, 1e-12, v)
        day = np.fromiter((int(b["time"]) // 86_400_000 for b in bars), dtype=np.int64, count=n)
        out = np.empty(n)
        pv = vv = 0.0
        for i in range(n):
            if i == 0 or day[i] != day[i - 1]:
                pv = vv = 0.0
            pv += tp[i] * v[i]
            vv += v[i]
            out[i] = pv / vv
        return out
    if ind == "supertrend":
        k, m = _length(spec, default=10), float(spec.get("mult", 3))
        a = rma(true_range(h, lo, c), k)
        mid = (h + lo) / 2
        up_b, dn_b = mid - m * a, mid + m * a
        out = np.full(n, np.nan)
        trend = 1
        fu = fd = np.nan
        for i in range(n):
            if np.isnan(a[i]):
                continue
            fu = up_b[i] if np.isnan(fu) or c[i - 1] < fu else max(up_b[i], fu)
            fd = dn_b[i] if np.isnan(fd) or c[i - 1] > fd else min(dn_b[i], fd)
            if trend == 1 and c[i] < fu:
                trend = -1
            elif trend == -1 and c[i] > fd:
                trend = 1
            out[i] = fu if trend == 1 else fd
        return out
    raise ConditionError(f"unknown indicator {ind!r}")


def _source(bars: Bars, name: str) -> np.ndarray:
    h, lo, c = _arr(bars, "high"), _arr(bars, "low"), _arr(bars, "close")
    if name in ("open", "high", "low", "close", "volume"):
        return _arr(bars, name)
    if name == "hl2":
        return (h + lo) / 2
    if name == "hlc3":
        return (h + lo + c) / 3
    if name == "ohlc4":
        return (_arr(bars, "open") + h + lo + c) / 4
    raise ConditionError(f"unknown source {name!r}")


def _in_window(minutes: np.ndarray, start: int, end: int) -> np.ndarray:
    return (minutes >= start) & (minutes < end) if start <= end else (minutes >= start) | (minutes < end)


def evaluate(bars: Bars, cond: Any, _depth: int = 0, context: Any = None) -> np.ndarray:
    n = len(bars)
    if _depth > 12:
        raise ConditionError("condition nested too deep")
    if not isinstance(cond, dict):
        raise ConditionError(f"bad condition: {cond!r}")
    if "all" in cond:
        out = np.ones(n, dtype=bool)
        for c in cond["all"]:
            out &= evaluate(bars, c, _depth + 1, context)
        return out
    if "any" in cond:
        out = np.zeros(n, dtype=bool)
        for c in cond["any"]:
            out |= evaluate(bars, c, _depth + 1, context)
        return out
    if "not" in cond:
        return ~evaluate(bars, cond["not"], _depth + 1, context)
    if "session" in cond or "hours" in cond:
        minutes = np.fromiter(((int(b["time"]) % 86_400_000) // 60_000 for b in bars), dtype=np.int64, count=n)
        if "session" in cond:
            if cond["session"] not in SESSIONS:
                raise ConditionError(f"unknown session {cond['session']!r}")
            return _in_window(minutes, *SESSIONS[cond["session"]])
        a, z = cond["hours"]
        return _in_window(minutes, int(a) % 24 * 60, int(z) % 24 * 60)

    if "channel" in cond:
        ch = cond["channel"] or {}
        up, lo = series(bars, ch.get("upper")), series(bars, ch.get("lower"))
        hi, lw = np.maximum(up, lo), np.minimum(up, lo)
        c = _arr(bars, "close")
        inside = (c <= hi) & (c >= lw)
        mode = cond.get("mode", "enter")
        prev = np.roll(inside, 1)
        if mode == "inside": out = inside
        elif mode == "outside": out = ~inside
        elif mode == "enter": out = inside & ~prev
        elif mode == "exit": out = ~inside & prev
        else: raise ConditionError(f"unknown channel mode {mode!r}")
        if n and mode in ("enter", "exit"): out[0] = False
        return np.where(np.isnan(hi) | np.isnan(lw), False, out)
    if "move" in cond:
        m = cond["move"] or {}
        pct, k = float(m.get("pct", 0)), int(m.get("bars", 1))
        if pct <= 0 or not 1 <= k <= MAX_LEN: raise ConditionError("move needs pct>0 and bars 1..2000")
        c = _arr(bars, "close")
        prev = np.concatenate([np.full(k, np.nan), c[:-k]]) if k < n else np.full(n, np.nan)
        with np.errstate(divide="ignore", invalid="ignore"): chg = 100 * (c - prev) / prev
        d = m.get("dir", "either")
        out = chg >= pct if d == "up" else chg <= -pct if d == "down" else np.abs(chg) >= pct
        if d not in ("up", "down", "either"): raise ConditionError(f"unknown move dir {d!r}")
        return np.where(np.isnan(chg), False, out)
    if "volume_spike" in cond:
        v = cond["volume_spike"] or {}
        mult, k = float(v.get("mult", 2)), int(v.get("len", 20))
        if mult <= 0 or not 1 <= k <= MAX_LEN: raise ConditionError("volume_spike needs mult>0, len 1..2000")
        vol = _arr(bars, "volume"); base = sma(vol, k)
        return np.where(np.isnan(base) | (base <= 0), False, vol >= mult * base)
    if "session_event" in cond:
        e = cond["session_event"] or {}
        if e.get("session") not in SESSIONS: raise ConditionError(f"unknown session {e.get('session')!r}")
        minutes = np.fromiter(((int(b["time"]) % 86_400_000) // 60_000 for b in bars), dtype=np.int64, count=n)
        inside = _in_window(minutes, *SESSIONS[e["session"]])
        prev = np.roll(inside, 1)
        edge = e.get("edge", "open")
        if edge not in ("open", "close"): raise ConditionError(f"unknown session edge {edge!r}")
        out = inside & ~prev if edge == "open" else ~inside & prev
        if n: out[0] = False
        return out
    if "time_alert" in cond:
        t = str((cond["time_alert"] or {}).get("utc", ""))
        try: hh, mm = (int(x) for x in t.split(":"))
        except Exception: raise ConditionError("time_alert utc must be HH:MM")
        if not (0 <= hh < 24 and 0 <= mm < 60): raise ConditionError("time_alert utc must be HH:MM")
        minutes = np.fromiter(((int(b["time"]) % 86_400_000) // 60_000 for b in bars), dtype=np.int64, count=n)
        hit = minutes == hh * 60 + mm
        out = hit & ~np.roll(hit, 1)
        if n: out[0] = bool(hit[0])
        return out
    if "touch" in cond:
        t = cond["touch"] or {}
        tol = float(t.get("tol_pct", 0.05))
        if tol < 0: raise ConditionError("touch tol_pct must be >= 0")
        target = series(bars, {"line": t["line"]}) if "line" in t else series(bars, t.get("series", {"value": 0}))
        c = _arr(bars, "close")
        return np.where(np.isnan(target), False, np.abs(c - target) <= np.abs(target) * tol / 100.0)
    if "event" in cond:
        e = cond["event"] or {}; ctx = context or {}
        kind = e.get("kind")
        def truth(v): return np.full(n, bool(v))
        if kind == "spread":
            v = ctx.get("spread_pips"); return truth(v is not None and float(v) >= float(e.get("min_pips", 0)))
        if kind == "signals_go":
            syms = ctx.get("signals_go") or []
            want = str(e.get("symbol", "")).replace("/", "").upper()
            return truth(any(str(x).replace("/", "").upper() == want for x in syms) if want else bool(syms))
        if kind == "news":
            v = ctx.get("news_minutes"); return truth(v is not None and 0 <= float(v) <= float(e.get("within_min", 30)))
        if kind == "position_near":
            key = "position_near_tp_pct" if e.get("level") == "tp" else "position_near_sl_pct"
            v = ctx.get(key); return truth(v is not None and float(v) <= float(e.get("within_pct", 0.1)))
        if kind == "orderflow":
            metric = str(e.get("metric", "absorption"))
            if metric not in ("absorption", "hvn", "dom_wall", "delta", "cvd"): raise ConditionError(f"unknown orderflow metric {metric!r}")
            v = (ctx.get("orderflow") or {}).get(metric)
            return truth(v is not None and float(v) >= float(e.get("min", 0)))
        raise ConditionError(f"unknown event kind {kind!r}")
    op = cond.get("op")
    left = series(bars, cond.get("left"))
    right = series(bars, cond.get("right", {"value": 0}))
    with np.errstate(invalid="ignore"):
        if op == ">":
            out = left > right
        elif op == "<":
            out = left < right
        elif op == ">=":
            out = left >= right
        elif op == "<=":
            out = left <= right
        elif op in ("crosses_above", "crosses_below", "crosses"):
            pl, pr = np.roll(left, 1), np.roll(right, 1)
            up = (pl <= pr) & (left > right)
            dn = (pl >= pr) & (left < right)
            out = up if op == "crosses_above" else dn if op == "crosses_below" else (up | dn)
            if n:
                out[0] = False
        else:
            raise ConditionError(f"unknown op {op!r}")
    return np.where(np.isnan(left) | np.isnan(right), False, out)


def describe(cond: Any) -> str:
    """Human text for a condition (alerts list, AI replies)."""
    def s(x: Any) -> str:
        if isinstance(x, (int, float)):
            return f"{x:g}"
        if not isinstance(x, dict):
            return str(x)
        if "value" in x:
            return f"{x['value']:g}"
        if "line" in x:
            return "drawn line"
        if "of" in x:
            return f"{s(x['of'])}[{x.get('shift', 1)}]"
        if "ind" in x:
            args = ",".join(f"{v}" for k, v in x.items() if k not in ("ind", "out", "src"))
            return f"{x['ind'].upper()}({args}){'.' + x['out'] if 'out' in x else ''}"
        return str(x.get("src", "close"))

    if "all" in cond:
        return " AND ".join(f"({describe(c)})" for c in cond["all"])
    if "any" in cond:
        return " OR ".join(f"({describe(c)})" for c in cond["any"])
    if "not" in cond:
        return f"NOT ({describe(cond['not'])})"
    if "session" in cond:
        return f"in {cond['session']} session"
    if "hours" in cond:
        return f"between {cond['hours'][0]}:00 and {cond['hours'][1]}:00 UTC"
    if "channel" in cond: return f"price {cond.get('mode','enter')} channel"
    if "move" in cond: m=cond["move"]; return f"move {m.get('dir','either')} {m.get('pct')}% in {m.get('bars')} bars"
    if "volume_spike" in cond: return f"volume >= {cond['volume_spike'].get('mult')}x average"
    if "session_event" in cond: e=cond["session_event"]; return f"{e.get('session')} session {e.get('edge','open')}"
    if "time_alert" in cond: return f"time {cond['time_alert'].get('utc')} UTC"
    if "touch" in cond: return "price touches drawn line"
    if "event" in cond: return f"event: {cond['event'].get('kind')}"
    return f"{s(cond.get('left'))} {cond.get('op', '').replace('_', ' ')} {s(cond.get('right', 0))}"
