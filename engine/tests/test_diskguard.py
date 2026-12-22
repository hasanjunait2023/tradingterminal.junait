"""F4 disk guard: warn < 5 GiB free, block recording/backfill < 2 GiB, never block orders."""
import asyncio
import shutil
from pathlib import Path

import pytest

from tt_engine import datastore as ds
from tt_engine import diskguard as dg
from tt_engine import doctor
from tt_engine.orderflow.recorder import Recorder

GIB = 1024 ** 3


def usage(free_gib):
    return lambda p: shutil._ntuple_diskusage(118 * GIB, 118 * GIB - int(free_gib * GIB), int(free_gib * GIB))


def test_levels():
    assert dg.disk_status("/tmp", usage(9))["level"] == "ok"
    assert dg.disk_status("/tmp", usage(4.9))["level"] == "warn"
    assert dg.disk_status("/tmp", usage(2))["level"] == "warn"
    assert dg.disk_status("/tmp", usage(1.9))["level"] == "critical"
    assert dg.recording_allowed(2 * GIB)
    assert not dg.recording_allowed(2 * GIB - 1)


def test_effective_cap_tied_to_free():
    assert dg.effective_total_cap(10 * GIB, 100 * GIB) == 10 * GIB
    assert dg.effective_total_cap(10 * GIB, 9 * GIB) == 9 * GIB // 4
    assert dg.effective_total_cap(10 * GIB, 0) == 0


def test_doctor_thresholds(tmp_path):
    assert doctor.disk_space_check(tmp_path, usage(9)).status == "OK"
    assert doctor.disk_space_check(tmp_path, usage(4)).status == "WARN"
    c = doctor.disk_space_check(tmp_path, usage(1))
    assert c.status == "FAIL" and "orders are never blocked" in c.detail


def test_recorder_refuses_when_critical(tmp_path):
    rec = Recorder(tmp_path / "rec", lambda k, s: object(), disk_free=lambda p: 1 * GIB)
    with pytest.raises(ValueError, match="disk guard"):
        asyncio.run(rec.start("binance-futures", "BTCUSDT"))
    assert rec.settings()["disk_level"] == "critical"
    assert rec.effective_total_cap() == GIB // 4


def test_recorder_cap_shrinks_with_free(tmp_path):
    rec = Recorder(tmp_path / "rec", lambda k, s: object(), disk_free=lambda p: 8 * GIB)
    assert rec.total_cap == 10 * GIB
    assert rec.effective_total_cap() == 2 * GIB
    assert rec.settings()["effective_total_cap"] == 2 * GIB


def test_m1_retention_finite_by_default():
    assert ds.DataSettings().m1_days == 730
    assert ds.DataSettings(m1_days=0).m1_days == 0  # explicit forever still allowed


def test_datastore_prune_uses_default_m1_retention(tmp_path):
    store = ds.MarketStore(":memory:")
    now = 1_800_000_000_000
    old = now - 800 * ds.DAY
    bar = {"time": old, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 0}
    store.put_m1("s", "X", [bar, {**bar, "time": now - ds.DAY}])
    out = store.prune(now=now)
    assert out["m1"] == 1
    assert len(store.m1("s", "X", 0, now)) == 1


def test_quote_recorder_pauses_when_critical():
    store = ds.MarketStore(":memory:")
    qr = ds.QuoteRecorder(engine=None, store=store, disk_free=lambda p: 1 * GIB)
    qr.buf[("s", "X")] = [(1000, 1.0, 1.1)]
    assert qr.flush() == 0
    assert qr.buf == {}
