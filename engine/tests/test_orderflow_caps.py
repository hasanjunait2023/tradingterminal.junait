"""Engine-side order-flow memory caps: bounded state, unchanged behaviour within a cap,
and every drop counted and labelled in the JSON the UI receives."""
import asyncio
import time

import pytest

from tt_engine.orderflow import (MAX_BAR_ROWS, MAX_BOOK_LEVELS, MAX_HEAT_COLS, MAX_HEAT_ROWS,
                                 MAX_PROFILE_ROWS, Book, FootprintAggregator, HeatmapHistory, Trade)
from tt_engine.orderflow import recorder as recorder_mod
from tt_engine.orderflow.backfill import BackfillJob, Backfiller
from tt_engine.orderflow.recorder import Recorder, SessionReader, session_path
from tt_engine.orderflow.service import Stream


def test_cap_constants_match_desktop_model():
    # desktop/src/orderflow/model.ts caps its copies at the same profile/bar/heat numbers;
    # the engine book is deeper (real snapshot) than the desktop's top-of-book copy.
    assert (MAX_PROFILE_ROWS, MAX_BAR_ROWS, MAX_HEAT_COLS) == (8192, 4096, 3600)
    assert MAX_BOOK_LEVELS == 5000 and MAX_HEAT_ROWS == 400


def test_profile_cap_evicts_lowest_volume_and_labels_drop():
    agg = FootprintAggregator(60_000, 1.0, max_profile_rows=10)
    t0 = 1_700_000_040_000
    for i in range(10):  # rows 100..109 with volume 1..10: exactly at cap, nothing dropped
        agg.add(Trade(t0 + i, 100 + i, i + 1, True))
    assert agg.profile_dropped == 0 and "profile_dropped" not in agg.snapshot()
    agg.add(Trade(t0 + 10, 200, 0.5, True))  # 11th row: batch-trim to 90% (9 rows)
    assert len(agg.profile) == 9 and agg.profile_dropped == 2
    assert 200.0 not in agg.profile and 100.0 not in agg.profile  # the two lowest-volume rows
    assert agg.profile[109.0] == [0, 10] and agg.cvd == sum(range(1, 11)) + 0.5  # scalars exact
    assert agg.snapshot()["profile_dropped"] == 2
    with pytest.raises(ValueError):
        FootprintAggregator(60_000, 1.0, max_profile_rows=0)


def test_bar_row_cap_keeps_scalars_exact_and_labels_drop():
    agg = FootprintAggregator(60_000, 1.0, max_bar_rows=5)
    t0 = 1_700_000_040_000
    for i in range(6):  # prices 100..105, one bar, equal volume
        agg.add(Trade(t0 + i, 100 + i, 1, i % 2 == 0))
    bar = agg.bars[-1]
    assert len(bar.rows) == 4 and bar.rows_dropped == 2  # trimmed to 90% of 5, farthest first
    assert sorted(bar.rows) == [102.0, 103.0, 104.0, 105.0]
    assert bar.volume == 6 and bar.trades == 6 and bar.delta == 0  # scalars never trimmed
    assert bar.to_json()["rows_dropped"] == 2
    agg2 = FootprintAggregator(60_000, 1.0, max_bar_rows=5)
    agg2.add(Trade(t0, 100, 1, True))
    assert "rows_dropped" not in agg2.bars[-1].to_json()  # within cap: output unchanged


def test_book_cap_keeps_nearest_levels_and_labels_drop():
    b = Book(max_levels=3)
    b.reset([(99, 1), (98, 1), (97, 1)], [(100, 1), (101, 1), (102, 1)])
    assert b.dropped_levels == 0 and "dropped_levels" not in b.top()
    b.reset([(99, 1), (98, 1), (97, 1), (96, 1), (95, 1)],
            [(100, 1), (101, 1), (102, 1), (103, 1), (104, 1)])
    assert sorted(b.bids) == [97, 98, 99] and sorted(b.asks) == [100, 101, 102]
    assert b.dropped_levels == 4 and b.top()["dropped_levels"] == 4
    b.apply([(90, 5), (99.5, 1)], [(110, 5)])  # diff adds: batch-trim to 90% (2 of 3), touch kept
    assert sorted(b.bids) == [99, 99.5] and sorted(b.asks) == [100, 101]
    assert b.best() == (99.5, 100) and b.dropped_levels == 9  # +3 bids, +2 asks this diff
    with pytest.raises(ValueError):
        Book(max_levels=0)


