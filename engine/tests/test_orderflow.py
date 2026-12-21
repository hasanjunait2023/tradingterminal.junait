import asyncio
import math

import pytest

from tt_engine.orderflow import Book, FootprintAggregator, Trade, auto_step, bucket
from tt_engine.orderflow.service import OrderFlowService
from tt_engine.orderflow.sources import BinanceSync, BookSyncError, SimSource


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
