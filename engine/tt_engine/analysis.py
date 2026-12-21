"""Deterministic market analysis the AI calls as tools, so levels and numbers come from code,
not from the model's guess. Input bars: dicts with time/open/high/low/close/volume (ms UTC)."""
from __future__ import annotations

import datetime as dt
from typing import Any

Bars = list[dict[str, Any]]


def atr(bars: Bars, n: int = 14) -> list[float]:
    out: list[float] = []
    prev_close = None
    a = None
    for b in bars:
        tr = b["high"] - b["low"] if prev_close is None else max(
            b["high"] - b["low"], abs(b["high"] - prev_close), abs(b["low"] - prev_close))
        a = tr if a is None else (a * (n - 1) + tr) / n  # Wilder smoothing
        out.append(a)
        prev_close = b["close"]
    return out


def swings(bars: Bars, left: int = 3, right: int = 3) -> list[dict[str, Any]]:
    """Fractal swing highs/lows confirmed by `right` bars (no repaint after confirmation)."""
    out = []
    for i in range(left, len(bars) - right):
        h, lo = bars[i]["high"], bars[i]["low"]
        if all(h > bars[j]["high"] for j in range(i - left, i)) and all(h >= bars[j]["high"] for j in range(i + 1, i + right + 1)):
            out.append({"kind": "high", "index": i, "time": bars[i]["time"], "price": h})
        if all(lo < bars[j]["low"] for j in range(i - left, i)) and all(lo <= bars[j]["low"] for j in range(i + 1, i + right + 1)):
            out.append({"kind": "low", "index": i, "time": bars[i]["time"], "price": lo})
    return out


def market_structure(bars: Bars, left: int = 3, right: int = 3) -> dict[str, Any]:
    """Trend from swing sequence plus BOS / CHoCH events on closes beyond the last swing."""
    sw = swings(bars, left, right)
    events = []
    trend = "range"
    last_high = last_low = None
    for i, b in enumerate(bars):
        for s in sw:
            if s["index"] + right == i:  # swing becomes known at this bar
                if s["kind"] == "high":
                    last_high = s
                else:
                    last_low = s
        if last_high and b["close"] > last_high["price"]:
            kind = "BOS" if trend == "up" else "CHoCH"
            events.append({"type": kind, "direction": "up", "time": b["time"], "level": last_high["price"]})
            trend, last_high = "up", None
        elif last_low and b["close"] < last_low["price"]:
            kind = "BOS" if trend == "down" else "CHoCH"
            events.append({"type": kind, "direction": "down", "time": b["time"], "level": last_low["price"]})
            trend, last_low = "down", None
    highs = [s for s in sw if s["kind"] == "high"][-2:]
    lows = [s for s in sw if s["kind"] == "low"][-2:]
    pattern = ""
    if len(highs) == 2 and len(lows) == 2:
        hh = highs[1]["price"] > highs[0]["price"]
        hl = lows[1]["price"] > lows[0]["price"]
        pattern = {(True, True): "HH+HL", (False, False): "LH+LL", (True, False): "HH+LL (expanding)",
                   (False, True): "LH+HL (contracting)"}[(hh, hl)]
    return {"trend": trend, "pattern": pattern, "events": events[-10:], "last_swings": sw[-6:]}


def sr_levels(bars: Bars, tolerance_atr: float = 0.25, min_touches: int = 2, max_levels: int = 8) -> list[dict[str, Any]]:
    """Cluster swing prices into support/resistance zones, ranked by touches and recency."""
    if len(bars) < 10:
        return []
    a = atr(bars)[-1]
    tol = a * tolerance_atr
    pts = sorted(swings(bars, 2, 2), key=lambda s: s["price"])
    clusters: list[list[dict[str, Any]]] = []
    for p in pts:
        if clusters and p["price"] - clusters[-1][-1]["price"] <= tol:
            clusters[-1].append(p)
        else:
            clusters.append([p])
    last = bars[-1]["close"]
    out = []
    for c in clusters:
        if len(c) < min_touches:
            continue
        price = sum(p["price"] for p in c) / len(c)
        recency = max(p["index"] for p in c) / len(bars)
        out.append({"price": round(price, 6), "low": min(p["price"] for p in c), "high": max(p["price"] for p in c),
                    "touches": len(c), "side": "resistance" if price > last else "support",
                    "score": round(len(c) + recency, 3), "last_time": max(p["time"] for p in c)})
    out.sort(key=lambda x: -x["score"])
    return out[:max_levels]


def fvg_zones(bars: Bars, min_atr: float = 0.1, unfilled_only: bool = True) -> list[dict[str, Any]]:
    """Three-candle fair value gaps; marks whether later price filled them."""
    a = atr(bars)
    out = []
    for i in range(2, len(bars)):
        b0, b2 = bars[i - 2], bars[i]
        if b2["low"] > b0["high"] and b2["low"] - b0["high"] >= a[i] * min_atr:
            z = {"direction": "bull", "time": bars[i - 1]["time"], "low": b0["high"], "high": b2["low"]}
        elif b2["high"] < b0["low"] and b0["low"] - b2["high"] >= a[i] * min_atr:
            z = {"direction": "bear", "time": bars[i - 1]["time"], "low": b2["high"], "high": b0["low"]}
        else:
            continue
        later = bars[i + 1:]
        if z["direction"] == "bull":
            z["filled"] = any(b["low"] <= z["low"] for b in later)
        else:
            z["filled"] = any(b["high"] >= z["high"] for b in later)
        if not (unfilled_only and z["filled"]):
            out.append(z)
    return out[-15:]


SESSIONS_UTC = {"asia": (0, 7), "london": (7, 12), "newyork": (13, 21)}


def session_ranges(bars: Bars, days: int = 3) -> list[dict[str, Any]]:
    """High/low of the Asia, London and New York sessions (UTC hours) for recent days."""
    by: dict[tuple[str, str], dict[str, Any]] = {}
    for b in bars:
        t = dt.datetime.fromtimestamp(b["time"] / 1000, dt.timezone.utc)
        for name, (h0, h1) in SESSIONS_UTC.items():
            if h0 <= t.hour < h1:
                key = (t.date().isoformat(), name)
                r = by.setdefault(key, {"date": key[0], "session": name, "high": b["high"], "low": b["low"]})
                r["high"], r["low"] = max(r["high"], b["high"]), min(r["low"], b["low"])
    dates = sorted({k[0] for k in by})[-days:]
    return [v for k, v in sorted(by.items()) if k[0] in dates]


def liquidity_pools(bars: Bars, tolerance_atr: float = 0.1) -> list[dict[str, Any]]:
    """Equal highs / equal lows (resting stops) that price has not yet swept."""
    if len(bars) < 10:
        return []
    tol = atr(bars)[-1] * tolerance_atr
    sw = swings(bars, 2, 2)
    out = []
    for kind in ("high", "low"):
        pts = [s for s in sw if s["kind"] == kind]
        for i in range(len(pts)):
            for j in range(i + 1, len(pts)):
                if abs(pts[i]["price"] - pts[j]["price"]) <= tol:
                    level = max(pts[i]["price"], pts[j]["price"]) if kind == "high" else min(pts[i]["price"], pts[j]["price"])
                    after = bars[pts[j]["index"] + 1:]
                    swept = any(b["high"] > level for b in after) if kind == "high" else any(b["low"] < level for b in after)
                    if not swept:
                        out.append({"kind": f"equal_{kind}s", "price": level, "times": [pts[i]["time"], pts[j]["time"]]})
    return out[-10:]
