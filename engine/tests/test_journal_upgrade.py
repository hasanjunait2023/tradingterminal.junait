"""Journal upgrade: screenshots (storage, limits, retention), tilt meter, missed trades with outcome
from bars, exit efficiency, weekly auto review, replay data, the exposure file and the update
preflight."""
import asyncio
import base64
import json
import os
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from tt_engine import journal, journal_media as media, journal_review as review, missed, tilt, updater
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, Side
from tt_engine.server import create_app

PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
JPG = b"\xff\xd8\xff\xe0" + b"\x00" * 64
B64 = base64.b64encode(PNG).decode()
H = {"X-TT-Token": "tok"}
MIN = 60_000
DAY = 86_400_000


# ----- screenshots ------------------------------------------------------------------------------
def test_decode_accepts_pictures_only():
    assert media.decode_image(B64) == (PNG, "png")
    assert media.decode_image("data:image/jpeg;base64," + base64.b64encode(JPG).decode())[1] == "jpg"
    webp = b"RIFF\x10\x00\x00\x00WEBPVP8 " + b"\x00" * 16
    assert media.decode_image(base64.b64encode(webp).decode())[1] == "webp"
    for bad in ("", "not base64!!", base64.b64encode(b"<svg onload=x>").decode()):
        with pytest.raises(media.MediaError):
            media.decode_image(bad)
    big = base64.b64encode(b"\x89PNG\r\n\x1a\n" + b"\x00" * (media.MAX_IMAGE_BYTES + 1)).decode()
    with pytest.raises(media.MediaError, match="larger"):
        media.decode_image(big)


def test_ids_cannot_leave_the_folder(tmp_path):
    for bad in ("../x.png", "a" * 32 + ".svg", "..%2F.png", "A" * 32 + ".png"):
        with pytest.raises(media.MediaError):
            media.file_path(tmp_path, bad)
    ok = media.file_path(tmp_path, "ab" + "0" * 30 + ".png")
    assert ok.parent == tmp_path / "ab"


def test_add_replace_skip_and_remove(tmp_path):
    store = Store(tmp_path / "terminal.db")
    root = media.media_root(store)
    assert root == tmp_path / "journal_media"
    a = media.add(store, root, "acc", 7, "entry", B64, "XAUUSD", "5")
    assert media.file_path(root, a["id"]).read_bytes() == PNG and a["bytes"] == len(PNG)
    # the entry picture of a resent fill event replaces the first one (and its file)
    b = media.add(store, root, "acc", 7, "entry", B64, "XAUUSD", "5")
    items = media.list_items(store, "acc", 7)
    assert [x["id"] for x in items] == [b["id"]] and not media.file_path(root, a["id"]).exists()
    # a skip note never replaces a real picture, but stands in for a missing one
    assert media.add(store, root, "acc", 7, "entry", skipped_reason="chart not open")["id"] == b["id"]
    s = media.add(store, root, "acc", 7, "exit", skipped_reason="XAUUSD chart was not open")
    assert s["id"] is None and s["skipped"].startswith("XAUUSD")
    m = media.add(store, root, "acc", 7, "manual", B64, note="the sweep")
    kinds = [x["kind"] for x in media.list_items(store, "acc", 7)]
    assert kinds == ["entry", "exit", "manual"]
    # journal fields set elsewhere survive, and list_trades sees the screenshots column
    journal.upsert_entry(store, "acc", 7, {"notes": "keep me"})
    assert media.remove(store, root, "acc", 7, m["id"]) and not media.file_path(root, m["id"]).exists()
    assert media.remove(store, root, "acc", 7, "skip:exit")
    assert not media.remove(store, root, "acc", 7, m["id"])
    row = store.one("SELECT notes, screenshots FROM journal_entries WHERE account_id='acc' AND position_id=7")
    assert row["notes"] == "keep me" and [x["kind"] for x in json.loads(row["screenshots"])] == ["entry"]
    with pytest.raises(media.MediaError):
        media.add(store, root, "acc", 7, "other", B64)


