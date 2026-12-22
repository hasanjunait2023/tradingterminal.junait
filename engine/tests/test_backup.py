"""Backups: online copy, verify, keep 14, restore with a pre-restore copy, pre-migration snapshot,
nightly schedule, data-folder lock, CLI and routes."""
import datetime as dt
import json
import sqlite3
import threading

import pytest
from fastapi.testclient import TestClient

from tt_engine import backup
from tt_engine.config import Settings, default_settings, save_settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.server import create_app

T = dt.datetime(2026, 12, 21, 3, 5)


@pytest.fixture()
def folder(tmp_path):
    store = Store(tmp_path / "terminal.db")
    store.kv_set("marker", "v1")
    sfile = tmp_path / "settings.json"
    save_settings(default_settings(), sfile)
    yield tmp_path, store, sfile
    store.close()


def rows(db_file, sql="SELECT value FROM kv WHERE key='marker'"):
    con = sqlite3.connect(str(db_file))
    try:
        return con.execute(sql).fetchall()
    finally:
        con.close()


def test_backup_makes_verified_folder_with_manifest(folder):
    base, store, sfile = folder
    root = backup.backups_root(base)
    r = backup.make_backup(store.path, sfile, root, "manual", now=T)
    assert r["name"] == "2026-12-21_0305" and r["ok"] and r["integrity"] == "ok"
    d = root / r["name"]
    assert (d / "terminal.db").exists() and (d / "settings.json").exists()
    m = json.loads((d / "manifest.json").read_text())
    assert m["reason"] == "manual" and m["db_sha256"] == r["db_sha256"] and m["settings"]["included"]
    assert rows(d / "terminal.db") == [('"v1"',)]
    # same minute again: a second folder, not an overwrite
    assert backup.make_backup(store.path, sfile, root, "manual", now=T)["name"] == "2026-12-21_0305_2"
    assert [b["name"] for b in backup.list_backups(root)][0] in ("2026-12-21_0305", "2026-12-21_0305_2")
    assert not list(root.glob(".*partial"))


def test_backup_runs_while_the_engine_writes(folder):
    base, store, sfile = folder
    stop = threading.Event()

    def writer():
        i = 0
        while not stop.is_set():
            store.kv_set(f"k{i % 50}", {"i": i, "pad": "x" * 200})
            i += 1

    t = threading.Thread(target=writer)
    t.start()
    try:
        results = [backup.make_backup(store.path, sfile, backup.backups_root(base), "manual",
                                      now=T + dt.timedelta(minutes=i)) for i in range(5)]
    finally:
        stop.set()
        t.join()
    assert all(r["ok"] for r in results)


def test_settings_copy_drops_secret_looking_values(folder):
    base, store, sfile = folder
    data = json.loads(sfile.read_text())
    data["telegram_token"] = "123:ABC"  # must never land in a backup
    data["ai"]["providers"][0]["api_key"] = "sk-live"
    sfile.write_text(json.dumps(data))
    r = backup.make_backup(store.path, sfile, backup.backups_root(base), "manual", now=T)
    copied = (backup.backups_root(base) / r["name"] / "settings.json").read_text()
    assert "123:ABC" not in copied and "sk-live" not in copied
    assert "key_ref" in copied  # references stay: they are names, not secrets
    assert set(r["settings"]["dropped_fields"]) == {"telegram_token", "ai.providers[0].api_key"}


