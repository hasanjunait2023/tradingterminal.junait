"""News feed: RSS/Atom parsing with real feed date formats, dedupe across wires, currency/symbol
tagging, the importance heuristic, stale handling and fetch failure behaviour. No network: the
fetch tests run MarketData against an httpx mock transport."""
import asyncio
import datetime as dt
import time

import httpx
import pytest

from tt_engine import market

NOW = int(dt.datetime(2026, 12, 23, 12, 0, tzinfo=dt.timezone.utc).timestamp() * 1000)
H = 3_600_000


def item(title, link, time_ms, source="a.example", summary="", **kw):
    base = {"title": title, "link": link, "time_ms": time_ms, "summary": summary, "source": source,
            "sources": [source], "currencies": [], "symbols": []}
    base.update(kw)
    return base


# ----- dates ---------------------------------------------------------------------------------
def test_feed_dates_keep_their_own_offset():
    # ECB publishes +0100: 12:00 there is 11:00 UTC (the old parser read it as 12:00 UTC)
    assert market.parse_feed_time("Mon, 21 Dec 2026 12:00:00 +0100") == \
        int(dt.datetime(2026, 12, 21, 11, 0, tzinfo=dt.timezone.utc).timestamp() * 1000)
    # Bank of England trailing Z, CNBC without seconds, Fed GMT, Cointelegraph +0000
    for raw in ("Tue, 22 Dec 2026 09:10:00 Z", "Wed, 23 Dec 2026 07:18 GMT",
                "Wed, 9 Dec 2026 19:00:00 GMT", "Wed, 23 Dec 2026 05:57:22 +0000"):
        assert market.parse_feed_time(raw) > 0, raw
    assert market.parse_feed_time("Wed, 23 Dec 2026 07:18 GMT") == \
        int(dt.datetime(2026, 12, 23, 7, 18, tzinfo=dt.timezone.utc).timestamp() * 1000)
    # Investing.com omits the zone (read as UTC); ISO with a zone keeps it
    assert market.parse_feed_time("2026-12-23 07:01:01") == \
        int(dt.datetime(2026, 12, 23, 7, 1, 1, tzinfo=dt.timezone.utc).timestamp() * 1000)
    assert market.parse_feed_time("2026-12-23T08:01:01+01:00") == market.parse_feed_time("2026-12-23 07:01:01")
    assert market.parse_feed_time("") == 0 and market.parse_feed_time("not a date") == 0


# ----- parsing -------------------------------------------------------------------------------
def test_rss_items_are_tagged_and_scored():
    xml = """<rss><channel>
      <item><title>ECB rate decision: Lagarde holds rates as EUR/USD slips</title>
        <link>https://example.com/ecb</link><pubDate>Wed, 23 Dec 2026 12:45:00 +0100</pubDate>
        <description>&lt;p&gt;Euro traders watch inflation.&lt;/p&gt;</description>
        <category>Forex</category></item>
      <item><title>Bad</title><link>javascript:alert(1)</link></item>
      <item><title>Plain http is dropped too</title><link>http://example.com/x</link></item>
    </channel></rss>"""
    items = market.parse_rss(xml, "example.com")
    assert len(items) == 1
    it = items[0]
    assert it["summary"] == "Euro traders watch inflation."
    assert it["currencies"] == ["USD", "EUR"] and it["symbols"] == ["EURUSD"]
    assert it["importance"] == "high" and it["sources"] == ["example.com"]
    assert it["time_ms"] == int(dt.datetime(2026, 12, 23, 11, 45, tzinfo=dt.timezone.utc).timestamp() * 1000)


def test_atom_entries_parse():
    xml = """<feed xmlns="http://www.w3.org/2005/Atom">
      <entry><title>Gold &amp; silver rally</title>
        <link rel="self" href="https://example.com/feed"/>
        <link rel="alternate" href="https://example.com/gold"/>
        <published>2026-12-23T10:00:00Z</published>
        <summary>Bullion bids as the dollar index falls.</summary></entry>
    </feed>"""
    items = market.parse_rss(xml, "example.com")
    assert len(items) == 1
    assert items[0]["link"] == "https://example.com/gold"
    assert items[0]["symbols"] == ["XAUUSD", "XAGUSD", "DXY"]
    assert items[0]["currencies"] == ["USD"]
    assert market.parse_rss("<not xml", "x") == []


