"""Free market context: economic calendar (ForexFactory's public weekly feed), news headlines from
RSS feeds, a symbol screener and currency strength. All read-only; nothing here trades.

The calendar also feeds the risk engine's news lock: high-impact events become NewsEvent entries
for the symbols whose currencies they move.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import html
import logging
import re
import time
import xml.etree.ElementTree as ET
from collections import Counter
from email.utils import parsedate_to_datetime
from functools import lru_cache
from typing import Any, Optional, Sequence
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
import numpy as np

from . import conditions as cnd
from .risk import NewsEvent

log = logging.getLogger(__name__)

CALENDAR_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json"
# Free public RSS only (no keys, no pro wire). Every URL below was fetched and returned RSS items
# on 2026-12-23; a feed that dies later only drops out of the merge (see MarketData.news).
DEFAULT_FEEDS = [
    # FX wires
    "https://www.forexlive.com/feed/news",
    "https://www.fxstreet.com/rss/news",
    "https://www.actionforex.com/feed/",
    "https://www.investing.com/rss/news.rss",
    # central banks (the primary source for rate decisions and speeches)
    "https://www.federalreserve.gov/feeds/press_monetary.xml",
    "https://www.ecb.europa.eu/rss/press.html",
    "https://www.bankofengland.co.uk/rss/news",
    # broad markets
    "https://feeds.marketwatch.com/marketwatch/topstories/",
    "https://www.cnbc.com/id/100003114/device/rss/rss.html",
    "https://feeds.feedburner.com/zerohedge/feed",
    # crypto and energy
    "https://cointelegraph.com/rss",
    "https://www.coindesk.com/arc/outboundfeeds/rss/",
    "https://oilprice.com/rss/main",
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
_WS = re.compile(r"\s+")


def _clean(text: str) -> str:
    return _WS.sub(" ", html.unescape(_TAG.sub(" ", text or ""))).strip()


def parse_feed_time(raw: str) -> int:
    """Feed date -> epoch ms UTC, 0 when unreadable. Handles RFC 822 with a real offset
    ("Mon, 21 Dec 2026 12:00:00 +0100" is 11:00 UTC, not 12:00), a trailing Z, no seconds,
    and ISO dates; a date with no zone at all is read as UTC (that is how the feeds that
    omit the zone publish, e.g. Investing.com)."""
    s = (raw or "").strip()
    if not s:
        return 0
    parsed: Optional[dt.datetime] = None
    try:
        parsed = parsedate_to_datetime(s)
    except (ValueError, TypeError):
        try:
            parsed = dt.datetime.fromisoformat(s.replace("Z", "+00:00").replace("z", "+00:00"))
        except ValueError:
            return 0
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return int(parsed.timestamp() * 1000)


# ----- headline tagging and importance -----------------------------------------------------
# Deterministic keyword rules over the headline text (the same spirit as ai/newsreader.py, but
# here every match is kept, not just the first subject). This is a reading aid for the panel,
# not a wire service's rating: "importance" says the headline mentions a market-moving topic.
_TAG_CURRENCIES = ("USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF", "CNY")
_CURRENCY_WORDS: dict[str, tuple[str, ...]] = {
    "USD": ("dollar", "greenback", "fed", "federal reserve", "fomc", "powell", "treasury", "treasuries",
            "u.s.", "united states", "america", "american", "nfp", "nonfarm", "non-farm"),
    "EUR": ("euro", "eurozone", "ecb", "lagarde", "germany", "german", "france", "french", "italy", "italian"),
    "GBP": ("pound", "sterling", "boe", "bank of england", "bailey", "britain", "british", "u.k.", "united kingdom"),
    "JPY": ("yen", "boj", "bank of japan", "ueda", "japan", "japanese"),
    "AUD": ("aussie", "rba", "australia", "australian"),
    "NZD": ("kiwi", "rbnz", "new zealand"),
    "CAD": ("loonie", "boc", "bank of canada", "canada", "canadian"),
    "CHF": ("franc", "snb", "swiss", "switzerland"),
    "CNY": ("yuan", "renminbi", "pboc", "china", "chinese", "beijing"),
}
_SYMBOL_WORDS: dict[str, tuple[str, ...]] = {
    "XAUUSD": ("gold", "xau", "bullion"),
    "XAGUSD": ("silver", "xag"),
    "USOIL": ("oil", "crude", "wti", "brent", "opec"),
    "BTCUSD": ("bitcoin", "btc"),
    "ETHUSD": ("ethereum", "ether", "eth"),
    "US30": ("dow jones", "dow"),
    "NAS100": ("nasdaq",),
    "SPX500": ("s&p 500", "s&p", "spx", "sp500"),
    "GER40": ("dax",),
    "DXY": ("dollar index", "dxy"),
}
_PAIR = re.compile(r"\b(USD|EUR|GBP|JPY|AUD|NZD|CAD|CHF|CNY|XAU|XAG|BTC|ETH)/?(USD|EUR|GBP|JPY|AUD|NZD|CAD|CHF|CNY)\b")


@lru_cache(maxsize=512)
def _word_pattern(word: str) -> re.Pattern[str]:
    """Compiled once per keyword: tagging/importance test ~150 fixed words against every
    headline, so recompiling the pattern per call dominated the parse cost."""
    return re.compile(rf"(?<![a-z0-9]){re.escape(word)}(?![a-z0-9])")


def _word_hit(text: str, word: str) -> bool:
    # substring pre-check: most keywords are absent from most headlines, and a regex
    # match would imply the literal word is present anyway
    return word in text and _word_pattern(word).search(text) is not None


def tag_headline(title: str, summary: str = "", categories: Sequence[str] = ()) -> dict[str, list[str]]:
    """Currencies and symbols a headline is about: pair codes (EURUSD, EUR/USD), currency codes,
    central-bank / country words and asset words (gold -> XAUUSD, bitcoin -> BTCUSD, ...)."""
    text = f" {title} {summary} {' '.join(categories)} ".lower()
    upper = f" {title} {summary} ".upper()
    currencies: set[str] = set()
    symbols: set[str] = set()
    for base, quote in _PAIR.findall(upper):
        if base == quote:
            continue
        symbols.add(f"{base}{quote}")
        currencies.update(c for c in (base, quote) if c in _TAG_CURRENCIES)
    for cur in _TAG_CURRENCIES:
        if _word_hit(text, cur.lower()) or any(_word_hit(text, w) for w in _CURRENCY_WORDS[cur]):
            currencies.add(cur)
    for sym, words in _SYMBOL_WORDS.items():
        if any(_word_hit(text, w) for w in words):
            symbols.add(sym)
    ordered_symbols = [s for s in _SYMBOL_WORDS if s in symbols] + sorted(symbols.difference(_SYMBOL_WORDS))
    return {"currencies": [c for c in _TAG_CURRENCIES if c in currencies], "symbols": ordered_symbols}


# weight per topic; a title hit counts in full, a summary-only hit half (rounded down per topic)
_IMPORTANCE_WORDS: tuple[tuple[str, int], ...] = (
    ("rate decision", 4), ("fomc", 4), ("holds rates", 4), ("raises rates", 4), ("cuts rates", 4),
    ("rate hike", 4), ("rate cut", 4), ("emergency", 4), ("intervention", 4), ("default", 4), ("bailout", 4),
    ("cpi", 3), ("nonfarm", 3), ("non-farm", 3), ("payrolls", 3), ("interest rate", 3), ("monetary policy", 3),
    ("inflation", 2), ("unemployment", 2), ("gdp", 2), ("central bank", 2), ("tariff", 2), ("tariffs", 2),
    ("sanction", 2), ("sanctions", 2), ("war", 2), ("recession", 2), ("powell", 2), ("lagarde", 2),
    ("jobs report", 2), ("retail sales", 2), ("pmi", 2), ("opec", 2),
    ("speech", 1), ("speaks", 1), ("minutes", 1), ("record high", 1), ("record low", 1), ("surges", 1),
    ("plunges", 1), ("selloff", 1), ("sell-off", 1), ("rally", 1), ("election", 1), ("forecast", 1),
)


def headline_importance(title: str, summary: str = "", source_count: int = 1) -> tuple[str, int]:
    """(label, score): high >= 4, medium >= 2, else low. A story carried by 3+ feeds gets +1:
    several wires running the same headline is itself a signal. Keyword heuristic only."""
    t, s = f" {title.lower()} ", f" {summary.lower()} "
    score = 0
    for word, weight in _IMPORTANCE_WORDS:
        if _word_hit(t, word):
            score += weight
        elif _word_hit(s, word):
            score += weight // 2
    if source_count >= 3:
        score += 1
    return ("high" if score >= 4 else "medium" if score >= 2 else "low"), score


NEWS_STALE_AFTER_MS = 24 * 3_600_000     # older than a day: shown, but marked stale
NEWS_MAX_AGE_MS = 7 * 24 * 3_600_000     # older than a week: not news any more, dropped in the merge
NEWS_FUTURE_TOLERANCE_MS = 3_600_000     # dated over an hour ahead: not news yet (or a broken feed clock), dropped
NEWS_LIMIT = 250
NEWS_PER_FEED_LIMIT = 60  # newest items kept per feed, applied in parse_rss before the merge
NEWS_FEED_MAX_BYTES = 2 * 1024 * 1024    # one feed body cap, enforced while streaming and again before the XML parse
NEWS_FEED_TIMEOUT_S = 15                 # whole-feed deadline: a slow-drip body cannot hold the panel open


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def parse_rss(xml_text: str, source: str) -> list[dict[str, Any]]:
    """RSS <item> and Atom <entry> alike, https links only. Each item carries its tags and
    importance so every caller (panel, AI reader) sees the same fields. Only the newest
    NEWS_PER_FEED_LIMIT items are kept (tagged/scored), so one prolific or broken feed cannot
    flood the merge or make parsing unbounded. A body over the NEWS_FEED_MAX_BYTES cap is
    rejected whole (never truncated into a partial parse that looks complete): the feed
    counts as failed, so the partial-failure path keeps its last good headlines, marked
    partial. (The fetch path caps raw bytes while streaming; this re-check caps the text
    handed to the XML parser.)"""
    if len(xml_text) > NEWS_FEED_MAX_BYTES:
        log.warning("news feed %s rejected: body over the %d-byte cap", source, NEWS_FEED_MAX_BYTES)
        return []
    raw_items: list[tuple[str, str, int, str, list[str]]] = []
    try:
        root = ET.fromstring(xml_text.lstrip("﻿"))
    except ET.ParseError:
        return []
    for it in root.iter():
        if _local(it.tag) not in ("item", "entry"):
            continue
        fields: dict[str, str] = {}
        categories: list[str] = []
        link = ""
        for child in it:
            name = _local(child.tag)
            text = (child.text or "").strip()
            if name == "link":
                href = (child.get("href") or "").strip()
                if href and child.get("rel") in (None, "alternate"):
                    link = href
                elif text and not link:
                    link = text
            elif name == "category":
                if text:
                    categories.append(text)
                elif child.get("term"):
                    categories.append(str(child.get("term")))
            elif name not in fields and text:
                fields[name] = text
        title = _clean(fields.get("title", ""))
        if not title or not link.startswith("https://"):
            continue
        summary = _clean(fields.get("description") or fields.get("summary") or fields.get("content") or "")[:300]
        time_ms = 0
        for key in ("pubdate", "published", "updated", "date"):
            time_ms = parse_feed_time(fields.get(key, ""))
            if time_ms:
                break
        raw_items.append((title, link, time_ms, summary, categories))
    # newest first (stable, so feed order breaks ties), capped before the tagging work
    raw_items.sort(key=lambda x: -x[2])
    items = []
    for title, link, time_ms, summary, categories in raw_items[:NEWS_PER_FEED_LIMIT]:
        tags = tag_headline(title, summary, categories)
        importance, score = headline_importance(title, summary)
        items.append({"title": title, "link": link, "time_ms": time_ms, "summary": summary, "source": source,
                      "currencies": tags["currencies"], "symbols": tags["symbols"],
                      "importance": importance, "importance_score": score, "sources": [source]})
    return items


def _canonical_link(link: str) -> str:
    """Link identity for dedupe: tracking parameters and a trailing slash do not make a new story."""
    try:
        parts = urlsplit(link)
    except ValueError:
        return link
    query = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True)
             if not k.lower().startswith("utm_") and k.lower() not in ("fbclid", "gclid", "ref", "source")]
    return urlunsplit((parts.scheme.lower(), parts.netloc.lower(), parts.path.rstrip("/") or "/",
                       urlencode(query), ""))


@lru_cache(maxsize=1024)
def _title_key(title: str) -> str:
    t = re.sub(r"^(breaking|update|live|watch|video)\s*[:\-–]\s*", "", title.strip().lower())
    return _WS.sub(" ", re.sub(r"[^a-z0-9 ]", " ", t)).strip()


def _absorb(twin: dict[str, Any], item: dict[str, Any]) -> None:
    """Fold a duplicate into the kept item: every source named, newest time, longest summary,
    tags unioned. Partial only survives when every copy is partial: one fresh copy of the
    story confirms it, a retained last-good copy alone does not."""
    twin["partial"] = bool(twin.get("partial")) and bool(item.get("partial"))
    for src in item.get("sources") or []:
        if src and src not in twin["sources"]:
            twin["sources"].append(src)
    twin["time_ms"] = max(int(twin.get("time_ms") or 0), int(item.get("time_ms") or 0))
    if len(str(item.get("summary", ""))) > len(str(twin.get("summary", ""))):
        twin["summary"] = item["summary"]
    for field in ("currencies", "symbols"):
        merged = list(twin.get(field) or [])
        merged += [v for v in (item.get(field) or []) if v not in merged]
        twin[field] = merged


_FUZZY_WINDOW_MS = 6 * 3_600_000


def _title_words(title: str) -> frozenset[str]:
    return frozenset(_title_key(title).split())


def _number_words(words: frozenset[str]) -> frozenset[str]:
    return frozenset(w for w in words if any(ch.isdigit() for ch in w))


def _same_story_sets(wa: frozenset[str], na: frozenset[str], ta: int, source_a: Any,
                     wb: frozenset[str], nb: frozenset[str], tb: int, source_b: Any) -> bool:
    """Near-duplicate headlines from different wires: same numbers, >= 85% shared title words
    (Jaccard), within 6 hours, on precomputed word/number sets. The number guard stops a
    price-forecast series ("EUR/USD eyes 1.16" / "EUR/USD eyes 1.17") collapsing into one
    story. Cheap guards (time, source, size) run before any set intersection."""
    if not ta or not tb or abs(ta - tb) > _FUZZY_WINDOW_MS:
        return False
    if source_a == source_b:
        return False
    if len(wa) < 4 or len(wb) < 4:
        return False
    if na != nb:
        return False
    if min(len(wa), len(wb)) * 100 < 85 * max(len(wa), len(wb)):  # Jaccard cannot reach 85%
        return False
    shared = len(wa & wb)
    return shared * 100 >= 85 * (len(wa) + len(wb) - shared)


def _same_story(a: dict[str, Any], b: dict[str, Any]) -> bool:
    wa, wb = _title_words(str(a.get("title", ""))), _title_words(str(b.get("title", "")))
    return _same_story_sets(wa, _number_words(wa), int(a.get("time_ms") or 0), a.get("source"),
                            wb, _number_words(wb), int(b.get("time_ms") or 0), b.get("source"))


def merge_news(items: Sequence[dict[str, Any]], now_ms: Optional[int] = None,
               limit: int = NEWS_LIMIT) -> list[dict[str, Any]]:
    """One list from every feed: duplicates (same canonical link, same normalised title, or a
    near-identical headline from another wire) collapse into one item that names every source,
    newest first. Items older than a week drop out; items older than a day (or with no readable
    date) are marked stale; an item dated over an hour in the future drops out too (not news
    yet, or a broken feed clock -- either way it must not pin itself on top or suppress the
    stale banner), while one inside that hour keeps its date and sorts as now. A retained
    last-good item (partial=True, its feed did not answer) stays marked partial and stale
    unless a fresh copy of the same story confirms it. Over the limit, the oldest
    low-importance items go first, so a prolific wire cannot flood out a two-day-old
    central-bank release."""
    now = int(now_ms if now_ms is not None else time.time() * 1000)
    kept: list[dict[str, Any]] = []
    by_link: dict[str, dict[str, Any]] = {}
    by_title: dict[str, dict[str, Any]] = {}
    for raw in sorted(items, key=lambda x: -min(int(x.get("time_ms") or 0), now)):
        t = int(raw.get("time_ms") or 0)
        if t and (now - t > NEWS_MAX_AGE_MS or t - now > NEWS_FUTURE_TOLERANCE_MS):
            continue
        item = dict(raw)
        item.setdefault("sources", [item.get("source", "")])
        link_key, title_key = _canonical_link(str(item.get("link", ""))), _title_key(str(item.get("title", "")))
        twin = by_link.get(link_key) or (by_title.get(title_key) if title_key else None)
        if twin is not None:
            _absorb(twin, item)
            by_link.setdefault(link_key, twin)
            if title_key:
                by_title.setdefault(title_key, twin)
            continue
        kept.append(item)
        by_link[link_key] = item
        if title_key:
            by_title[title_key] = item
    # Fuzzy cross-wire dedupe, bucketed instead of comparing every pair (the old scan rebuilt
    # both word sets per pair: ~10 s for 400 headlines, on the engine event loop). Word/number
    # sets are precomputed once per item, and a kept item is indexed under
    # (number-set, prefix word, 6-hour time bucket); only bucket-mates are ever compared.
    # That candidate set is a superset of the possible matches: a match needs equal number
    # sets, times within one window (so buckets differ by at most one), and -- prefix filter --
    # a shared prefix word, where the prefix is the rarest (len - ceil(0.85*len) + 1) title
    # words: Jaccard >= 0.85 forces an overlap of at least ceil(0.85*len) words, which two
    # disjoint prefixes of that length cannot reach. Candidates are still tested in deduped
    # order with the full predicate, so the first twin wins exactly as in the all-pairs scan.
    metas: list[list[Any]] = []
    doc_freq: Counter[str] = Counter()
    for item in kept:
        words = _title_words(str(item.get("title", "")))
        metas.append([words, _number_words(words), ()])
        doc_freq.update(words)
    for meta in metas:
        words = meta[0]
        if len(words) >= 4:
            rarest_first = sorted(words, key=lambda w: (doc_freq[w], w))
            meta[2] = tuple(rarest_first[:len(words) - (85 * len(words) + 99) // 100 + 1])
    deduped: list[dict[str, Any]] = []
    deduped_meta: list[list[Any]] = []
    buckets: dict[tuple[frozenset[str], str, int], list[int]] = {}

    def index(idx: int, meta: list[Any], time_ms: int) -> None:
        if not time_ms or not meta[2]:
            return
        bucket = time_ms // _FUZZY_WINDOW_MS
        for token in meta[2]:
            buckets.setdefault((meta[1], token, bucket), []).append(idx)

    for item, meta in zip(kept, metas):  # newest first, so the freshest wording is kept
        words, numbers, prefix = meta
        t = int(item.get("time_ms") or 0)
        twin_idx: Optional[int] = None
        if t and prefix:
            bucket = t // _FUZZY_WINDOW_MS
            candidates = {idx for token in prefix for b in (bucket - 1, bucket, bucket + 1)
                          for idx in buckets.get((numbers, token, b), ())}
            for idx in sorted(candidates):
                twin = deduped[idx]
                twin_words, twin_numbers, _ = deduped_meta[idx]
                if _same_story_sets(twin_words, twin_numbers, int(twin.get("time_ms") or 0),
                                    twin.get("source"), words, numbers, t, item.get("source")):
                    twin_idx = idx
                    break
        if twin_idx is None:
            index(len(deduped), meta, t)
            deduped.append(item)
            deduped_meta.append(meta)
        else:
            twin = deduped[twin_idx]
            before = int(twin.get("time_ms") or 0)
            _absorb(twin, item)
            after = int(twin.get("time_ms") or 0)
            if after != before:  # absorbed a newer copy: index its new time bucket as well
                index(twin_idx, deduped_meta[twin_idx], after)
    for item in deduped:
        t = int(item.get("time_ms") or 0)
        item["partial"] = bool(item.get("partial"))
        item["stale"] = item["partial"] or not t or now - t > NEWS_STALE_AFTER_MS
        item["currencies"] = [c for c in _TAG_CURRENCIES if c in (item.get("currencies") or [])]
        syms = item.get("symbols") or []
        item["symbols"] = [s for s in _SYMBOL_WORDS if s in syms] + sorted(set(syms).difference(_SYMBOL_WORDS))
        item["importance"], item["importance_score"] = headline_importance(
            str(item.get("title", "")), str(item.get("summary", "")), len(item.get("sources") or []))
    if len(deduped) > limit:
        rank = {"high": 2, "medium": 1, "low": 0}
        deduped = sorted(deduped, key=lambda x: (-rank[x["importance"]],
                                                 -min(int(x.get("time_ms") or 0), now)))[:limit]
    deduped.sort(key=lambda x: -min(int(x.get("time_ms") or 0), now))
    return deduped


def _parse_and_merge(raw_batches: Sequence[tuple[str, str]], now_ms: int,
                     retained: Sequence[dict[str, Any]] = ()) -> list[dict[str, Any]]:
    """Parse every fetched feed (capped per feed) and merge, with retained last-good items
    from feeds that did not answer folded in as partial. Pure CPU work on local data --
    MarketData.news runs it in a thread so it never blocks the engine event loop."""
    items = [it for text, source in raw_batches
             for it in parse_rss(text, source)[:NEWS_PER_FEED_LIMIT]]
    if not items:
        return []
    return merge_news([*items, *retained], now_ms=now_ms)


class MarketData:
    def __init__(self, feeds: Optional[list[str]] = None) -> None:
        self.feeds = feeds or DEFAULT_FEEDS
        self._cal: tuple[float, list[dict[str, Any]]] = (0.0, [])
        self._cal_ok_at = 0.0  # time.time() of the last successful calendar fetch (0 = never)
        self._news: tuple[float, list[dict[str, Any]]] = (0.0, [])
        self._news_ok_at = 0.0      # last fetch where at least one feed answered
        self._news_next_try = 0.0   # after a total failure, wait this long before retrying
        self._news_partial = False  # last fetch had feeds that did not answer: retry sooner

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

    NEWS_CACHE_S = 300          # a complete copy is served for 5 minutes before refetching
    NEWS_RETRY_S = 60           # after a total or partial failure, retry this soon (never per request)
    NEWS_STALE_CACHE_S = 1800   # last good copy older than this: everything in it reads stale

    def _news_view(self, now: float) -> list[dict[str, Any]]:
        """The cached items with staleness judged at serve time: an item is stale when it is
        older than a day, has no readable date, is a retained last-good item from a feed that
        did not answer (partial), or the copy itself is old because the feeds have been
        unreachable since it was fetched."""
        cache_old = not self._news_ok_at or now - self._news_ok_at > self.NEWS_STALE_CACHE_S
        now_ms = int(now * 1000)
        return [dict(it, partial=bool(it.get("partial")),
                     stale=bool(cache_old or it.get("partial") or not it.get("time_ms")
                                or now_ms - int(it["time_ms"]) > NEWS_STALE_AFTER_MS))
                for it in self._news[1]]

    async def news(self, force: bool = False) -> list[dict[str, Any]]:
        now = time.time()
        # a partial copy (some feeds did not answer) is retried after NEWS_RETRY_S, not
        # served as a complete copy for the full cache window
        cache_s = self.NEWS_RETRY_S if self._news_partial else self.NEWS_CACHE_S
        if not force and now - self._news[0] < cache_s:
            return self._news_view(now)
        if not force and now < self._news_next_try:
            return self._news_view(now)

        async def one(client: httpx.AsyncClient, url: str) -> Optional[tuple[str, str]]:
            async def fetch() -> Optional[tuple[str, str]]:
                # stream with a hard body cap: a broken or hostile feed must not make the
                # engine buffer (or decompress) an unbounded body before the XML parse.
                # Over the cap the feed is rejected whole and counts as not answering.
                async with client.stream("GET", url) as r:
                    r.raise_for_status()
                    body = bytearray()
                    async for chunk in r.aiter_bytes(65_536):
                        body += chunk
                        if len(body) > NEWS_FEED_MAX_BYTES:
                            log.warning("news feed %s rejected: body over the %d-byte cap",
                                        url, NEWS_FEED_MAX_BYTES)
                            return None
                    text = bytes(body).decode(r.encoding or "utf-8", errors="replace")
                return (text, urlsplit(url).netloc.removeprefix("www."))

            try:
                # httpx timeouts are per phase/chunk; the whole feed also gets a deadline
                # so a slow-drip body cannot hold the panel (or the AI news tool) open
                return await asyncio.wait_for(fetch(), NEWS_FEED_TIMEOUT_S)
            except Exception as e:  # noqa: BLE001 - one dead feed never blocks the others
                log.warning("news feed %s failed: %s", url, e)
                return None

        # all feeds at once: 13 sequential fetches would make the panel (and the AI news tool,
        # which waits 20 s) wait on the slowest wire
        async with httpx.AsyncClient(timeout=10, headers={"User-Agent": USER_AGENT}, follow_redirects=True) as c:
            fetched_raw = await asyncio.gather(*(one(c, url) for url in self.feeds))
        raw_batches = [b for b in fetched_raw if b is not None]
        fetched = time.time()
        answered = {source for _, source in raw_batches}
        partial = len(raw_batches) < len(self.feeds)
        # Partial failure must not replace the whole copy as fresh: last-good items whose
        # feed(s) did not all answer are retained and marked partial (stale in the view);
        # items from feeds that answered are superseded by the fresh copy, even an empty one.
        retained = [dict(it, partial=True) for it in self._news[1]
                    if not all(src in answered
                               for src in (it.get("sources") or [it.get("source", "")]))] if partial else []
        # Parsing/tagging/merging is CPU work: run it off the event loop (it is a pure
        # function of the fetched text; MarketData state is only mutated here, after the
        # await, so no locking is needed).
        merged = await asyncio.to_thread(_parse_and_merge, raw_batches,
                                         int(fetched * 1000), retained) if raw_batches else []
        if merged:
            if partial:
                log.warning("news partial: %d/%d feeds answered; last-good headlines from "
                            "the rest are marked partial", len(raw_batches), len(self.feeds))
            self._news = (fetched, merged)
            self._news_ok_at = fetched
            self._news_next_try = 0.0
            self._news_partial = partial
        else:  # no usable fresh items: keep the last good copy, marked partial/stale, back off
            if self._news[1]:
                self._news = (self._news[0], [dict(it, partial=True) for it in self._news[1]])
                self._news_partial = True
            self._news_next_try = fetched + self.NEWS_RETRY_S
        return self._news_view(fetched)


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