def test_prune_by_size_and_age_drops_references(tmp_path):
    store = Store(tmp_path / "terminal.db")
    root = media.media_root(store)
    old = media.add(store, root, "acc", 1, "entry", base64.b64encode(PNG + b"\x00" * 1000).decode())
    new = media.add(store, root, "acc", 2, "entry", B64)
    os.utime(media.file_path(root, old["id"]), (time.time() - 40 * 86400,) * 2)
    media.set_limits(store, keep_days=30)
    out = media.prune(store, root)
    assert out["removed"] == 1 and not media.file_path(root, old["id"]).exists()
    assert media.list_items(store, "acc", 1) == [] and media.list_items(store, "acc", 2)[0]["id"] == new["id"]
    # size cap: the floor is 50 MB, so lower it for the test through the limits store directly
    store.kv_set(media.KV_LIMITS, {"max_total_mb": 50, "keep_days": 0})
    lim = media.limits(store)
    assert lim == {"max_total_mb": 50, "keep_days": 0}
    assert media.prune(store, root)["removed"] == 0
    assert media.usage(root) == {"files": 1, "bytes": len(PNG)}


def test_in_memory_store_needs_a_fallback():
    with pytest.raises(media.MediaError):
        media.media_root(Store(":memory:"))


# ----- tilt -----------------------------------------------------------------------------------------
NOW = 1_766_400_000_000  # 2025-12-22 10:40 UTC
D0 = tilt.day_bounds(NOW, 0)[0]


def tr(pid, open_ms, close_ms=None, net=0.0, vol=0.1, sym="XAUUSD", risk=None, **kw):
    return {"position_id": pid, "symbol": sym, "status": "closed" if close_ms else "open", "open_ms": open_ms,
            "close_ms": close_ms, "net": net, "volume": vol, "initial_risk": risk, **kw}


def test_calm_day_scores_zero():
    rows = [tr(1, D0 + 60 * MIN, D0 + 90 * MIN, 50), tr(2, D0 + 200 * MIN, D0 + 260 * MIN, -20)]
    r = tilt.score(rows, NOW, 0)
    assert r["score"] == 0 and r["level"] == "calm" and r["drivers"] == [] and r["trades_today"] == 2


def test_tilt_drivers_add_up_and_explain_themselves():
    rows = [
        tr(1, D0 + 60 * MIN, D0 + 70 * MIN, -40, vol=0.1),
        tr(2, D0 + 75 * MIN, D0 + 90 * MIN, -60, vol=0.2),           # 5 min after a loss, double size
        tr(3, D0 + 95 * MIN, D0 + 120 * MIN, -30, vol=0.3, plan_followed=0, mistakes='["chased entry"]'),
        tr(4, D0 + 130 * MIN, None, 0, vol=0.1, emotion="revenge"),  # still open
    ]
    r = tilt.score(rows, NOW, 0, blocked_today=2)
    keys = {d["key"]: d for d in r["drivers"]}
    assert keys["quick_reentry"]["count"] == 3          # trades 2, 3 and 4 came within 15 min of a loss
    assert keys["size_up"]["count"] == 2                 # 0.1 -> 0.2 and 0.2 -> 0.3
    assert keys["rule_breaks"]["count"] == 2             # plan broken + mistake, revenge mood
    assert keys["blocked"]["points"] == 8
    assert keys["loss_streak"]["detail"] == "3 losses in a row"
    assert r["score"] == min(100, sum(d["points"] for d in r["drivers"]))
    assert r["level"] in ("elevated", "high") and r["drivers"][0]["points"] >= r["drivers"][-1]["points"]


def test_size_up_uses_risk_money_across_symbols():
    rows = [tr(1, D0 + 10 * MIN, D0 + 20 * MIN, -10, vol=1.0, sym="EURUSD", risk=10),
            tr(2, D0 + 200 * MIN, D0 + 230 * MIN, 5, vol=0.05, sym="XAUUSD", risk=20)]
    r = tilt.score(rows, NOW, 0)
    assert [d["key"] for d in r["drivers"]] == ["size_up"]


def test_overtrading_against_the_usual_day_and_time_zone():
    hist = [tr(100 + i, D0 - (i % 5 + 1) * DAY + 60 * MIN, D0 - (i % 5 + 1) * DAY + 70 * MIN, 5) for i in range(10)]  # 2 a day
    today = [tr(i, D0 + (30 + i * 40) * MIN, D0 + (40 + i * 40) * MIN, 5) for i in range(8)]
    r = tilt.score(hist + today, D0 + 23 * 60 * MIN, 0)
    od = next(d for d in r["drivers"] if d["key"] == "overtrading")
    assert r["usual_trades"] == 2.0 and od["points"] == 20 and "8 trades today" in od["detail"]
    # Dhaka (+6h): local midnight is 18:00 UTC the day before
    assert tilt.day_bounds(D0 + 19 * 60 * MIN, 360)[0] == D0 + 18 * 60 * MIN


