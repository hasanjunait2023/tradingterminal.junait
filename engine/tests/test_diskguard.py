"""F4 disk guard: warn < 5 GiB free, block recording/backfill < 2 GiB, never block orders."""
import asyncio
import shutil
from pathlib import Path

import pytest

from tt_engine import datastore as ds
from tt_engine import diskguard as dg
from tt_engine import doctor
from tt_engine.orderflow import recorder as rec_mod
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


def test_new_recording_allowance_limits_new_only():
    # allowance = min(headroom under configured cap, 25% of free); existing bytes only
    # consume headroom, they are never a reason to delete anything.
    assert dg.new_recording_allowance(10 * GIB, 0, 100 * GIB) == 10 * GIB
    assert dg.new_recording_allowance(10 * GIB, 0, 9 * GIB) == 9 * GIB // 4
    assert dg.new_recording_allowance(10 * GIB, 3 * GIB, 9 * GIB) == 9 * GIB // 4
    assert dg.new_recording_allowance(10 * GIB, 9 * GIB, 100 * GIB) == 1 * GIB
    assert dg.new_recording_allowance(10 * GIB, 12 * GIB, 100 * GIB) == 0  # over cap: refuse new, delete nothing
    assert dg.new_recording_allowance(10 * GIB, 0, 0) == 0
    assert dg.new_recording_allowance(10 * GIB, 4 * GIB, -1) == 6 * GIB  # unknown free: configured headroom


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
    assert rec.new_recording_allowance() == GIB // 4


def test_recorder_allowance_shrinks_with_free_not_cap(tmp_path):
    rec = Recorder(tmp_path / "rec", lambda k, s: object(), disk_free=lambda p: 8 * GIB)
    assert rec.total_cap == 10 * GIB  # configured cap never shrinks with free space
    assert rec.new_recording_allowance() == 2 * GIB
    assert rec.settings()["new_recording_allowance"] == 2 * GIB


class _FakeSource:
    async def run(self, *args):
        await asyncio.sleep(3600)


def test_healthy_disk_never_prunes_existing_due_to_cap_shrink(tmp_path, monkeypatch):
    """Regression (reviewer FAIL): 9 GiB free + 3 GiB of existing recordings under a 10 GiB
    configured cap must not delete existing sessions; prune sees the configured cap only,
    and free space merely bounds the new session's size."""
    prune_calls, deleted = [], []
    monkeypatch.setattr(rec_mod, "prune",
                        lambda root, retention, cap, protect=(): prune_calls.append(cap) or [])
    monkeypatch.setattr(rec_mod, "delete_session", lambda root, sid: deleted.append(sid))
    monkeypatch.setattr(rec_mod, "list_sessions",
                        lambda root: [{"id": "old1", "bytes": 3 * GIB, "end_ms": 1}])
    rec = Recorder(tmp_path / "rec", lambda k, s: _FakeSource(), disk_free=lambda p: 9 * GIB)

    async def go():
        info = await rec.start("binance-futures", "BTCUSDT")
        await rec.stop(info["id"])

    asyncio.run(go())
    assert prune_calls == [10 * GIB]  # configured cap, not 9 GiB // 4
    assert deleted == []


def test_no_allowance_refuses_new_recording_without_deleting(tmp_path, monkeypatch):
    deleted = []
    monkeypatch.setattr(rec_mod, "prune", lambda *a, **k: [])
    monkeypatch.setattr(rec_mod, "delete_session", lambda root, sid: deleted.append(sid))
    monkeypatch.setattr(rec_mod, "list_sessions",
                        lambda root: [{"id": "old1", "bytes": 12 * GIB, "end_ms": 1}])
    rec = Recorder(tmp_path / "rec", lambda k, s: _FakeSource(), disk_free=lambda p: 100 * GIB)
    with pytest.raises(ValueError, match="existing recordings were left untouched"):
        asyncio.run(rec.start("binance-futures", "BTCUSDT"))
    assert deleted == []


def test_m1_retention_forever_by_default():
    # A finite retention deletes history: only ever Junait's explicit setting, never a default
    # (also keeps the 3-year backtest window intact).
    assert ds.DataSettings().m1_days == 0
    assert ds.DataSettings(m1_days=730).m1_days == 730  # explicit choice still allowed


def test_datastore_prune_default_retention_deletes_no_m1(tmp_path):
    store = ds.MarketStore(":memory:")
    now = 1_800_000_000_000
    old = now - 800 * ds.DAY
    bar = {"time": old, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 0}
    store.put_m1("s", "X", [bar, {**bar, "time": now - ds.DAY}])
    out = store.prune(now=now)
    assert out["m1"] == 0
    assert len(store.m1("s", "X", 0, now)) == 2
    # ...while an explicit finite retention still prunes.
    store.save_settings(ds.DataSettings(m1_days=730))
    out = store.prune(now=now)
    assert out["m1"] == 1
    assert len(store.m1("s", "X", 0, now)) == 1


def test_quote_recorder_pauses_when_critical():
    store = ds.MarketStore(":memory:")
    qr = ds.QuoteRecorder(engine=None, store=store, disk_free=lambda p: 1 * GIB)
    qr.buf[("s", "X")] = [(1000, 1.0, 1.1)]
    assert qr.flush() == 0
    assert qr.buf == {}
