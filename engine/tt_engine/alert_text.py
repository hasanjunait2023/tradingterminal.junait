"""Alert message placeholders: {{symbol}}, {{close}}, {{time}}... filled in when an alert fires.

The message an alert sends (app toast, Windows notification, Telegram, webhook) may hold placeholders from a fixed
whitelist. Rules:
- Only names in PLACEHOLDERS are filled; any other {{...}} is left exactly as written (so a typo shows up in the
  message instead of vanishing).
- One pass, left to right: a filled-in value is never scanned again, so an account or alert name that itself contains
  "{{close}}" stays text. Nothing in the message is evaluated as code; there are no expressions, filters or nesting.
- Prices are written with the symbol's digits (2 for XAUUSD, 5 for EURUSD); RSI with 1 decimal, change in % with 2.
- Text values are cut to a short length and stripped of control characters; the whole message is cut at MAX_TEXT.
- Times are in his time zone (the rule's tz_min, minutes east of UTC; the form sends the PC's offset).
"""
from __future__ import annotations

import datetime as dt
import math
import re
from typing import Any, Callable, Optional, Sequence

import numpy as np

from . import conditions as cnd

MAX_TEXT = 1000
MAX_VALUE = 120
_PAT = re.compile(r"\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,30})\s*\}\}")
_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")

PLACEHOLDERS: dict[str, str] = {
    "symbol": "the symbol, e.g. XAUUSD",
    "name": "the alert's name",
    "account": "the account's name",
    "timeframe": "the alert's timeframe, e.g. M5",
    "watchlist": "the watchlist's name (watchlist alerts)",
    "condition": "the condition in words",
    "price": "the price that set it off (the wick extreme for a wick touch)",
    "close": "the bar's close now",
    "open": "the bar's open",
    "high": "the bar's high",
    "low": "the bar's low",
    "volume": "the bar's (tick) volume",
    "change_pct": "change from the previous bar's close, %",
    "level": "the price level in the condition",
    "rsi": "RSI(14) on the alert's timeframe",
    "atr": "ATR(14) on the alert's timeframe",
    "time": "when it fired, in your time zone",
    "bar_time": "the bar's open time, in your time zone",
}
PRICE_LIKE = {"price", "close", "open", "high", "low", "level", "atr"}


def names(template: str) -> list[str]:
    return [m.group(1) for m in _PAT.finditer(template or "")]


def has_placeholders(template: str) -> bool:
    return any(n in PLACEHOLDERS for n in names(template))


def unknown(template: str) -> list[str]:
    seen: list[str] = []
    for n in names(template):
        if n not in PLACEHOLDERS and n not in seen:
            seen.append(n)
    return seen


def clean(v: Any, limit: int = MAX_VALUE) -> str:
    return _CTRL.sub("", str(v)).replace("\n", " ")[:limit]


def fmt_price(v: Optional[float], digits: Optional[int]) -> str:
    if v is None or not isinstance(v, (int, float)) or math.isnan(v) or math.isinf(v):
        return "—"
    d = 5 if digits is None else max(0, min(int(digits), 10))
    return f"{float(v):.{d}f}"


def fmt_time(ms: Optional[int], tz_min: int) -> str:
    if ms is None:
        return "—"
    t = dt.datetime.fromtimestamp(int(ms) / 1000, dt.timezone.utc) + dt.timedelta(minutes=int(tz_min))
    sign = "+" if tz_min >= 0 else "-"
    h, m = divmod(abs(int(tz_min)), 60)
    return t.strftime("%Y-%m-%d %H:%M:%S") + f" UTC{sign}{h}" + (f":{m:02d}" if m else "")


def infer_digits(bars: Sequence[dict[str, Any]]) -> Optional[int]:
    """Digits from the prices themselves when the instrument's are not known (at most 6)."""
    best = None
    for b in list(bars)[-20:]:
        for k in ("open", "high", "low", "close"):
            v = b.get(k)
            if not isinstance(v, (int, float)):
                continue
            s = f"{float(v):.6f}".rstrip("0")
            d = len(s.split(".")[1]) if "." in s else 0
            best = d if best is None else max(best, d)
    return best


def first_level(cond: Any) -> Optional[float]:
    """The constant price level in a single comparison (for {{level}} on indicator-free rules)."""
    if not isinstance(cond, dict):
        return None
    for side in ("right", "left"):
        x = cond.get(side)
        if isinstance(x, (int, float)) and not isinstance(x, bool):
            return float(x)
        if isinstance(x, dict) and set(x) == {"value"} and isinstance(x["value"], (int, float)):
            return float(x["value"])
    for k in ("any", "all"):
        if isinstance(cond.get(k), list) and cond[k]:
            return first_level(cond[k][0])
    return None


def render(template: str, get: Callable[[str], str]) -> str:
    """Fill whitelisted placeholders with get(name) in one pass; unknown ones are kept as written."""
    def sub(m: re.Match) -> str:
        n = m.group(1)
        if n not in PLACEHOLDERS:
            return m.group(0)
        try:
            return clean(get(n))
        except Exception:  # noqa: BLE001 - a value that can't be worked out shows as a dash, never breaks the alert
            return "—"
    return _PAT.sub(sub, template or "")[:MAX_TEXT]


def values(*, symbol: str, name: str, account: str, timeframe: str, watchlist: str, condition: Any,
           price: Optional[float], bars: Sequence[dict[str, Any]], level: Optional[float], digits: Optional[int],
           now: int, tz_min: int) -> Callable[[str], str]:
    """A lazy getter for render(): indicators are only worked out when the message asks for them."""
    d = digits if digits is not None else infer_digits(bars)
    last = bars[-1] if bars else {}
    prev = bars[-2] if len(bars) > 1 else None
    closes = np.array([float(b["close"]) for b in bars], float) if bars else np.zeros(0)

    def ind(kind: str) -> Optional[float]:
        if len(closes) < 16:
            return None
        if kind == "rsi":
            v = cnd.rsi(closes, 14)[-1]
        else:
            h = np.array([float(b["high"]) for b in bars], float)
            lo = np.array([float(b["low"]) for b in bars], float)
            v = cnd.rma(cnd.true_range(h, lo, closes), 14)[-1]
        return None if math.isnan(v) else float(v)

    def get(n: str) -> str:
        if n == "symbol":
            return symbol
        if n == "name":
            return name or cnd.describe(condition)
        if n == "account":
            return account
        if n == "timeframe":
            return cnd.tf_label(timeframe)
        if n == "watchlist":
            return watchlist
        if n == "condition":
            return cnd.describe(condition)
        if n == "price":
            return fmt_price(price, d)
        if n in ("close", "open", "high", "low"):
            return fmt_price(last.get(n), d)
        if n == "volume":
            v = last.get("volume")
            return f"{float(v):g}" if isinstance(v, (int, float)) else "—"
        if n == "change_pct":
            if not prev or not prev.get("close"):
                return "—"
            return f"{(float(last['close']) / float(prev['close']) - 1) * 100:+.2f}"
        if n == "level":
            return fmt_price(level, d)
        if n == "rsi":
            v = ind("rsi")
            return "—" if v is None else f"{v:.1f}"
        if n == "atr":
            return fmt_price(ind("atr"), d)
        if n == "time":
            return fmt_time(now, tz_min)
        if n == "bar_time":
            return fmt_time(last.get("time"), tz_min)
        return "—"
    return get