def test_keep_newest_14_and_never_the_last_good_one(folder):
    base, store, sfile = folder
    root = backup.backups_root(base)
    for i in range(16):
        backup.make_backup(store.path, sfile, root, "nightly", now=T + dt.timedelta(days=i))
    names = [b["name"] for b in backup.list_backups(root)]
    assert len(names) == 14 and names[0].startswith("2027-01-05") and names[-1].startswith("2026-12-23")
    # newest 14 broken: the newest good one survives the prune
    for b in backup.list_backups(root):
        m = json.loads((root / b["name"] / "manifest.json").read_text())
        m["ok"] = b["name"] == names[-1]
        (root / b["name"] / "manifest.json").write_text(json.dumps(m))
    for i in range(14):
        (root / f"2027-02-{i + 1:02d}_0300").mkdir()  # interrupted, no manifest
        (root / f"2027-02-{i + 1:02d}_0300" / "manifest.json").write_text(
            json.dumps({"created_ms": int((T + dt.timedelta(days=60 + i)).timestamp() * 1000), "ok": False}))
    removed = backup.prune(root, 14)
    left = {b["name"] for b in backup.list_backups(root)}
    assert names[-1] in left and len(left) == 15 and removed


def test_restore_into_a_live_store(folder):
    base, store, sfile = folder
    root = backup.backups_root(base)
    good = backup.make_backup(store.path, sfile, root, "manual", now=T)
    store.kv_set("marker", "v2")
    store.executescript("CREATE TABLE IF NOT EXISTS later_table (x INTEGER);")  # schema added after the backup
    out = backup.restore(store, sfile, root, good["name"], now=T + dt.timedelta(minutes=1))
    assert out["ok"] and out["restart_required"] and out["pre_restore"] == "2026-12-21_0306"
    assert store.kv_get("marker") == "v1"  # the same Store object reads the restored file
    store.execute("INSERT INTO later_table(x) VALUES (1)")  # re-created on reopen
    store.kv_set("after", 1)
    pre = backup.list_backups(root)[0]
    assert pre["reason"] == "pre-restore" and rows(root / pre["name"] / "terminal.db") == [('"v2"',)]
    assert not (base / "terminal.db.restore-tmp").exists()


def test_restore_refuses_bad_backups(folder):
    base, store, sfile = folder
    root = backup.backups_root(base)
    r = backup.make_backup(store.path, sfile, root, "manual", now=T)
    for bad in ("../x", "2026-12-21", ""):
        with pytest.raises(backup.BackupError):
            backup.restore(store, sfile, root, bad)
    db = root / r["name"] / "terminal.db"
    raw = bytearray(db.read_bytes())
    raw[100:4000] = b"\x00" * 3900  # damage the copy
    db.write_bytes(bytes(raw))
    with pytest.raises(backup.BackupError):
        backup.restore(store, sfile, root, r["name"])
    assert store.kv_get("marker") == "v1"


def test_restore_settings_only_when_asked_and_valid(folder):
    base, store, sfile = folder
    root = backup.backups_root(base)
    r = backup.make_backup(store.path, sfile, root, "manual", now=T)
    data = json.loads(sfile.read_text())
    data["engine_port"] = 9999
    sfile.write_text(json.dumps(data))
    backup.restore(store, sfile, root, r["name"], now=T + dt.timedelta(minutes=1))
    assert json.loads(sfile.read_text())["engine_port"] == 9999
    backup.restore(store, sfile, root, r["name"], include_settings=True, now=T + dt.timedelta(minutes=2))
    assert json.loads(sfile.read_text())["engine_port"] == 0


def test_pre_migration_snapshot(tmp_path):
    db = tmp_path / "terminal.db"
    root = backup.backups_root(tmp_path)
    assert backup.snapshot_before_migration(db, None, root) is None  # new install: nothing to save
    s = Store(db)
    backup.mark_schema(s)
    s.close()
    assert backup.snapshot_before_migration(db, None, root) is None  # same schema
    s = Store(db)
    s.kv_set(backup.FINGERPRINT_KEY, "older-version")
    s.close()
    r = backup.snapshot_before_migration(db, None, root)
    assert r and r["ok"] and r["reason"] == "pre-migration"
    old = tmp_path / "old.db"  # a file from before the kv table existed
    con = sqlite3.connect(str(old))
    con.execute("CREATE TABLE orders (id INTEGER)")
    con.commit()
    con.close()
    assert backup.snapshot_before_migration(old, None, root)["reason"] == "pre-migration"


