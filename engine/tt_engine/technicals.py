"""Technicals summary: oscillator and moving-average votes, a buy/sell gauge, ratings across
timeframes and pivot points from the previous day. Our own implementation of the common
"technical ratings" method; every value is computed here from the broker's bars.

Each indicator votes buy (1), neutral (0) or sell (-1) on the latest bar (MT5 includes the bar still forming, so the rating moves live, as TradingView's does). The oscillator
and moving-average ratings are the mean of their votes; the summary is the mean of the two.
"""
from __future__ import annotations

from typing import Any, Optional, Sequence

import numpy as np

from . import conditions as cnd

Bars = Sequence[dict[str, Any]]
MA_LENGTHS = (10, 20, 30, 50, 100, 200)
MTF_TIMEFRAMES = ("1", "5", "15", "30", "60", "240", "D", "W", "M")


def label(v: Optional[float]) -> str:
    if v is None:
        return "No data"
    if v > 0.5:
        return "Strong buy"
    if v > 0.1:
        return "Buy"
    if v >= -0.1:
        return "Neutral"
    if v >= -0.5:
        return "Sell"
    return "Strong sell"


def _hh(x: np.ndarray, n: int) -> np.ndarray:
    return cnd._rolling(x, n, np.max)


def _ll(x: np.ndarray, n: int) -> np.ndarray:
    return cnd._rolling(x, n, np.min)


def _stoch(c: np.ndarray, h: np.ndarray, lo: np.ndarray, n: int) -> np.ndarray:
    hh, ll = _hh(h, n), _ll(lo, n)
    with np.errstate(divide="ignore", invalid="ignore"):
        k = np.where(hh - ll == 0, 50.0, (c - ll) / (hh - ll) * 100)
    return np.where(np.isnan(hh) | np.isnan(ll), np.nan, k)


def _cci(c: np.ndarray, h: np.ndarray, lo: np.ndarray, n: int) -> np.ndarray:
    tp = (h + lo + c) / 3
    m = cnd.sma(tp, n)
    md = cnd._rolling(tp, n, lambda w, axis: np.mean(np.abs(w - w.mean(axis=axis, keepdims=True)), axis=axis))
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.where(md == 0, 0.0, (tp - m) / (0.015 * md))


def _dmi(c: np.ndarray, h: np.ndarray, lo: np.ndarray, n: int) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    up = np.diff(h, prepend=np.nan)
    dn = -np.diff(lo, prepend=np.nan)
    plus = np.where((up > dn) & (up > 0), up, 0.0)
    minus = np.where((dn > up) & (dn > 0), dn, 0.0)
    plus[0] = minus[0] = np.nan
    tr = cnd.rma(cnd.true_range(h, lo, c), n)
    with np.errstate(divide="ignore", invalid="ignore"):
        pdi = 100 * cnd.rma(plus, n) / tr
        mdi = 100 * cnd.rma(minus, n) / tr
        dx = np.where(pdi + mdi == 0, 0.0, 100 * np.abs(pdi - mdi) / (pdi + mdi))
    return cnd.rma(dx, n), pdi, mdi


