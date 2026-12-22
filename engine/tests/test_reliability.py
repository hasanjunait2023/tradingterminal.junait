"""Restart safety: start-up reconciliation, no-SL alarm, keep-awake, log rotation, lifespan wiring,
and the MT5 AI/MCP doctor check."""
import asyncio
import json
import logging
import time

from fastapi.testclient import TestClient

from tt_engine import doctor, keepawake, reliability
from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderType, Side

T0 = int(time.time() * 1000)


def make(n=1, fail=()):
    # The simulator clock starts when each engine is made: a time taken at import
    # goes stale once a long full-suite run reaches this file.
    global T0
    T0 = int(time.time() * 1000)
    sims = {}

    def factory(cfg):
        sim = SimBroker(auto_walk=False, now_ms=T0, history_minutes=120, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        sims[cfg.id] = sim
        w = InProcessWorker(sim)
        if cfg.id in fail:
            def boom():
                raise RuntimeError("terminal not running")
            w.start = boom
        return w

    accs = [AccountConfig(id=f"a{i}", name=f"A{i}", platform="sim") for i in range(n)]
    return Engine(Settings(accounts=accs), Store(":memory:"), factory), sims


def raw_buy(sim, sl=None, cid="outside-1"):
    return sim.send(BrokerOrder(client_order_id=cid, symbol="XAUUSD", side=Side.BUY, type=OrderType.MARKET,
                                volume=0.1, sl=sl, comment=cid))


def run(coro):
    return asyncio.run(coro)


def test_report_flags_position_without_sl_and_outside_positions():
    eng, sims = make()
    events = []

    async def go():
        await eng.start(poll=False)
        q = eng.subscribe_events()
        ok = await eng.place(OrderRequest(client_order_id="ord-00000001", account_id="a0", symbol="XAUUSD",
                                          side=Side.BUY, risk_pct=0.5, sl=2645.0, tp=2660.0))
        assert ok["ok"], ok
        raw_buy(sims["a0"])                       # opened in MT5 by hand, no stop loss
        await eng.refresh("a0")
        rel = reliability.Reliability(eng)
        rep = await rel.startup()
        while not q.empty():
            events.append(q.get_nowait())
        return rel, rep

    rel, rep = run(go())
    acc = rep["accounts"][0]
    assert not rep["ok"] and acc["positions"] == 2
    assert [p["symbol"] for p in acc["positions_without_sl"]] == ["XAUUSD"]
    assert len(acc["opened_outside_app"]) == 1
    assert any("no stop loss" in i for i in rep["issues"])
    kinds = [e["type"] for e in events]
    assert "risk_event" in kinds and "notification" in kinds and "startup_report" in kinds
    stored = eng.store.query("SELECT rule, action FROM risk_events")
    assert any(r["rule"].startswith("position without stop loss") and r["action"] == "alert" for r in stored)
    assert eng.store.kv_get("startup_report")["accounts"][0]["account_id"] == "a0"
    # the live watch does not alarm twice for the same position
    assert rel.watch_once(now=T0 + 10 * 60_000) == []


def test_clean_start_is_ok_and_closed_while_away_is_reported():
    eng, sims = make()

    async def go():
        await eng.start(poll=False)
        eng.store.execute("INSERT INTO trades(account_id,position_id,symbol,side,status) VALUES('a0',777,'XAUUSD','buy','open')")
        eng.store.execute("INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,status,source,"
                          "created_ms) VALUES('ord-unk','a0','XAUUSD','XAUUSD','buy','market',0.1,'unknown','manual',?)", (T0,))
        return await reliability.Reliability(eng).startup()

    rep = run(go())
    acc = rep["accounts"][0]
    assert acc["closed_while_away"] == [777] and acc["unknown_orders"] == ["ord-unk"]
    assert acc["positions_without_sl"] == []


def test_down_account_reported_when_it_connects():
    eng, sims = make(2, fail=("a1",))

    async def go():
        await eng.start(poll=False)
        rel = reliability.Reliability(eng)
        rep = await rel.startup()
        assert eng.accounts["a1"].status == "down"
        assert any("not connected" in i for i in rep["issues"])
        raw_buy(sims["a1"])
        rt = eng.accounts["a1"]
        rt.worker = InProcessWorker(sims["a1"])  # terminal came back
        await eng._connect(rt)
        flagged = rel.watch_once(now=T0 + 10 * 60_000)
        return rel, flagged

    rel, flagged = run(go())
    a1 = next(a for a in rel.report["accounts"] if a["account_id"] == "a1")
    assert a1["status"] == "connected" and len(a1["positions_without_sl"]) == 1
    assert flagged == []  # already flagged by the late report, not twice


def test_live_watch_grace_and_realarm():
    eng, sims = make()

    async def go():
        await eng.start(poll=False)
        rel = reliability.Reliability(eng)
        await rel.startup()
        res = raw_buy(sims["a0"], cid="later-1")
        await eng.refresh("a0")
        t = eng.accounts["a0"].positions[0]
        assert rel.watch_once(now=t.open_time_ms + 5_000) == []          # inside the grace period
        assert rel.watch_once(now=t.open_time_ms + 120_000) == [("a0", t.ticket)]
        assert rel.watch_once(now=t.open_time_ms + 130_000) == []        # once only
        sims["a0"].modify_position(t.ticket, 2640.0, None)
        await eng.refresh("a0")
        rel.watch_once(now=t.open_time_ms + 140_000)                       # got its stop: forgotten
        sims["a0"].modify_position(t.ticket, None, None)
        await eng.refresh("a0")
        return rel.watch_once(now=t.open_time_ms + 150_000), t.ticket, res

    again, ticket, _ = run(go())
    assert again == [("a0", ticket)]  # stop removed later: alarm again


def test_keepawake_sets_and_releases():
    calls = []
    ka = keepawake.KeepAwake(setter=lambda f: calls.append(f) or 1)
    assert ka.update(True) and calls == [keepawake.ES_CONTINUOUS | keepawake.ES_SYSTEM_REQUIRED]
    assert ka.update(["pos"]) and len(calls) == 1      # no repeated calls while exposed
    assert not ka.update(False) and calls[-1] == keepawake.ES_CONTINUOUS
    assert not ka.update(False) and len(calls) == 2
    assert ka.status() == {"supported": True, "active": False, "failures": 0}


def test_keepawake_noop_and_failing_setter():
    ka = keepawake.KeepAwake(use_default=False)
    assert not ka.supported and not ka.update(True)
    n = []
    bad = keepawake.KeepAwake(setter=lambda f: n.append(f) or 0)
    for _ in range(20):
        assert not bad.update(True)
    assert len(n) == 5  # stops retrying a call that keeps failing


def test_poll_loop_drives_keepawake(monkeypatch):
    eng, sims = make()
    fake = keepawake.KeepAwake(setter=lambda f: 1)
    monkeypatch.setattr(keepawake, "_GLOBAL", fake)

    async def go():
        await eng.start(poll=True)
        try:
            await asyncio.sleep(0.7)
            flat = fake.active
            raw_buy(sims["a0"], sl=2640.0)
            await asyncio.sleep(1.2)
            exposed = fake.active
            for p in list(eng.accounts["a0"].positions):
                sims["a0"].close_position(p.ticket)
            await asyncio.sleep(1.2)
            return flat, exposed, fake.active
        finally:
            await eng.stop()

    assert run(go()) == (False, True, False)


def test_lifespan_runs_report_and_releases(monkeypatch, tmp_path):
    fake = keepawake.KeepAwake(setter=lambda f: 1)
    fake.update(True)
    monkeypatch.setattr(keepawake, "_GLOBAL", fake)
    eng, sims = make()
    eng.store = Store(tmp_path / "terminal.db")
    app = __import__("tt_engine.server", fromlist=["create_app"]).create_app(eng, "tok", start_engine=True)
    H = {"x-tt-token": "tok"}
    with TestClient(app) as c:
        rep = c.get("/reliability/startup_report", headers=H).json()
        assert rep["accounts"][0]["account_id"] == "a0" and rep["ok"] is True
        st = c.get("/reliability/status", headers=H).json()
        assert st["backups"]["keep"] == 14 and st["report_ok"] is True
        again = c.post("/reliability/reconcile", headers=H).json()
        assert again["ok"] is True
    assert not fake.active  # released on shutdown


def test_log_rotation(tmp_path):
    from tt_engine.__main__ import LOG_BYTES, LOG_FILES, setup_logging
    from logging.handlers import RotatingFileHandler

    root = logging.getLogger()
    before = list(root.handlers)
    try:
        setup_logging(tmp_path)
        h = next(x for x in root.handlers if isinstance(x, RotatingFileHandler))
        assert h.maxBytes == LOG_BYTES == 10 * 1024 * 1024 and h.backupCount == LOG_FILES == 5
        h.maxBytes = 2000
        lg = logging.getLogger("tt_engine.test_rotation")
        for i in range(200):
            lg.warning("line %d %s", i, "x" * 50)
        h.flush()
        assert (tmp_path / "engine.log").exists() and (tmp_path / "engine.log.1").exists()
        assert not (tmp_path / "engine.log.6").exists()
    finally:
        for x in list(root.handlers):
            if x not in before:
                root.removeHandler(x)
                x.close()
        for x in before:
            if x not in root.handlers:
                root.addHandler(x)


# ----- doctor: MT5 AI / MCP -------------------------------------------------------------------------------
def test_doctor_mt5_mcp_port_and_config(tmp_path):
    term = tmp_path / "MT5" / "terminal64.exe"
    cfg = term.parent / "Config"
    cfg.mkdir(parents=True)
    term.write_text("")
    (cfg / "common.ini").write_bytes("\ufeff[Common]\r\nLogin=1\r\n[MCP]\r\nEnableServer=1\r\nAddress=http://127.0.0.1:23999/mcp\r\n"
                                     "ApiKey=secret-token\r\n".encode("utf-16-le"))
    dirs = doctor.mt5_config_dirs([str(term)])
    scan = doctor.scan_mt5_ai_config(dirs)
    assert scan["ports"] == [23999] and scan["enabled"] and not any("secret-token" in h for h in scan["hits"])
    checks = doctor.mt5_ai_checks([str(term)], tmp_path, dirs, probe=lambda p: False)
    assert checks[0].name == "mt5-mcp-server" and checks[0].status == "FAIL"
    (cfg / "common.ini").write_text("[Common]\nLogin=1\n", encoding="utf-8")
    probed = []
    checks = doctor.mt5_ai_checks([str(term)], tmp_path, dirs, probe=lambda p: probed.append(p) or p == 22346)
    assert checks[0].status == "FAIL" and "22346" in checks[0].detail and set(probed) >= {22345, 22346}
    checks = doctor.mt5_ai_checks([str(term)], tmp_path, dirs, probe=lambda p: False)
    assert checks[0].status == "OK"


def test_doctor_mt5_ai_manual_ack(tmp_path):
    t1, t2 = str(tmp_path / "a" / "terminal64.exe"), str(tmp_path / "b" / "terminal64.exe")
    c = doctor.mt5_ai_checks([t1], tmp_path, [], probe=lambda p: False)[1]
    assert c.name == "mt5-ai-trading" and c.status == "WARN" and "Enable internal server" in c.fix
    doctor.write_mt5_ai_ack(tmp_path, [t1])
    assert doctor.mt5_ai_checks([t1], tmp_path, [], probe=lambda p: False)[1].status == "OK"
    assert doctor.mt5_ai_checks([t1, t2], tmp_path, [], probe=lambda p: False)[1].status == "WARN"  # new terminal
    old = json.loads((tmp_path / doctor.MT5_AI_ACK).read_text())
    later = old["checked_ms"] + 31 * 86_400_000
    assert doctor.mt5_ai_checks([t1], tmp_path, [], probe=lambda p: False, now_ms=later)[1].status == "WARN"


def test_doctor_cli_ack(tmp_path, capsys):
    assert doctor.main(["--data-dir", str(tmp_path), "--ack-mt5-ai"]) == 0
    assert (tmp_path / doctor.MT5_AI_ACK).exists() and "recorded" in capsys.readouterr().out