def test_history_replays_each_day():
    rows = [tr(1, D0 - DAY + 60 * MIN, D0 - DAY + 61 * MIN, -5), tr(2, D0 - DAY + 62 * MIN, D0 - DAY + 63 * MIN, -5),
            tr(3, D0 - DAY + 64 * MIN, D0 - DAY + 65 * MIN, -5)]
    h = tilt.history(rows, NOW, 3, 0)
    assert [d["trades"] for d in h] == [0, 3, 0] and h[1]["score"] > 0 and h[0]["score"] == 0


# ----- missed trades -----------------------------------------------------------------------------
def bar(t, o, h, l, c):
    return {"time": t, "open": o, "high": h, "low": l, "close": c}


def test_missed_outcomes():
    T = 1_000_000
    up = [bar(T, 100, 101, 99.5, 100.5), bar(T + MIN, 100.5, 103, 100.4, 102.8), bar(T + 2 * MIN, 102.8, 106.5, 102, 106)]
    r = missed.outcome(up, "buy", T, 100.0, 98.0, 106.0)
    assert r["result"] == "tp" and r["r"] == 3.0 and r["filled_ms"] == T and r["exit_ms"] == T + 2 * MIN
    r = missed.outcome(up, "sell", T, 100.0, 102.0, 94.0)
    assert r["result"] == "sl" and r["r"] == -1.0 and r["exit_ms"] == T + MIN
    both = [bar(T, 100, 107, 97, 100)]
    r = missed.outcome(both, "buy", T, 100.0, 98.0, 106.0)
    assert r["result"] == "sl" and r["both_in_bar"] is True and "counted as the stop" in r["detail"]
    r = missed.outcome(up, "buy", T, 95.0, 93.0, 99.0)  # a limit far below: never filled
    assert r["result"] == "not_triggered"
    r = missed.outcome(up, "buy", T, None, 98.0, 120.0)  # market entry at the first open, still running
    assert r["result"] == "open" and r["r"] == 3.0 and r["fill"] == 100
    assert missed.outcome([], "buy", T, 100.0, 98.0, None)["result"] == "no_data"
    assert missed.outcome([bar(T - MIN, 1, 2, 0.5, 1)], "buy", T, 1.0, 0.5, 2.0)["result"] == "no_data"


def test_missed_crud_and_levels(tmp_path):
    store = Store(tmp_path / "t.db")
    with pytest.raises(ValueError, match="below the entry"):
        missed.create(store, "a", {"symbol": "XAUUSD", "side": "buy", "time_ms": 1, "entry": 100, "sl": 101})
    with pytest.raises(ValueError, match="profit side"):
        missed.create(store, "a", {"symbol": "XAUUSD", "side": "sell", "time_ms": 1, "entry": 100, "sl": 101, "tp": 102})
    m = missed.create(store, "a", {"symbol": "XAUUSD", "side": "buy", "time_ms": 5, "entry": 100, "sl": 98, "tp": 104,
                                   "reason": "hesitated", "playbook": "London sweep"})
    missed.set_outcome(store, m["id"], {"result": "tp", "r": 2.0})
    assert missed.get(store, m["id"])["outcome"]["r"] == 2.0
    # a note change keeps the outcome, a level change clears it
    assert missed.update(store, m["id"], {"notes": "x"})["outcome"]["result"] == "tp"
    assert missed.update(store, m["id"], {"tp": 106})["outcome"] is None
    rows = missed.list_missed(store, "a")
    assert len(rows) == 1 and missed.summary(rows)["by_reason"] == {"hesitated": 1}
    assert missed.delete(store, m["id"]) and not missed.delete(store, m["id"])


