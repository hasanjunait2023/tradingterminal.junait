"""Free market context: economic calendar (ForexFactory's public weekly feed), news headlines from
RSS feeds, a symbol screener and currency strength. All read-only; nothing here trades.

The calendar also feeds the risk engine's news lock: high-impact events become NewsEvent entries
for the symbols whose currencies they move.
"""
from __future__ import annotations

import datetime as dt
import html
import logging
import re
import time
import xml.etree.ElementTree as ET
from typing import Any, Optional, Sequence

import httpx
import numpy as np

from . import conditions as cnd
from .risk import NewsEvent

log = logging.getLogger(__name__)

CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json"
DEFAULT_FEEDS = [
    "https://www.forexlive.com/feed/news",
    "https://www.fxstreet.com/rss/news",
]
USER_AGENT = "TradingTerminal/1.0 (personal desktop app)"


def parse_calendar(raw: Sequence[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for e in raw:
        try:
            t = dt.datetime.fromisoformat(str(e.get("date")))
        except ValueError:
            continue
        if t.tzinfo is None:  # no offset: the time zone is unknown, so the event can't drive a news lock window
            continue
        t = t.astimezone(dt.timezone.utc)
        out.append({
            "time_ms": int(t.timestamp() * 1000), "currency": str(e.get("country", "")).upper(), "title": str(e.get("title", "")),
            "impact": str(e.get("impact", "")), "forecast": e.get("forecast", ""), "previous": e.get("previous", ""), "actual": e.get("actual", ""),
        })
    return sorted(out, key=lambda x: x["time_ms"])


def news_events(calendar: Sequence[dict[str, Any]], symbols: Sequence[str]) -> list[NewsEvent]:
    """High-impact calendar items as news-lock events for the symbols that contain their currency."""
    out = []
    for e in calendar:
        if e["impact"].lower() != "high" or not e["currency"]:
            continue
        cur = e["currency"]
        hit = [s for s in symbols if cur in s.upper() or (cur == "USD" and any(k in s.upper() for k in ("XAU", "XAG", "US30", "NAS", "SPX", "OIL", "BTC")))]
        if hit:
            out.append(NewsEvent(time_ms=e["time_ms"], title=f"{cur} {e['title']}", symbols=hit, currency=cur, impact="high"))
    return out


def lock_events(calendar: Sequence[dict[str, Any]], symbols: Sequence[str] = ()) -> list[NewsEvent]:
    """Every high- and medium-impact item as a news-lock event with its currency and impact, whatever the
    symbols watched now (the own news lock matches by currency, so an order on any symbol is covered).
    symbols, when given, fill NewsEvent.symbols for display; the prop lock takes only "high" ones."""
    out = []
    for e in calendar:
        imp = str(e.get("impact", "")).lower()
        cur = str(e.get("currency", "")).upper()
        if imp not in ("high", "medium") or not cur:
            continue
        hit = [s for s in symbols if cur in s.upper() or (cur == "USD" and any(k in s.upper() for k in ("XAU", "XAG", "US30", "NAS", "SPX", "OIL", "BTC")))]
        out.append(NewsEvent(time_ms=e["time_ms"], title=f"{cur} {e['title']}", symbols=hit, currency=cur, impact=imp))
    return out


_TAG = re.compile(r"<[^>]+>")


def parse_rss(xml_text: str, source: str) -> list[dict[str, Any]]:
    items = []
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return items
    for it in root.iter("item"):
        title = (it.findtext("title") or "").strip()
        link = (it.findtext("link") or "").strip()
        pub = it.findtext("pubDate") or ""
        try:
            t = int(dt.datetime.strptime(pub[:25].strip(), "%a, %d %b %Y %H:%M:%S").replace(tzinfo=dt.timezone.utc).timestamp() * 1000)
        except ValueError:
            t = 0
        desc = html.unescape(_TAG.sub("", it.findtext("description") or "")).strip()[:300]
        if title and link.startswith("https://"):
            items.append({"title": html.unescape(title), "link": link, "time_ms": t, "summary": desc, "source": source})
    return items


class MarketData:
    def __init__(self, feeds: Optional[list[str]] = None) -> None:
        self.feeds = feeds or DEFAULT_FEEDS
        self._cal: tuple[float, list[dict[str, Any]]] = (0.0, [])
        self._cal_ok_at = 0.0  # time.time() of the last successful calendar fetch (0 = never)
        self._news: tuple[float, list[dict[str, Any]]] = (0.0, [])

    async def calendar(self, force: bool = False) -> list[dict[str, Any]]:
        if not force and time.time() - self._cal[0] < 1800:
            return self._cal[1]
        try:
            async with httpx.AsyncClient(timeout=15, headers={"User-Agent": USER_AGENT}) as c:
                r = await c.get(CALENDAR_URL)
                r.raise_for_status()
                self._cal = (time.time(), parse_calendar(r.json()))
                self._cal_ok_at = self._cal[0]
        except Exception as e:  # noqa: BLE001 - keep the last good copy
            log.warning("calendar fetch failed: %s", e)
            self._cal = (time.time() - 1500, self._cal[1])  # retry in 5 minutes
        return self._cal[1]

    CALENDAR_MAX_AGE_S = 12 * 3600

    def calendar_ok(self, now: Optional[float] = None) -> bool:
        """True while the last good copy is recent enough to drive the news lock (it fails open otherwise)."""
        return bool(self._cal_ok_at) and ((now or time.time()) - self._cal_ok_at) < self.CALENDAR_MAX_AGE_S

    async def news(self, force: bool = False) -> list[dict[str, Any]]:
        if not force and time.time() - self._news[0] < 300:
            return self._news[1]
        items: list[dict[str, Any]] = []
        async with httpx.AsyncClient(timeout=15, headers={"User-Agent": USER_AGENT}, follow_redirects=True) as c:
            for url in self.feeds:
                try:
                    r = await c.get(url)
                    r.raise_for_status()
                    items += parse_rss(r.text, url.split("/")[2])
                except Exception as e:  # noqa: BLE001
                    log.warning("news feed %s failed: %s", url, e)
        if items:
            self._news = (time.time(), sorted(items, key=lambda x: -x["time_ms"])[:150])
        return self._news[1]


# ----- screener and strength ---------------------------------------------------------------
def technical_rating(bars: Sequence[dict[str, Any]]) -> Optional[float]:
    """Same votes as the chart's Technical Ratings indicator, at the last bar: -1 (strong sell) .. 1."""
    if len(bars) < 30:
        return None
    c = np.array([b["close"] for b in bars], float)
    votes_ma = []
    for n in (10, 20, 30, 50, 100, 200):
        for f in (cnd.sma, cnd.ema):
            m = f(c, n)[-1]
            if not np.isnan(m):
                votes_ma.append(1 if c[-1] > m else -1 if c[-1] < m else 0)
    r = cnd.rsi(c, 14)
    osc = []
    if not np.isnan(r[-1]) and not np.isnan(r[-2]):
        osc.append(1 if r[-1] < 30 and r[-1] > r[-2] else -1 if r[-1] > 70 and r[-1] < r[-2] else 0)
    line = cnd.ema(c, 12) - cnd.ema(c, 26)
    sig = cnd.ema(line, 9)
    if not np.isnan(sig[-1]):
        osc.append(1 if line[-1] > sig[-1] else -1 if line[-1] < sig[-1] else 0)
    if not votes_ma or not osc:
        return None
    return (sum(votes_ma) / len(votes_ma) + sum(osc) / len(osc)) / 2


def screen_row(symbol: str, bars: Sequence[dict[str, Any]], condition: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    if len(bars) < 2:
        return {"symbol": symbol, "error": "no data"}
    c = np.array([b["close"] for b in bars], float)
    h = np.array([b["high"] for b in bars], float)
    lo = np.array([b["low"] for b in bars], float)
    a = cnd.rma(cnd.true_range(h, lo, c), 14)
    r = cnd.rsi(c, 14)
    row: dict[str, Any] = {
        "symbol": symbol, "last": float(c[-1]), "change_pct": round(float((c[-1] / c[-2] - 1) * 100), 3),
        # watchlist day change: previous daily close is the honest baseline (TV Chg/Chg%);
        # the UI recomputes live from the tick against prev_close, never invents a price
        "prev_close": float(c[-2]), "change": float(c[-1] - c[-2]),
        "day_open": float(bars[-1].get("open", c[-1])),
        "atr_pct": round(float(a[-1] / c[-1] * 100), 3) if not np.isnan(a[-1]) else None,
        "rsi": round(float(r[-1]), 1) if not np.isnan(r[-1]) else None,
        "rating": technical_rating(bars),
        "high_20": float(h[-20:].max()), "low_20": float(lo[-20:].min()),
    }
    if condition:
        row["match"] = bool(cnd.evaluate(bars, condition)[-1])
    return row


CURRENCIES = ["USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF"]


def currency_strength(changes: dict[str, float]) -> dict[str, float]:
    """Average % move of each currency across the pairs given (EURUSD +0.2% = EUR +0.2, USD -0.2)."""
    tot: dict[str, list[float]] = {k: [] for k in CURRENCIES}
    for sym, ch in changes.items():
        s = sym.upper()[:6]
        base, quote = s[:3], s[3:6]
        if base in tot and quote in tot:
            tot[base].append(ch)
            tot[quote].append(-ch)
    return {k: round(sum(v) / len(v), 3) for k, v in tot.items() if v}
