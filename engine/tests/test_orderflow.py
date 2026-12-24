import asyncio
import math

import pytest

from tt_engine.orderflow import Book, FootprintAggregator, Trade, auto_step, bucket
from tt_engine.orderflow.service import OrderFlowService
from tt_engine.orderflow.sources import BinanceSource, BinanceSync, BookSyncError, SimSource, parse_agg_trade


def test_auto_step_and_bucket():
    assert auto_step(60_000) == 50
    assert auto_step(2650) == 2
    assert auto_step(1.0845) == 0.001
    assert bucket(100.37, 0.25) == 100.25
    assert bucket(0.7, 0.1) == 0.7  # 0.7/0.1 is 6.999..., the float tail must not drop a row


def test_footprint_bars_delta_and_cvd():
    agg = FootprintAggregator(60_000, 1.0)
    t0 = 1_700_000_040_000 - 1_700_000_040_000 % 60_000
    agg.add(Trade(t0 + 1, 100.2, 2, True))
    agg.add(Trade(t0 + 2, 100.7, 1, False))
    agg.add(Trade(t0 + 3, 101.1, 3, True))
    closed = agg.add(Trade(t0 + 60_000, 101.0, 1, False))
    assert closed is not None and closed.t == t0
    assert closed.volume == 6 and closed.delta == 4
    assert closed.rows[100.0] == [1, 2] and closed.rows[101.0] == [0, 3]
    assert closed.poc() == 100.0  # 3 vs 3: first max wins deterministically
    assert (closed.o, closed.h, closed.l, closed.c) == (100.2, 101.1, 100.2, 101.1)
    assert agg.cvd == 3 and agg.cvd_points[-1] == (t0, 4)
    j = closed.to_json()
    assert j["rows"][:3] == [100.0, 1, 2]
    snap = agg.snapshot()
    assert len(snap["bars"]) == 2 and snap["profile"][:3] == [100.0, 1, 2]


def test_late_trade_stays_in_current_bar():
    agg = FootprintAggregator(1000, 1.0)
    agg.add(Trade(5000, 10, 1, True))
    agg.add(Trade(4000, 10, 1, False))  # out of order print
    assert len(agg.bars) == 1 and agg.bars[-1].volume == 2


def test_book_diff_and_uncross():
    b = Book()
    b.reset([(99, 1), (98, 2)], [(100, 1), (101, 2)])
    b.apply([(99, 0), (97, 5)], [(100, 3)])
    assert b.best() == (98, 100) and b.asks[100] == 3
    b.apply([(100.5, 1)], [])  # bid through the ask: stale ask removed
    bb, ba = b.best()
    assert bb < ba
    base, sizes = b.grouped(1.0, 5)
    assert len(sizes) == 11 and math.isclose(sum(sizes), sum(b.bids.values()) + sum(b.asks.values()))


def test_binance_spot_sequencing():
    s = BinanceSync(futures=False)
    s.snapshot(100)
    assert s.accept({"U": 90, "u": 99}) is False      # older than snapshot
    assert s.accept({"U": 95, "u": 100}) is False     # u == lastUpdateId is already in a spot snapshot
    assert s.accept({"U": 95, "u": 105}) is True      # covers 101
    assert s.accept({"U": 106, "u": 110}) is True
    with pytest.raises(BookSyncError):
        s.accept({"U": 112, "u": 115})                # gap


def test_binance_futures_sequencing():
    s = BinanceSync(futures=True)
    s.snapshot(100)
    with pytest.raises(BookSyncError):
        BinanceSync(True).accept({"U": 1, "u": 2})     # no snapshot
    assert s.accept({"U": 98, "u": 103, "pu": 97}) is True
    assert s.accept({"U": 104, "u": 108, "pu": 103}) is True
    with pytest.raises(BookSyncError):
        s.accept({"U": 110, "u": 112, "pu": 109})
    f = BinanceSync(True)
    f.snapshot(100)
    with pytest.raises(BookSyncError):
        f.accept({"U": 101, "u": 105, "pu": 100})     # first event must cover the snapshot id


def test_service_with_simulator():
    async def main():
        events = []
        svc = OrderFlowService(events.append, lambda kind, sym: SimSource(sym, seed=1, speed=5))
        st = await svc.open("sim", "SIMBTC", bar_ms=5000, backfill_min=2)
        assert st["footprint"] and len(st["footprint"]["bars"]) > 10
        assert st["book"]["bids"] and st["status"] == "live"
        svc.watch(st["key"], True)
        await asyncio.sleep(1.2)
        await svc.close_all()
        kinds = {k for e in events for k in e}
        assert {"trades", "book", "bar"} <= kinds
        assert any("col" in e for e in events)
        return st
    st = asyncio.run(main())
    assert st["footprint"]["step"] == 50  # auto step for a ~60k price