# ----- exit efficiency and weekly review ---------------------------------------------------------
def test_exit_efficiency():
    e = review.exit_efficiency({"mfe": 100.0, "mae": 25.0, "gross": 60.0, "net": 58.0, "initial_risk": 50.0})
    assert e == {"captured": 0.6, "left": 40.0, "mae_of_risk": 0.5}
    assert review.exit_efficiency({"mfe": 80.0, "gross": -20.0, "mae": 10, "initial_risk": None})["captured"] == -0.25
    assert review.exit_efficiency({"mfe": 0.0, "gross": -5.0, "mae": 5.0}) == {"captured": None, "left": None, "mae_of_risk": None}


def test_week_keys_follow_the_user_time_zone():
    s, e = review.week_bounds("2026-W52", 360)
    assert review.week_key(s, 360) == "2026-W52" and review.week_key(s - 1, 360) == "2026-W51" and e - s == 7 * DAY
    with pytest.raises(ValueError):
        review.week_bounds("last week", 0)


def seed_trades(store, acc, rows):
    for r in rows:
        store.execute(
            "INSERT INTO trades(account_id,position_id,symbol,side,status,open_ms,close_ms,avg_entry,avg_exit,volume,gross,"
            "costs,net,initial_risk,r_multiple,mae,mfe,duration_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (acc, r["pid"], r.get("symbol", "XAUUSD"), "buy", "closed", r["open"], r["close"], 2650, 2655, r.get("vol", 0.1),
             r["net"], 0, r["net"], r.get("risk", 50), r["net"] / r.get("risk", 50), r.get("mae", 10), r.get("mfe", 100),
             r["close"] - r["open"]))
        if r.get("j"):
            journal.upsert_entry(store, acc, r["pid"], r["j"])


def test_weekly_review_numbers_and_notes(tmp_path):
    store = Store(tmp_path / "t.db")
    store.kv_set("journal.playbooks", [{"name": "London sweep", "rules": ["a", "b", "c", "d"], "notes": ""}])
    s, e = review.week_bounds("2026-W51", 0)
    seed_trades(store, "acc", [
        {"pid": 1, "open": s + 3600_000, "close": s + 7200_000, "net": 120, "mfe": 150,
         "j": {"setup": "London sweep", "strategy": "London sweep", "checklist": [0, 1, 2, 3], "plan_followed": 1}},
        {"pid": 2, "open": s + DAY, "close": s + DAY + 600_000, "net": -50, "mfe": 20,
         "j": {"setup": "NY reversal", "plan_followed": 0, "mistakes": ["chased entry", "oversized"]}},
        {"pid": 3, "open": s + DAY + 700_000, "close": s + DAY + 900_000, "net": -40, "mfe": 30,
         "j": {"setup": "NY reversal", "mistakes": ["chased entry"], "strategy": "London sweep", "checklist": [0, 1]}},
        {"pid": 9, "open": s - 2 * DAY, "close": s - 2 * DAY + 1000, "net": 999},  # the week before
    ])
    m = missed.create(store, "acc", {"symbol": "XAUUSD", "side": "buy", "time_ms": s + 2 * DAY, "entry": 1, "sl": 0.5,
                                     "tp": 2, "reason": "not at desk"})
    missed.set_outcome(store, m["id"], {"result": "tp", "r": 2.0})
    b = review.build(store, "acc", "2026-W51", 0, now=e + DAY)
    assert b["final"] is True and b["stats"]["trades"] == 3 and b["stats"]["net"] == 30
    assert b["best_setup"]["key"] == "London sweep" and b["worst_setup"]["key"] == "NY reversal"
    assert b["mistakes"][0] == {"tag": "chased entry", "count": 2, "net": -90.0}
    a = b["adherence"]
    assert (a["marked"], a["followed"], a["broke"], a["rate"]) == (2, 1, 1, 0.5)
    assert a["checklist_avg"] == 0.75 and a["checklist_trades"] == 2
    assert b["exits"]["avg_captured"] == round((0.8 - 50 / 20 - 40 / 30) / 3, 3)
    assert len(b["tilt"]["days"]) == 7 and b["tilt"]["peak"]["date"] == "2026-12-15"
    assert b["missed"]["count"] == 1 and b["missed"]["total_r"] == 2.0
    text = " ".join(b["notes"])
    assert "3 trades, win rate 33%" in text and "Most frequent mistake: chased entry (2x" in text
    assert "Plan followed on 1 of 2" in text and "1 missed setup logged" in text
    # deterministic: built twice, same body
    assert review.build(store, "acc", "2026-W51", 0, now=e + DAY) == b