def test_heatmap_rows_and_cols_clamped():
    heat = HeatmapHistory(rows=10_000, max_cols=999_999)
    assert heat.rows == MAX_HEAT_ROWS and heat.cols.maxlen == MAX_HEAT_COLS
    b = Book()
    b.reset([(99, 1)], [(101, 1)])
    _base, sizes, _depth = b.grouped_depth(1.0, 10_000)  # allocation bounded by the clamp
    assert len(sizes) == 2 * MAX_HEAT_ROWS + 1
    assert HeatmapHistory(rows=0, max_cols=0).rows == 1


class _StubSource:
    name = "sim"
    symbol = "SIMBTC"


def test_service_push_queues_capped_and_counted():
    st = Stream(key="k", source=_StubSource(), bar_ms=1000, step=1.0)
    st.feed([Trade(i * 1000, 100, 1, True) for i in range(700)])  # 699 closed-bar pushes
    assert len(st.out_closed) == 600 and st.dropped == {"closed": 99}
    assert st.state()["dropped"] == {"closed": 99}  # labelled for the UI, snapshot resyncs
    q = list(range(10))
    st._cap_queue("pending", q, 3)  # oldest go first
    assert q == [7, 8, 9] and st.dropped["pending"] == 7


def test_recorder_buffer_overflow_stops_recording_capped(tmp_path, monkeypatch):
    monkeypatch.setattr(recorder_mod, "MAX_TRADES_BUF", 10)

    class Flood:
        async def run(self, on_trades, on_book, on_status, on_liq=None):
            on_status("live", "")
            on_trades([Trade(1_700_000_000_000 + i, 100, 1, True) for i in range(25)])
            on_trades([Trade(1_700_000_000_100, 100, 1, True)])  # after overflow: dropped
            await asyncio.sleep(3600)

    async def main():
        events = []
        rec = Recorder(tmp_path, lambda kind, sym: Flood(), events.append,
                       disk_free=lambda _p: 100 * 1024**3)
        info = await rec.start("sim", "SIMBTC")
        for _ in range(100):
            await asyncio.sleep(0.05)
            if info["id"] not in rec.active:
                break
        return info["id"], events

    sid, events = asyncio.run(main())
    stopped = [e for e in events if e.get("stopped")]
    assert stopped and stopped[-1]["recording"]["status"] == "capped"
    assert "overflow" in stopped[-1]["recording"]["detail"]
    meta = SessionReader(session_path(tmp_path, sid)).meta()
    assert meta["status"] == "capped" and meta["trades"] == 10  # kept up to the cap, no more


def test_backfiller_keeps_only_newest_20_jobs(tmp_path, monkeypatch):
    async def noop(self, job, max_requests):
        job.status = "done"

    monkeypatch.setattr(Backfiller, "_run", noop)
    bf = Backfiller(tmp_path)
    now = time.time()
    for i in range(25):  # finished history, oldest first
        job = BackfillJob(f"old{i:02d}", "binance-spot", "BTCUSDT", 0, 1, f"S{i}",
                          status="done", started=now - 1000 + i)
        bf.jobs[job.id] = job

    async def main():
        info = bf.start("binance-spot", "BTCUSDT",
                        int(time.time() * 1000) - 3_600_000, int(time.time() * 1000))
        await bf.jobs[info["id"]].task
        return info["id"]

    new_id = asyncio.run(main())
    assert len(bf.jobs) == 20 and new_id in bf.jobs
    assert "old00" not in bf.jobs and "old24" in bf.jobs  # oldest pruned, newest kept
    assert len(bf.list()) == 20