def _hma(x: np.ndarray, n: int) -> np.ndarray:
    half = cnd.wma(x, max(1, n // 2))
    full = cnd.wma(x, n)
    return cnd.wma(2 * half - full, max(1, int(round(np.sqrt(n)))))


def _vwma(c: np.ndarray, v: np.ndarray, n: int) -> np.ndarray:
    num, den = cnd.sma(c * v, n), cnd.sma(v, n)
    with np.errstate(divide="ignore", invalid="ignore"):
        out = num / den
    return np.where(den == 0, cnd.sma(c, n), out)


def _uo(c: np.ndarray, h: np.ndarray, lo: np.ndarray) -> np.ndarray:
    pc = np.roll(c, 1)
    pc[0] = c[0]
    bp = c - np.minimum(lo, pc)
    tr = np.maximum(h, pc) - np.minimum(lo, pc)
    def avg(n: int) -> np.ndarray:
        s_tr = cnd._rolling(tr, n, np.sum)
        with np.errstate(divide="ignore", invalid="ignore"):
            return np.where(s_tr == 0, 0.0, cnd._rolling(bp, n, np.sum) / s_tr)
    return 100 * (4 * avg(7) + 2 * avg(14) + avg(28)) / 7


def _rising(x: np.ndarray, i: int) -> bool:
    return i > 0 and not np.isnan(x[i]) and not np.isnan(x[i - 1]) and x[i] > x[i - 1]


def _falling(x: np.ndarray, i: int) -> bool:
    return i > 0 and not np.isnan(x[i]) and not np.isnan(x[i - 1]) and x[i] < x[i - 1]


class _Series:
    """Every indicator the ratings use, computed once over the whole history."""

    def __init__(self, bars: Bars) -> None:
        self.c = c = cnd._arr(bars, "close")
        self.h = h = cnd._arr(bars, "high")
        self.lo = lo = cnd._arr(bars, "low")
        v = cnd._arr(bars, "volume")
        self.v = v if v.sum() > 0 else np.ones_like(c)
        self.rsi = cnd.rsi(c, 14)
        k = _stoch(c, h, lo, 14)
        self.stoch_k = cnd.sma(k, 3)
        self.stoch_d = cnd.sma(self.stoch_k, 3)
        self.cci = _cci(c, h, lo, 20)
        self.adx, self.pdi, self.mdi = _dmi(c, h, lo, 14)
        med = (h + lo) / 2
        self.ao = cnd.sma(med, 5) - cnd.sma(med, 34)
        self.mom = c - np.concatenate([np.full(10, np.nan), c[:-10]]) if len(c) > 10 else np.full(len(c), np.nan)
        self.macd = cnd.ema(c, 12) - cnd.ema(c, 26)
        self.macd_sig = cnd.ema(self.macd, 9)
        srsi = _stoch(self.rsi, self.rsi, self.rsi, 14)
        self.srsi_k = cnd.sma(srsi, 3)
        self.srsi_d = cnd.sma(self.srsi_k, 3)
        self.wpr = _stoch(c, h, lo, 14) - 100
        self.ema13 = cnd.ema(c, 13)
        self.bull = h - self.ema13
        self.bear = lo - self.ema13
        self.uo = _uo(c, h, lo)
        self.mas: list[tuple[str, np.ndarray]] = []
        for n in MA_LENGTHS:
            self.mas.append((f"EMA {n}", cnd.ema(c, n)))
            self.mas.append((f"SMA {n}", cnd.sma(c, n)))
        self.mas.append(("Ichimoku base line (9, 26, 52, 26)", (_hh(h, 26) + _ll(lo, 26)) / 2))
        self.mas.append(("VWMA 20", _vwma(c, self.v, 20)))
        self.mas.append(("Hull MA 9", _hma(c, 9)))

    def oscillators(self, i: int) -> list[dict[str, Any]]:
        def row(name: str, value: float, vote: Optional[int]) -> dict[str, Any]:
            ok = not np.isnan(value)
            return {"name": name, "value": round(float(value), 4) if ok else None,
                    "vote": vote if ok else None}
        s = self
        r = s.rsi[i]
        rows = [
            row("Relative Strength Index (14)", r,
                1 if r < 30 and _rising(s.rsi, i) else -1 if r > 70 and _falling(s.rsi, i) else 0),
            row("Stochastic %K (14, 3, 3)", s.stoch_k[i],
                1 if s.stoch_k[i] < 20 and s.stoch_k[i] > s.stoch_d[i] else -1 if s.stoch_k[i] > 80 and s.stoch_k[i] < s.stoch_d[i] else 0),
            row("Commodity Channel Index (20)", s.cci[i],
                1 if s.cci[i] < -100 and _rising(s.cci, i) else -1 if s.cci[i] > 100 and _falling(s.cci, i) else 0),
            row("Average Directional Index (14)", s.adx[i],
                1 if s.adx[i] > 20 and s.pdi[i] > s.mdi[i] and _rising(s.adx, i) else
                -1 if s.adx[i] > 20 and s.pdi[i] < s.mdi[i] and _rising(s.adx, i) else 0),
            row("Awesome Oscillator", s.ao[i],
                1 if s.ao[i] > 0 and _rising(s.ao, i) else -1 if s.ao[i] < 0 and _falling(s.ao, i) else 0),
            row("Momentum (10)", s.mom[i], 1 if _rising(s.mom, i) else -1 if _falling(s.mom, i) else 0),
            row("MACD Level (12, 26)", s.macd[i],
                1 if s.macd[i] > s.macd_sig[i] else -1 if s.macd[i] < s.macd_sig[i] else 0),
            row("Stochastic RSI Fast (3, 3, 14, 14)", s.srsi_k[i],
                1 if s.srsi_k[i] < 20 and s.srsi_k[i] > s.srsi_d[i] else -1 if s.srsi_k[i] > 80 and s.srsi_k[i] < s.srsi_d[i] else 0),
            row("Williams Percent Range (14)", s.wpr[i],
                1 if s.wpr[i] < -80 and _rising(s.wpr, i) else -1 if s.wpr[i] > -20 and _falling(s.wpr, i) else 0),
            row("Bull Bear Power", s.bull[i] + s.bear[i],
                1 if _rising(s.ema13, i) and s.bear[i] < 0 and _rising(s.bear, i) else
                -1 if _falling(s.ema13, i) and s.bull[i] > 0 and _falling(s.bull, i) else 0),
            row("Ultimate Oscillator (7, 14, 28)", s.uo[i], 1 if s.uo[i] > 70 else -1 if s.uo[i] < 30 else 0),
        ]
        return rows

    def moving_averages(self, i: int) -> list[dict[str, Any]]:
        c = self.c[i]
        out = []
        for name, arr in self.mas:
            m = arr[i]
            if np.isnan(m):
                out.append({"name": name, "value": None, "vote": None, "distance_pct": None})
                continue
            out.append({"name": name, "value": round(float(m), 6), "vote": 1 if m < c else -1 if m > c else 0,
                        "distance_pct": round(float((c / m - 1) * 100), 3) if m else None})
        return out


def _rate(rows: list[dict[str, Any]]) -> Optional[float]:
    votes = [r["vote"] for r in rows if r["vote"] is not None]
    return sum(votes) / len(votes) if votes else None


def _counts(rows: list[dict[str, Any]]) -> dict[str, int]:
    votes = [r["vote"] for r in rows if r["vote"] is not None]
    return {"buy": votes.count(1), "neutral": votes.count(0), "sell": votes.count(-1)}


def _summary_at(s: _Series, i: int) -> tuple[Optional[float], Optional[float], Optional[float]]:
    o = _rate(s.oscillators(i))
    m = _rate(s.moving_averages(i))
    if o is None or m is None:
        return o, m, None
    return o, m, (o + m) / 2


def analyse(bars: Bars, history: int = 60) -> dict[str, Any]:
    """Full technicals for the last bar, plus the summary rating for the last `history` bars."""
    if len(bars) < 35:
        return {"error": "need at least 35 bars", "bars": len(bars)}
    s = _Series(bars)
    i = len(bars) - 1
    osc, mas = s.oscillators(i), s.moving_averages(i)
    o, m = _rate(osc), _rate(mas)
    summary = (o + m) / 2 if o is not None and m is not None else None
    counts = {k: _counts(osc)[k] + _counts(mas)[k] for k in ("buy", "neutral", "sell")}
    hist = []
    for j in range(max(34, i - history + 1), i + 1):
        _, _, r = _summary_at(s, j)
        hist.append({"time_ms": int(bars[j].get("time_ms") or bars[j].get("time") or 0),
                     "rating": None if r is None else round(r, 4)})
    return {
        "time_ms": int(bars[i].get("time_ms") or bars[i].get("time") or 0), "close": float(s.c[i]),
        "summary": {"rating": summary, "label": label(summary), **counts},
        "oscillators": {"rating": o, "label": label(o), **_counts(osc), "rows": osc},
        "moving_averages": {"rating": m, "label": label(m), **_counts(mas), "rows": mas},
        "history": hist,
    }


def rating_only(bars: Bars) -> Optional[float]:
    if len(bars) < 35:
        return None
    s = _Series(bars)
    return _summary_at(s, len(bars) - 1)[2]


# ----- pivot points ---------------------------------------------------------------------------
def pivots(o: float, h: float, lo: float, c: float) -> dict[str, dict[str, float]]:
    """Five pivot methods from one finished period (usually yesterday)."""
    rng = h - lo
    p = (h + lo + c) / 3
    classic = {"R3": h + 2 * (p - lo), "R2": p + rng, "R1": 2 * p - lo, "P": p,
               "S1": 2 * p - h, "S2": p - rng, "S3": lo - 2 * (h - p)}
    fib = {"R3": p + rng, "R2": p + 0.618 * rng, "R1": p + 0.382 * rng, "P": p,
           "S1": p - 0.382 * rng, "S2": p - 0.618 * rng, "S3": p - rng}
    k = rng * 1.1
    cam = {"R4": c + k / 2, "R3": c + k / 4, "R2": c + k / 6, "R1": c + k / 12, "P": p,
           "S1": c - k / 12, "S2": c - k / 6, "S3": c - k / 4, "S4": c - k / 2}
    wp = (h + lo + 2 * c) / 4
    woodie = {"R3": h + 2 * (wp - lo), "R2": wp + rng, "R1": 2 * wp - lo, "P": wp,
              "S1": 2 * wp - h, "S2": wp - rng, "S3": lo - 2 * (h - wp)}
    x = (h + 2 * lo + c) if c < o else (2 * h + lo + c) if c > o else (h + lo + 2 * c)
    dm = {"R1": x / 2 - lo, "P": x / 4, "S1": x / 2 - h}
    rnd = lambda d: {k2: round(v, 6) for k2, v in d.items()}  # noqa: E731
    return {"Classic": rnd(classic), "Fibonacci": rnd(fib), "Camarilla": rnd(cam),
            "Woodie": rnd(woodie), "DM": rnd(dm)}


def pivots_from_daily(daily: Bars) -> Optional[dict[str, Any]]:
    """Pivots from the last finished daily bar (the one before the current day)."""
    if len(daily) < 2:
        return None
    b = daily[-2]
    return {"from_time_ms": int(b.get("time_ms") or b.get("time") or 0),
            "levels": pivots(float(b["open"]), float(b["high"]), float(b["low"]), float(b["close"]))}


# ----- dashboard tables (on-chart panels) -----------------------------------------------------
FX_CURRENCIES = ("USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF")
FX_PAIRS = ("EURUSD", "GBPUSD", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF", "USDJPY", "EURGBP", "EURJPY", "EURAUD",
            "EURNZD", "EURCAD", "EURCHF", "GBPJPY", "GBPAUD", "GBPNZD", "GBPCAD", "GBPCHF", "AUDJPY", "AUDNZD",
            "AUDCAD", "AUDCHF", "NZDJPY", "NZDCAD", "NZDCHF", "CADJPY", "CADCHF", "CHFJPY")


def above_ema(bars: Bars, length: int = 200) -> Optional[int]:
    """1 if the last close is above its EMA, -1 below, 0 on it, None without enough bars."""
    c = cnd._arr(bars, "close")
    if len(c) < length:
        return None
    e = cnd.ema(c, length)[-1]
    if np.isnan(e):
        return None
    return 1 if c[-1] > e else -1 if c[-1] < e else 0


def strength_label(score: int, n: int) -> str:
    """Score runs -n..n (n = pairs counted for that currency)."""
    if n == 0:
        return "No data"
    f = score / n
    return "Strong" if f >= 0.6 else "Mid strong" if f >= 0.2 else "Neutral" if f > -0.2 else "Mid weak" if f > -0.6 else "Weak"


def fx_strength(votes: dict[str, Optional[int]]) -> list[dict[str, Any]]:
    """Currency scores from each pair's close against its EMA: the base currency gets the pair's
    vote, the quote currency the opposite. Ranked strongest first."""
    score = {c: 0 for c in FX_CURRENCIES}
    count = {c: 0 for c in FX_CURRENCIES}
    for pair, v in votes.items():
        base, quote = pair[:3].upper(), pair[3:6].upper()
        if v is None or base not in score or quote not in score:
            continue
        score[base] += v
        score[quote] -= v
        count[base] += 1
        count[quote] += 1
    rows = [{"currency": c, "score": score[c], "pairs": count[c], "label": strength_label(score[c], count[c])} for c in FX_CURRENCIES]
    rows.sort(key=lambda r: (-r["score"], r["currency"]))
    for i, r in enumerate(rows):
        r["rank"] = i + 1
    return rows


def mtf_trend(per_tf: dict[str, Optional[int]], adx_value: Optional[float], adx_min: float = 20.0) -> dict[str, Any]:
    """Trend panel: close vs EMA on each timeframe, an ADX trend filter and a combined signal.
    The signal is only a summary of these votes, never an order."""
    votes = [v for v in per_tf.values() if v is not None]
    score = sum(votes)
    n = len(votes)
    trending = adx_value is not None and adx_value >= adx_min
    if n and trending and score == n:
        signal = "Buy"
    elif n and trending and score == -n:
        signal = "Sell"
    elif n and abs(score) >= n - 1 and n >= 3:
        signal = "Lean buy" if score > 0 else "Lean sell"
    else:
        signal = "Wait"
    return {"rows": [{"timeframe": tf, "vote": v, "state": "Up" if v == 1 else "Down" if v == -1 else "—"} for tf, v in per_tf.items()],
            "adx": None if adx_value is None else round(adx_value, 1), "trending": trending,
            "score": score, "of": n, "signal": signal}


def adx_last(bars: Bars, n: int = 14) -> Optional[float]:
    if len(bars) < n * 3:
        return None
    a, _, _ = _dmi(cnd._arr(bars, "close"), cnd._arr(bars, "high"), cnd._arr(bars, "low"), n)
    return None if np.isnan(a[-1]) else float(a[-1])