def test_reviews_are_kept_once_final_and_listed(tmp_path):
    store = Store(tmp_path / "t.db")
    now = int(time.time() * 1000)
    cur = review.week_key(now, 0)
    s, _ = review.week_bounds(cur, 0)
    seed_trades(store, "acc", [{"pid": 1, "open": s - 3 * DAY, "close": s - 3 * DAY + 1000, "net": 10},
                               {"pid": 2, "open": s - 40 * DAY, "close": s - 40 * DAY + 1000, "net": 5}])
    weeks = review.list_weeks(store, "acc", 0, now)
    keys = [w["week"] for w in weeks]
    assert keys[0] == cur and weeks[0]["final"] is False and len(keys) == 3
    stored = store.query("SELECT week, final FROM weekly_reviews ORDER BY week")
    assert {r["week"]: r["final"] for r in stored}[keys[1]] == 1
    # a stored final review is not rebuilt; regenerate rebuilds it
    store.execute("UPDATE trades SET net=777 WHERE position_id=1")
    assert review.get_or_build(store, "acc", keys[1], 0, now=now)["stats"]["net"] == 10
    assert review.get_or_build(store, "acc", keys[1], 0, regenerate=True, now=now)["stats"]["net"] == 777


# ----- routes on a paper account -------------------------------------------------------------------
def make_engine(tmp_path):
    def factory(cfg):
        sim = SimBroker(auto_walk=False, history_minutes=600, seed=3)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        return InProcessWorker(sim)

    s = Settings(accounts=[AccountConfig(id="paper", name="Paper", platform="sim")])
    return Engine(s, Store(tmp_path / "terminal.db"), factory)


@pytest.fixture()
def client(tmp_path):
    eng = make_engine(tmp_path)
    app = create_app(eng, "tok", start_engine=False)
    asyncio.run(eng.start(poll=False))
    with TestClient(app) as c:
        c.engine = eng
        c.base = tmp_path
        yield c


def test_screenshot_routes_on_a_paper_trade(client):
    r = client.post("/orders", headers=H, json={"client_order_id": "ord-shot0001", "account_id": "paper", "symbol": "XAUUSD",
                                                "side": "buy", "risk_pct": 0.5, "sl": 2640.0, "tp": 2670.0})
    assert r.status_code == 200 and r.json()["ok"], r.text
    pid = r.json()["result"]["position_ticket"]
    up = client.post(f"/journal/media/paper/{pid}", headers=H, json={"kind": "entry", "image_b64": B64, "symbol": "XAUUSD",
                                                                     "timeframe": "5"})
    assert up.status_code == 200, up.text
    mid = up.json()["id"]
    assert client.post(f"/journal/media/paper/{pid}", headers=H, json={"kind": "entry", "image_b64": "aGk="}).status_code == 400
    lst = client.get(f"/journal/media/paper/{pid}", headers=H).json()
    assert [x["id"] for x in lst] == [mid]
    f = client.get(f"/journal/media-file/{mid}", headers=H)
    assert f.status_code == 200 and f.content == PNG and f.headers["content-type"] == "image/png"
    du = client.get(f"/journal/media-file/{mid}?format=dataurl", headers=H).json()["data_url"]
    assert du == "data:image/png;base64," + B64
    assert client.get(f"/journal/media-file/{mid}").status_code == 401  # the token is needed for pictures too
    assert client.get("/journal/media-file/..%2F..%2Fsettings.json", headers=H).status_code in (400, 404)
    u = client.get("/journal/media-usage", headers=H).json()
    assert u["files"] == 1 and u["max_total_mb"] == 1024
    assert client.put("/journal/media-limits", headers=H, json={"keep_days": 90}).json()["keep_days"] == 90
    # the trade list carries the screenshots
    client.engine.store.execute("INSERT INTO trades(account_id,position_id,symbol,side,status,open_ms) VALUES('paper',?,"
                                "'XAUUSD','buy','open',?)", (pid, int(time.time() * 1000)))
    t = client.get("/journal/trades?account_id=paper", headers=H).json()["trades"][0]
    assert json.loads(t["screenshots"])[0]["id"] == mid
    assert client.delete(f"/journal/media/paper/{pid}/{mid}", headers=H).json() == {"ok": True}
    assert client.delete(f"/journal/media/paper/{pid}/{mid}", headers=H).status_code == 404
    # the exposure file followed the open position
    exp = updater.read_exposure(client.base)
    assert exp["accounts"]["paper"]["positions"] == 1