def test_tagging_pairs_assets_and_central_banks():
    tags = market.tag_headline("GBPJPY jumps as BoJ Ueda speaks; bitcoin and crude oil follow")
    assert tags["currencies"] == ["GBP", "JPY"]
    assert tags["symbols"] == ["USOIL", "BTCUSD", "GBPJPY"]
    # word boundaries: "boil" is not oil, "federal" alone is not the Fed
    assert market.tag_headline("Water comes to a boil")["symbols"] == []
    assert market.tag_headline("Federal court ruling")["currencies"] == []
    assert market.tag_headline("RBA and RBNZ diverge, aussie up")["currencies"] == ["AUD", "NZD"]


def test_importance_heuristic_levels():
    assert market.headline_importance("FOMC rate decision: Fed holds rates")[0] == "high"
    assert market.headline_importance("US CPI inflation beats forecast")[0] == "high"
    assert market.headline_importance("Powell speech due later")[0] == "medium"
    assert market.headline_importance("Gold edges higher in quiet trade")[0] == "low"
    # summary-only hits count half; three wires carrying one story add a point
    label, score = market.headline_importance("Markets steady", "Traders await the rate decision")
    assert (label, score) == ("medium", 2)
    assert market.headline_importance("Powell speech due", source_count=3)[1] == \
        market.headline_importance("Powell speech due")[1] + 1


# ----- merge: dedupe, stale, ordering --------------------------------------------------------
def test_merge_dedupes_by_link_and_by_title():
    a = item("Fed holds rates", "https://a.example/story?utm_source=rss", NOW - H, "a.example", "short")
    b = item("Fed holds rates!", "https://b.example/other", NOW - 2 * H, "b.example", "a longer summary here")
    c = item("Different story", "https://a.example/story/", NOW - 3 * H, "c.example")
    d = item("Gold steady", "https://d.example/g", NOW - 4 * H, "d.example")
    out = market.merge_news([b, d, a, c], now_ms=NOW)
    assert [x["title"] for x in out] == ["Fed holds rates", "Gold steady"]
    merged = out[0]
    assert merged["sources"] == ["a.example", "b.example", "c.example"]  # c matched a's canonical link
    assert merged["time_ms"] == NOW - H and merged["summary"] == "a longer summary here"
    assert merged["importance"] == "high"


def test_merge_stale_old_future_and_undated():
    fresh = item("Fresh", "https://a.example/1", NOW - H)
    day_old = item("Day old", "https://a.example/2", NOW - 25 * H)
    week_old = item("Week old", "https://a.example/3", NOW - 8 * 24 * H)
    future = item("Future dated", "https://a.example/4", NOW + 6 * H)
    undated = item("Undated", "https://a.example/5", 0)
    out = market.merge_news([week_old, undated, day_old, fresh, future], now_ms=NOW)
    assert [x["title"] for x in out] == ["Future dated", "Fresh", "Day old", "Undated"]
    stale = {x["title"]: x["stale"] for x in out}
    assert stale == {"Future dated": False, "Fresh": False, "Day old": True, "Undated": True}
    assert out[0]["time_ms"] == NOW + 6 * H  # the date is kept; only the sort is clamped