def test_rithmic_parsing():
    from tt_engine.orderflow.rithmic import parse_book, parse_symbol, parse_trade
    assert parse_symbol("gc") == ("GC", "COMEX", True)
    assert parse_symbol("GCG7.COMEX") == ("GCG7", "COMEX", False)
    assert parse_symbol("MNQH27") == ("MNQH27", "CME", False)
    assert parse_symbol("es") == ("ES", "CME", True)
    t = parse_trade({"trade_price": 2650.5, "trade_size": 3, "aggressor": 1, "ssboe": 1_700_000_000, "usecs": 250_000})
    assert t.price == 2650.5 and t.qty == 3 and t.buy and t.time_ms == 1_700_000_000_250
    assert parse_trade({"tradePrice": 10, "tradeSize": 1, "aggressor": "SELL"}).buy is False
    assert parse_trade({"trade_price": 10, "trade_size": 1}, last_price=11).buy is False  # tick rule
    assert parse_trade({"bid_price": 10}) is None
    bids, asks, clear = parse_book({"update_type": "SNAPSHOT_IMAGE", "bid_price": [10, 9.9], "bid_size": [5, 0], "ask_price": [10.1], "ask_size": [7]})
    assert bids == [(10.0, 5.0), (9.9, 0.0)] and asks == [(10.1, 7.0)] and clear is False
    assert parse_book({"update_type": 1})[2] is True
    assert parse_book({"updateType": "MIDDLE", "askPrice": 10.2, "askSize": 1}) == ([], [(10.2, 1.0)], False)


def test_rithmic_without_setup_reports_error():
    from tt_engine.config import RithmicConfig
    from tt_engine.orderflow.rithmic import RithmicSource

    async def main():
        statuses = []
        src = RithmicSource("GC", RithmicConfig(), lambda ref: None)
        task = asyncio.create_task(src.run(lambda t: None, lambda b, a, s: None, lambda st, d: statuses.append((st, d))))
        await asyncio.sleep(0.05)
        task.cancel()
        return statuses
    st = asyncio.run(main())
    assert st and st[0][0] == "error"