def test_missed_route_computes_outcome_from_bars(client):
    bars = client.get("/bars?account_id=paper&symbol=XAUUSD&timeframe=1&limit=300", headers=H).json()
    assert len(bars) > 100
    b0 = bars[-200]
    hi = max(b["high"] for b in bars[-200:])
    body = {"account_id": "paper", "symbol": "XAUUSD", "side": "buy", "time_ms": b0["time"], "sl": b0["open"] - 500,
            "tp": hi, "reason": "hesitated", "playbook": "London sweep"}
    r = client.post("/journal/missed", headers=H, json=body)
    assert r.status_code == 200, r.text
    m = r.json()
    assert m["outcome"]["result"] == "tp" and m["outcome"]["r"] > 0 and m["outcome"]["bars_account"] == "paper"
    assert client.post("/journal/missed", headers=H, json={**body, "sl": b0["open"] + 10, "entry": b0["open"]}).status_code == 400
    p = client.patch(f"/journal/missed/{m['id']}", headers=H, json={"tp": hi + 10_000})
    assert p.json()["outcome"]["result"] == "open"
    lst = client.get("/journal/missed?account_id=paper", headers=H).json()
    assert lst["summary"]["count"] == 1 and "hesitated" in lst["reasons"]
    assert client.delete(f"/journal/missed/{m['id']}", headers=H).json() == {"ok": True}
    assert client.post(f"/journal/missed/{m['id']}/evaluate", headers=H).status_code == 404


def test_tilt_replay_and_review_routes(client):
    store = client.engine.store
    now = int(time.time() * 1000)
    seed_trades(store, "paper", [{"pid": 11, "open": now - 30 * MIN, "close": now - 20 * MIN, "net": -30},
                                 {"pid": 12, "open": now - 18 * MIN, "close": now - 10 * MIN, "net": -20, "vol": 0.3,
                                  "j": {"plan_followed": 0}}])
    t = client.get("/journal/tilt?account_id=paper&tz_min=0", headers=H).json()
    assert t["score"] > 0 and {d["key"] for d in t["drivers"]} >= {"quick_reentry", "rule_breaks"}
    rp = client.get("/journal/replay/paper/11", headers=H).json()
    assert rp["trade"]["position_id"] == 11 and rp["efficiency"]["captured"] == -0.3
    assert client.get("/journal/replay/paper/999", headers=H).status_code == 404
    rv = client.get("/journal/reviews?account_id=paper", headers=H).json()
    assert rv["weeks"][0]["week"] == rv["current"]
    one = client.get(f"/journal/reviews/{rv['current']}?account_id=paper", headers=H).json()
    assert one["final"] is False and one["notes"]
    assert client.get("/journal/reviews/bad?account_id=paper", headers=H).status_code == 400
    assert client.post(f"/journal/reviews/{rv['current']}/regenerate?account_id=paper", headers=H).status_code == 200


# ----- update preflight ----------------------------------------------------------------------------
def test_preflight_refuses_with_open_positions(tmp_path):
    assert updater.preflight(tmp_path)["ok"] is True  # nothing known, engine not running
    updater.write_exposure(tmp_path, {"a": {"name": "Exness", "positions": 2, "pendings": 1}}, pid=123)
    p = updater.preflight(tmp_path)
    assert p["ok"] is False and p["positions"] == 2 and "--force" in p["reason"] and p["running"] is False
    assert updater.preflight(tmp_path, force=True)["ok"] is True
    from tt_engine.backup import DataDirLock

    lock = DataDirLock(tmp_path)
    assert lock.acquire(1)
    try:
        if os.name != "nt":
            assert updater.engine_running(tmp_path) is True
            assert updater.wait_stopped(tmp_path, 0.2) is False
    finally:
        lock.release()
    assert updater.wait_stopped(tmp_path, 1) is True
    assert updater.main(["--data-dir", str(tmp_path), "preflight"]) == 3
    updater.record(tmp_path, "abc", "origin/main", "x")
    assert json.loads((tmp_path / "runtime" / "update-last.json").read_text())["prev"] == "abc"