def test_merge_fuzzy_dedupe_across_wires_with_number_guard():
    a = item("Fed holds interest rates steady as inflation cools further",
             "https://a.example/1", NOW - H, "a.example")
    b = item("Fed holds interest rates steady as inflation cools",
             "https://b.example/2", NOW - 2 * H, "b.example")
    # same wire, near-identical: kept apart (a wire's own updates are separate items)
    c = item("Fed holds interest rates steady as inflation cools further today",
             "https://a.example/3", NOW - 3 * H, "a.example")
    # different numbers: a forecast series must not collapse
    d = item("EUR/USD price forecast bulls eye 1.16 resistance level",
             "https://a.example/4", NOW - H, "a.example")
    e = item("EUR/USD price forecast bulls eye 1.17 resistance level",
             "https://b.example/5", NOW - H, "b.example")
    out = market.merge_news([a, b, c, d, e], now_ms=NOW)
    assert len(out) == 4
    merged = next(x for x in out if x["sources"] == ["a.example", "b.example"])
    assert merged["title"] == a["title"]  # freshest wording kept


def test_merge_over_limit_drops_oldest_low_importance_first():
    items = [item(f"Quiet stock note number {i}", f"https://a.example/{i}", NOW - i * 60_000)
             for i in range(10)]
    old_high = item("ECB rate decision: Lagarde holds rates", "https://ecb.example/1", NOW - 48 * H,
                    "ecb.example")
    out = market.merge_news(items + [old_high], now_ms=NOW, limit=5)
    assert len(out) == 5
    assert any(x["source"] == "ecb.example" for x in out)       # kept despite being oldest
    assert out[-1]["source"] == "ecb.example"                    # display order stays chronological


def test_merge_fuzzy_chain_through_absorbed_future_copy():
    # All future-dated, so they sort as "now" in input order; b merges into a and extends
    # a's time by 6h, which is what then lets c (12h after a) merge too. The bucketed
    # candidate index must re-index the twin at its absorbed time or c is never compared.
    base = NOW - NOW % (6 * H) + 6 * H  # next 6-hour bucket boundary, still in the future
    a = item("Fed officials signal rate path as dollar euro gold traders weigh inflation",
             "https://a.example/1", base, "a.example")
    b = item("Fed officials signal rate path as dollar euro gold traders weigh",
             "https://b.example/2", base + 6 * H, "b.example")
    c = item("Fed officials signal rate as dollar euro gold traders weigh inflation",
             "https://c.example/3", base + 12 * H, "c.example")
    out = market.merge_news([a, b, c], now_ms=NOW)
    assert len(out) == 1
    assert out[0]["sources"] == ["a.example", "b.example", "c.example"]
    assert out[0]["time_ms"] == base + 12 * H


def test_merge_500_headlines_is_fast():
    # Regression: the all-pairs fuzzy scan rebuilt both word sets per pair and took ~10 s
    # for 400 headlines. 250 stories carried by two wires each (500 items, no numbers in
    # the titles, so the number-set bucket cannot help) must merge well under 2 s even on
    # a slow VM, collapsing to exactly the 250 stories.
    def letters(i):  # unique alphabetic token per story, e.g. topicab
        s, i = "", i + 1
        while i:
            i, r = divmod(i - 1, 26)
            s = chr(97 + r) + s
        return s

    items = []
    for i in range(250):
        title = (f"topic{letters(i)} region{letters(i)} dollar euro gold traders weigh "
                 f"inflation outlook fed officials")
        items.append(item(title, f"https://feed{i % 13}.example/{i}",
                          NOW - i * 60_000, f"feed{i % 13}.example"))
        items.append(item(title.rsplit(" ", 1)[0], f"https://feed{(i + 1) % 13}.example/{i}",
                          NOW - i * 60_000 - 30 * 60_000, f"feed{(i + 1) % 13}.example"))
    start = time.perf_counter()
    out = market.merge_news(items, now_ms=NOW, limit=500)
    elapsed = time.perf_counter() - start
    assert len(out) == 250
    assert all(len(x["sources"]) == 2 for x in out)
    assert elapsed < 2.0, f"merge of 500 headlines took {elapsed:.2f}s"