def test_feed_agnostic_binance_vs_rithmic_identical():
    """Boss 2026-12-24: Rithmic feed connect করলে ATAS-style indicators একই কাজ করবে।
    Same prints through Binance parse and Rithmic parse must give byte-identical
    footprint/CVD/profile/analytics/book — one calculation path for every feed."""
    from tt_engine.orderflow import analytics
    from tt_engine.orderflow.rithmic import parse_book, parse_trade
    t0 = 1_700_000_040_000
    prints = [  # (offset_ms, price, qty, aggressor_buy)
        (1_000, 2650.1, 3, True), (2_000, 2650.2, 5, True), (3_000, 2650.1, 2, False),
        (4_000, 2650.3, 7, True), (5_000, 2650.2, 4, False), (61_000, 2650.4, 6, True),
        (62_000, 2650.3, 1, False), (63_000, 2650.5, 8, True),
    ]
    binance = [parse_agg_trade({"T": t0 + o, "p": str(p), "q": str(q), "m": not buy})
               for o, p, q, buy in prints]
    rithmic = [parse_trade({"trade_price": p, "trade_size": q, "aggressor": 1 if buy else 2,
                            "ssboe": (t0 + o) // 1000, "usecs": ((t0 + o) % 1000) * 1000})
               for o, p, q, buy in prints]
    assert binance == rithmic  # normalized Trade identical
    snaps, anas = [], []
    for trades in (binance, rithmic):
        agg = FootprintAggregator(60_000, 0.1)
        agg.extend(trades)
        book = Book()
        book.reset([(2650.4, 12), (2650.3, 9)], [(2650.5, 11), (2650.6, 20)])
        snaps.append((agg.snapshot(), book.top(80)))
        anas.append(analytics.compute(list(agg.bars), 0.1, book))
    assert snaps[0] == snaps[1] and anas[0] == anas[1]
    bids, asks, clear = parse_book({"update_type": "SNAPSHOT_IMAGE", "bid_price": [2650.4, 2650.3],
                                    "bid_size": [12, 9], "ask_price": [2650.5, 2650.6], "ask_size": [11, 20]})
    book2 = Book()
    book2.reset(bids, asks)
    assert not clear and book2.top(80) == snaps[0][1]


def test_rithmic_tick_size_rows_like_atas():
    from tt_engine.config import RithmicConfig
    from tt_engine.orderflow.rithmic import RithmicSource
    from tt_engine.orderflow.service import Stream
    src = RithmicSource("GC", RithmicConfig(), lambda ref: None)
    assert src.tick_size == 0.1
    assert RithmicSource("MGCG7.COMEX", RithmicConfig(), lambda ref: None).tick_size == 0.1
    assert RithmicSource("ES", RithmicConfig(), lambda ref: None).tick_size == 0.25
    st = Stream(key="rithmic:GC:60000:auto", source=src, bar_ms=60_000, step=None)
    assert st.ensure_agg(2650.0).step == 0.1  # not auto_step(2650) == 2
    st2 = Stream(key="rithmic:GC:60000:0.5", source=src, bar_ms=60_000, step=0.5)
    assert st2.ensure_agg(2650.0).step == 0.5  # Boss explicit step wins


def test_bench_refuses_non_demo(tmp_path):
    from types import SimpleNamespace
    from tt_engine import bench
    with pytest.raises(bench.Refused):
        bench.check_demo(SimpleNamespace(kind="live", platform="mt5", id="x"), SimpleNamespace(trade_mode=0))
    with pytest.raises(bench.Refused):
        bench.check_demo(SimpleNamespace(kind="prop", platform="mt5", id="x"), SimpleNamespace(trade_mode=0))
    with pytest.raises(bench.Refused):  # settings say demo but the terminal reports a real account
        bench.check_demo(SimpleNamespace(kind="demo", platform="mt5", id="x", login=1, terminal_path="t", server=""), SimpleNamespace(trade_mode=2, login=1, server=""))
    demo = SimpleNamespace(kind="demo", platform="mt5", id="x", login=123, terminal_path="C:/MT5/x/terminal64.exe", server="Exness-MT5Trial")
    bench.check_demo(demo, SimpleNamespace(trade_mode=0, login=123, server="Exness-MT5Trial"))
    with pytest.raises(bench.Refused):  # terminal logged in to another account (e.g. a prop challenge on a demo server)
        bench.check_demo(demo, SimpleNamespace(trade_mode=0, login=999, server="FTMO-Demo"))
    with pytest.raises(bench.Refused):  # no login configured: would attach to whatever terminal is open
        bench.check_demo(SimpleNamespace(kind="demo", platform="mt5", id="x", login=0, terminal_path="", server=""), SimpleNamespace(trade_mode=0, login=5))
    assert bench.main(["--account", "x"]) == 2  # no --confirm-demo


def test_bench_on_simulator(tmp_path):
    from tt_engine import bench
    from tt_engine.config import default_settings, save_settings
    s = default_settings()
    sim = next(a for a in s.accounts if a.platform == "sim")
    sim.kind = "demo"
    p = tmp_path / "settings.json"
    save_settings(s, p)
    out = bench.run(sim.id, "XAUUSD", 3, p)
    assert out["orders"] == 3 and out["send_ms"]["p50"] >= 0


def test_seconds_and_tick_bars():
    from tt_engine.brokers.base import bars_from_ticks, sub_minute
    assert sub_minute("5S") == ("S", 5) and sub_minute("100t") == ("T", 100)
    assert sub_minute("5") is None and sub_minute("0S") is None and sub_minute("D") is None
    ticks = [(1000, 10.0), (1500, 11.0), (4999, 9.0), (5000, 9.5), (9999, 12.0), (10_000, 8.0)]
    s5 = bars_from_ticks(ticks, "S", 5)
    assert [(b.time, b.open, b.high, b.low, b.close, b.volume) for b in s5] == [
        (0, 10.0, 11.0, 9.0, 9.0, 3), (5000, 9.5, 12.0, 9.5, 12.0, 2), (10_000, 8.0, 8.0, 8.0, 8.0, 1)]
    t2 = bars_from_ticks([(1000, 1.0), (1000, 2.0), (1000, 3.0), (1000, 4.0), (2000, 5.0)], "T", 2)
    assert [b.time for b in t2] == [1000, 1001, 2000]          # strictly increasing times
    assert [b.volume for b in t2] == [2, 2, 1] and t2[0].close == 2.0


def test_engine_seconds_bars_on_simulator(tmp_path):
    from tt_engine.config import default_settings
    from tt_engine.db import Store
    from tt_engine.engine import Engine

    async def main():
        s = default_settings()
        eng = Engine(s, Store(tmp_path / "t.db"))
        await eng.start(poll=False)
        acc = s.accounts[0].id
        sec = await eng.bars(acc, "XAUUSD", "15S", None, None, 200)
        tick = await eng.bars(acc, "XAUUSD", "10T", None, None, 50)
        await eng.stop()
        return sec, tick
    sec, tick = asyncio.run(main())
    assert len(sec) == 200 and all(b["time"] % 15_000 == 0 for b in sec)
    assert all(sec[i]["time"] < sec[i + 1]["time"] for i in range(len(sec) - 1))
    assert len(tick) == 50 and all(b["volume"] == 10 for b in tick[:-1])


def test_liquidation_and_derivs_parsing():
    from tt_engine.crypto import summarize
    from tt_engine.orderflow.sources import parse_force_order
    liq = parse_force_order({"e": "forceOrder", "E": 1568014460893, "o": {"s": "BTCUSDT", "S": "SELL", "q": "0.014", "p": "9910", "ap": "9910", "z": "0.014", "T": 1568014460893}})
    assert liq == [1568014460893, 9910.0, 0.014, "SELL"]
    assert parse_force_order({"o": {"p": "x"}}) is None
    row = summarize("BTCUSDT",
                    {"markPrice": "100.5", "indexPrice": "100.0", "lastFundingRate": "0.0001", "nextFundingTime": 1700000000000},
                    {"openInterest": "1000"}, {"quoteVolume": "5e9", "priceChangePercent": "-1.5"},
                    [{"timestamp": 1, "sumOpenInterestValue": "100000"}, {"timestamp": 2, "sumOpenInterestValue": "110000"}],
                    [{"longShortRatio": "1.8"}], [{"buySellRatio": "0.9"}])
    assert abs(row["premium_pct"] - 0.5) < 1e-9 and abs(row["funding_pct"] - 0.01) < 1e-12
    assert abs(row["funding_apr_pct"] - 10.95) < 1e-9
    assert row["open_interest_usd"] == 100500 and abs(row["oi_change_pct"] - 10) < 1e-9
    assert row["long_short_ratio"] == 1.8 and row["taker_buy_sell_ratio"] == 0.9 and row["volume_24h_usd"] == 5e9


def test_binance_futures_stream_routing():
    # Binance split USD-M futures websockets into routed paths: depth/bookTicker only push on
    # /public, aggTrade/forceOrder only on /market. The legacy root /stream accepts the
    # subscription but silently delivers depth only (book live, zero trades).
    urls = BinanceSource("BTCUSDT", futures=True).stream_urls()
    by_url = dict(urls)
    market = [u for u in by_url if "/market/stream?streams=" in u]
    public = [u for u in by_url if "/public/stream?streams=" in u]
    assert len(urls) == 2 and len(market) == 1 and len(public) == 1
    assert "btcusdt@aggTrade" in market[0] and "btcusdt@forceOrder" in market[0]
    assert "depth" not in market[0]
    assert "btcusdt@depth@100ms" in public[0] and "aggTrade" not in public[0]
    assert by_url[public[0]] is True and by_url[market[0]] is False  # book sync rides the depth connection
    assert not any(u.startswith("wss://fstream.binance.com/stream") for u in by_url)
    # Spot keeps its single combined connection.
    spot = BinanceSource("BTCUSDT", futures=False).stream_urls()
    assert spot == [("wss://stream.binance.com:9443/stream?streams=btcusdt@aggTrade/btcusdt@depth@100ms", True)]


def test_parse_futures_agg_trade_payload():
    # Recorded USD-M futures aggTrade shape (m=True: buyer was maker, so the taker sold).
    t = parse_agg_trade({"e": "aggTrade", "E": 1797869432548, "s": "BTCUSDT", "a": 123,
                         "p": "45181.50", "q": "0.001", "f": 1, "l": 2, "T": 1797869432548, "m": True})
    assert (t.time_ms, t.price, t.qty, t.buy) == (1797869432548, 45181.50, 0.001, False)


def test_heat_column_carries_depth_totals():
    from tt_engine.orderflow.core import HeatmapHistory
    b = Book()
    b.reset([(99, 5), (98, 3), (50, 100)], [(101, 2), (102, 1), (200, 100)])
    base, sizes, depth = b.grouped_depth(1.0, 5)  # band 95..105 around mid 100
    assert depth == [100.0, 8, 3]  # far levels outside the band are not counted
    assert sum(sizes) == 11
    heat = HeatmapHistory(every_ms=500, rows=5)
    col = heat.sample(10_000, b, 1.0)
    assert col is not None and len(col) == 5 and col[4] == [100.0, 8, 3]
    snap = heat.snapshot()
    assert snap[0][4] == [100.0, 8, 3]  # wire: [t, base, step, sizes, [mid, bid, ask]]
    assert heat.sample(10_100, b, 1.0) is None  # still throttled