def test_nightly_schedule(folder):
    base, store, sfile = folder
    sched = backup.BackupScheduler(store.path, sfile, backup.backups_root(base), hour=3)
    assert sched.due(T)
    assert sched.run_once(T)["reason"] == "nightly"
    assert sched.run_once(T + dt.timedelta(hours=1)) is None
    assert not sched.due(dt.datetime(2026, 12, 22, 2, 0))   # next day before 03:00, under 24 h
    assert sched.due(dt.datetime(2026, 12, 22, 3, 1))       # next day after 03:00
    assert sched.due(T + dt.timedelta(hours=24))
    backup.make_backup(store.path, sfile, sched.root, "manual", now=T + dt.timedelta(days=3))
    assert sched.due(T + dt.timedelta(days=3, hours=1))     # a manual backup does not count as nightly


def test_nightly_failure_is_announced(tmp_path):
    events = []
    sched = backup.BackupScheduler(tmp_path / "missing.db", None, backup.backups_root(tmp_path), emit=events.append)
    sched.run_once(T)
    assert sched.last_error and events[0]["type"] == "alert" and "backup failed" in events[0]["message"]


def test_data_dir_lock_and_offline_restore(folder):
    base, store, sfile = folder
    root = backup.backups_root(base)
    r = backup.make_backup(store.path, sfile, root, "manual", now=T)
    a, b = backup.DataDirLock(base), backup.DataDirLock(base)
    assert a.acquire(timeout_s=0)
    assert not b.acquire(timeout_s=0.3)
    with pytest.raises(backup.BackupError, match="engine is running"):
        backup.offline_restore(store.path, sfile, root, r["name"])
    a.release()
    store.kv_set("marker", "v3")
    store.close()
    out = backup.offline_restore(base / "terminal.db", sfile, root, r["name"])
    assert out["ok"] and out["pre_restore"]
    assert rows(base / "terminal.db") == [('"v1"',)]
    assert b.acquire(timeout_s=0)
    b.release()


def test_cli(folder, capsys):
    base, store, sfile = folder
    assert backup.main(["--data-dir", str(base), "now"]) == 0
    name = json.loads(capsys.readouterr().out)["name"]
    assert backup.main(["--data-dir", str(base), "list"]) == 0
    assert name in capsys.readouterr().out
    assert backup.main(["--data-dir", str(base), "restore", name]) == 2  # no --confirm RESTORE
    store.close()
    assert backup.main(["--data-dir", str(base), "restore", name, "--confirm", "RESTORE"]) == 0


def test_routes(folder):
    base, store, sfile = folder
    eng = Engine(Settings(), store)
    app = create_app(eng, "tok", settings_file=sfile, start_engine=False)
    H = {"x-tt-token": "tok"}
    with TestClient(app) as c:
        assert c.get("/backups").status_code == 401
        made = c.post("/backups", headers=H).json()
        assert made["ok"] and made["reason"] == "manual"
        listed = c.get("/backups", headers=H).json()
        assert listed["backups"][0]["name"] == made["name"] and listed["keep"] == 14
        store.kv_set("marker", "v9")
        assert c.post(f"/backups/{made['name']}/restore", headers=H, json={}).status_code == 400
        assert c.post(f"/backups/{made['name']}/restore", headers={**H, "x-tt-remote": "1"},
                      json={"confirm": "RESTORE"}).status_code == 403
        assert c.post("/backups", headers={**H, "x-tt-remote": "1"}).status_code == 403
        assert c.post("/backups/nope/restore", headers=H, json={"confirm": "RESTORE"}).status_code == 400
        ok = c.post(f"/backups/{made['name']}/restore", headers=H, json={"confirm": "RESTORE"}).json()
        assert ok["ok"] and ok["restart_required"]
        assert store.kv_get("marker") == "v1"


def test_routes_in_memory_store():
    eng = Engine(Settings(), Store(":memory:"))
    app = create_app(eng, "tok", start_engine=False)
    with TestClient(app) as c:
        assert c.get("/backups", headers={"x-tt-token": "tok"}).status_code == 400