def test_parse_rss_caps_at_newest_items_per_feed():
    from email.utils import format_datetime
    entries = []
    for i in range(100):  # oldest first in the document: the cap keeps the newest, not the first
        when = format_datetime(dt.datetime.fromtimestamp((NOW - (100 - i) * H) / 1000,
                                                         dt.timezone.utc))
        entries.append(f"<item><title>Story {i}</title><link>https://example.com/{i}</link>"
                       f"<pubDate>{when}</pubDate></item>")
    items = market.parse_rss(f"<rss><channel>{''.join(entries)}</channel></rss>", "example.com")
    assert len(items) == market.NEWS_PER_FEED_LIMIT == 60
    assert [x["title"] for x in items] == [f"Story {i}" for i in range(99, 39, -1)]


def test_keyword_patterns_are_compiled_once():
    assert market._word_pattern("federal reserve") is market._word_pattern("federal reserve")
    assert market._word_hit(" the federal reserve speaks ", "federal reserve")
    assert not market._word_hit(" federalreserve ", "federal reserve")


def test_default_feeds_are_free_https_and_unique():
    assert len(market.DEFAULT_FEEDS) >= 10
    assert len(set(market.DEFAULT_FEEDS)) == len(market.DEFAULT_FEEDS)
    assert all(u.startswith("https://") for u in market.DEFAULT_FEEDS)


# ----- fetching ------------------------------------------------------------------------------
def rss(title, host):
    from email.utils import format_datetime
    when = format_datetime(dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=1))
    return (f"<rss><channel><item><title>{title}</title><link>https://{host}/s</link>"
            f"<pubDate>{when}</pubDate><description>d</description></item></channel></rss>")


def _market_with(handler, feeds):
    md = market.MarketData(feeds=feeds)
    real = httpx.AsyncClient

    def factory(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real(*args, **kwargs)

    return md, factory


def test_news_fetch_merges_and_isolates_a_dead_feed(monkeypatch):
    def handler(request):
        host = request.url.host
        if host == "dead.example":
            return httpx.Response(503, text="down")
        return httpx.Response(200, text=rss(f"Story from {host}", host))

    md, factory = _market_with(handler, ["https://www.one.example/feed", "https://dead.example/feed",
                                         "https://two.example/feed"])
    monkeypatch.setattr(market.httpx, "AsyncClient", factory)
    out = asyncio.run(md.news(force=True))
    assert {x["source"] for x in out} == {"one.example", "two.example"}  # www. stripped, dead feed skipped
    assert all(x["stale"] is False for x in out)
    # second call inside the cache window does not refetch
    calls = []
    monkeypatch.setattr(market.httpx, "AsyncClient",
                        lambda *a, **k: calls.append(1) or factory(*a, **k))
    assert asyncio.run(md.news()) == out and calls == []


def test_news_total_failure_keeps_last_good_copy_stale_and_backs_off(monkeypatch):
    state = {"down": False, "calls": 0}

    def handler(request):
        state["calls"] += 1
        if state["down"]:
            return httpx.Response(503, text="down")
        return httpx.Response(200, text=rss("Gold steady", "one.example"))

    md, factory = _market_with(handler, ["https://one.example/feed"])
    monkeypatch.setattr(market.httpx, "AsyncClient", factory)
    good = asyncio.run(md.news(force=True))
    assert len(good) == 1 and good[0]["stale"] is False

    state["down"] = True
    md._news = (md._news[0] - 10_000, md._news[1])       # cache expired
    md._news_ok_at -= 10_000                              # and the copy is old
    out = asyncio.run(md.news())
    assert len(out) == 1 and out[0]["title"] == "Gold steady" and out[0]["stale"] is True
    calls_after_failure = state["calls"]
    assert asyncio.run(md.news()) == out                  # backoff: no refetch on the next request
    assert state["calls"] == calls_after_failure
    assert asyncio.run(md.news(force=True)) == out        # force still tries (and still serves stale)
    assert state["calls"] > calls_after_failure


def test_news_never_fetched_and_down_is_empty_not_a_crash(monkeypatch):
    md, factory = _market_with(lambda r: httpx.Response(503), ["https://dead.example/feed"])
    monkeypatch.setattr(market.httpx, "AsyncClient", factory)
    assert asyncio.run(md.news(force=True)) == []
