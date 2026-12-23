"""First-run checklist (ROADMAP 12): read-only checks with ok / needs_you / info / not_this_os, the doctor's
results mapped (mocked here), and the Telegram test sent only on his click."""
import asyncio
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from tt_engine import checklist as cl
from tt_engine import doctor, secrets as sec
from tt_engine import server as srv
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import AIProviderConfig, AIConfig, Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, RiskProfile

H = {"X-TT-Token": "tok"}


def _engine(tmp_path, accounts=None, providers=None):
    def factory(cfg):
        sim = SimBroker(seed=3, auto_walk=False)
        sim.set_price("XAUUSD", 2000.0, 2000.2)
        return InProcessWorker(sim)

    accs = accounts if accounts is not None else [AccountConfig(id="paper", name="Paper", platform="sim")]
    s = Settings(accounts=accs, ai=AIConfig(providers=providers or []))
    return Engine(s, Store(tmp_path / "terminal.db"), factory)


def test_doctor_status_mapping():
    assert [cl.from_doctor(x) for x in ("OK", "WARN", "FAIL", "INFO", "SKIP", "odd")] == \
        ["ok", "needs_you", "needs_you", "info", "not_this_os", "info"]
    assert cl.worst(["ok", "info", "needs_you"]) == "needs_you" and cl.worst(["ok", "not_this_os"]) == "ok"


def test_mt5_checks_per_os(tmp_path):
    term = tmp_path / "terminal64.exe"
    term.write_text("x")
    s = Settings(accounts=[AccountConfig(id="ex", name="Exness demo", platform="mt5", login=1, terminal_path=str(term)),
                           AccountConfig(id="ex2", name="Other", platform="mt5", login=2, terminal_path=str(tmp_path / "no.exe"))])
    assert cl.check_mt5_path(s, "linux")["status"] == "not_this_os"
    win = cl.check_mt5_path(s, "win32")
    assert win["status"] == "needs_you" and "Other" in win["detail"] and win["action"]["section"] == "Accounts"
    assert cl.check_mt5_path(Settings(accounts=s.accounts[:1]), "win32")["status"] == "ok"
    assert cl.check_mt5_path(Settings(), "win32")["status"] == "needs_you"
    ai = [doctor.Check("mt5-mcp-server", "OK", "no MCP server listening"),
          doctor.Check("mt5-ai-trading", "WARN", "MANUAL CHECK: not confirmed yet")]
    got = cl.check_mt5_ai(ai, "win32")
    assert got["status"] == "needs_you" and "not confirmed" in got["detail"] and got["hint_bn"]
    assert cl.check_mt5_ai([], "darwin")["status"] == "not_this_os"


def test_demo_account_status():
    s = Settings(accounts=[AccountConfig(id="ex", name="Exness demo", platform="mt5", kind="demo", login=1)])

    class RT:
        def __init__(self, st, err=""):
            self.status, self.error = st, err

    assert cl.check_demo(s, {"ex": RT("connected")})["status"] == "ok"
    down = cl.check_demo(s, {"ex": RT("down", "IPC timeout")})
    assert down["status"] == "needs_you" and "IPC timeout" in down["detail"]
    only_sim = cl.check_demo(Settings(accounts=[AccountConfig(id="p", name="P", platform="sim")]), {})
    assert only_sim["status"] == "needs_you" and "simulator" in only_sim["detail"]


def test_risk_within_ceilings():
    ok = cl.check_risk(Settings(accounts=[AccountConfig(id="a", name="A", platform="sim", risk=RiskProfile(risk_per_trade_pct=0.5))]))
    assert ok["status"] == "ok" and "1% per trade, 5% daily, 20% max drawdown" in ok["detail"] and "0.5%" in ok["detail"]
    assert ok["ceilings"] == {"risk_per_trade_pct": 1.0, "daily_loss_pct": 5.0, "max_dd_pct": 20.0}
    bad = cl.check_risk(Settings(accounts=[AccountConfig(id="a", name="A", platform="sim", risk=RiskProfile(daily_loss_pct=8))]))
    assert bad["status"] == "needs_you" and "8.0% > 5.0%" in bad["detail"]


def test_telegram_ai_backup_update(tmp_path):
    assert cl.check_telegram(True, "12345")["status"] == "ok" and cl.check_telegram(True, "12345")["test"] is True
    miss = cl.check_telegram(False, "")
    assert miss["status"] == "needs_you" and "bot token" in miss["detail"] and miss["test"] is False
    store = Store(tmp_path / "t.db")
    from tt_engine.ai import audit
    p = AIProviderConfig(id="cc", label="Claude Code", kind="cli", command="claude -p")
    assert cl.check_ai(store, [], 0)["status"] == "needs_you"
    assert "none tested" in cl.check_ai(store, [p], 0)["detail"]
    audit.append(store, "test-1", "cc", "", "error", "connection_test", None, {"error": "x"})
    assert "failed" in cl.check_ai(store, [p], 0)["detail"]
    audit.append(store, "test-2", "cc", "", "model", "connection_test", None, {"text": "ok"})
    good = cl.check_ai(store, [p], 10**13)
    assert good["status"] == "ok" and "Claude Code" in good["detail"] and good["action"] == {"panel": "ai_settings", "section": "providers"}
    root = tmp_path / "backups"
    assert cl.check_backup(root, 0)["status"] == "needs_you"
    d = root / "2026-12-20_0300"
    d.mkdir(parents=True)
    (d / "manifest.json").write_text(json.dumps({"ok": True, "created_ms": 1_000_000, "reason": "nightly"}))
    from tt_engine import backup
    assert backup.list_backups(root)
    assert cl.check_backup(root, 1_000_000 + 3_600_000)["status"] == "ok"
    assert cl.check_backup(root, 1_000_000 + 3 * 86_400_000)["status"] == "needs_you"
    assert cl.check_backup(None, 0)["status"] == "info"
    repo = tmp_path / "repo"
    (repo / ".git").mkdir(parents=True)
    (repo / ".git" / "HEAD").write_text("ref: refs/heads/main\n")
    up = cl.check_update(tmp_path, repo)
    assert up["status"] == "info" and "main branch" in up["detail"] and "no update run yet" in up["detail"]
    (tmp_path / "runtime").mkdir()
    (tmp_path / "runtime" / "update-last.json").write_text(json.dumps({"target": "main", "time_ms": 1, "prev": "a"}))
    assert "last update to main" in cl.check_update(tmp_path, repo)["detail"]


def test_bitlocker_item_from_doctor():
    assert cl.check_bitlocker(doctor.Check("bitlocker", "WARN", "C: not encrypted"))["status"] == "needs_you"
    assert cl.check_bitlocker(doctor.Check("bitlocker", "SKIP", "not Windows"))["status"] == "not_this_os"
    assert cl.check_bitlocker(doctor.Check("bitlocker", "INFO", "needs admin"))["status"] == "info"


def test_route_with_mocked_doctor(tmp_path, monkeypatch):
    eng = _engine(tmp_path)
    app = srv.create_app(eng, "tok", start_engine=False)
    calls = {"n": 0}

    def fake_ai():
        calls["n"] += 1
        return [doctor.Check("mt5-mcp-server", "FAIL", "MCP server looks ON: 127.0.0.1:22346")]

    app.state.checklist.platform = "win32"
    app.state.checklist._mt5_ai = fake_ai
    app.state.checklist._bitlocker = lambda: doctor.Check("bitlocker", "OK", "C: encrypted (BitLocker on)")
    monkeypatch.setattr(sec, "has_secret", lambda ref: False)
    asyncio.run(eng.start(poll=False))
    with TestClient(app) as c:
        r = c.get("/setup/checklist", headers=H)
        assert r.status_code == 200, r.text
        body = r.json()
        ids = [i["id"] for i in body["items"]]
        assert ids == ["data", "mt5_path", "demo", "risk", "mt5_ai", "telegram", "ai", "backup", "bitlocker", "update"]
        by = {i["id"]: i for i in body["items"]}
        assert by["mt5_ai"]["status"] == "needs_you" and "22346" in by["mt5_ai"]["detail"]
        assert by["bitlocker"]["status"] == "ok" and by["data"]["status"] == "ok"
        assert all(i["hint_en"] and i["hint_bn"] for i in body["items"])
        assert sum(body["counts"].values()) == 10
        c.get("/setup/checklist", headers=H)
        assert calls["n"] == 1  # cached for a minute
        c.get("/setup/checklist?fresh=true", headers=H)
        assert calls["n"] == 2
        assert c.get("/setup/checklist").status_code == 401
        # nothing was changed by reading it
        assert eng.settings.accounts[0].risk.risk_per_trade_pct == 1.0


def test_telegram_test_only_sends_when_set_and_not_remote(tmp_path, monkeypatch):
    eng = _engine(tmp_path)
    app = srv.create_app(eng, "tok", start_engine=False)
    sent = []

    async def post(url, body):
        sent.append((url, body))
        return True

    eng.alerts._post = post
    monkeypatch.setattr(sec, "get_secret", lambda ref: None)
    asyncio.run(eng.start(poll=False))
    with TestClient(app) as c:
        assert c.post("/setup/telegram-test", headers=H).status_code == 400 and not sent
        monkeypatch.setattr(sec, "get_secret", lambda ref: "123:ABC" if ref == "telegram:bot" else None)
        s = eng.notifier.settings()
        s.telegram_chat_id = "999"
        eng.notifier.save_settings(s)
        assert c.post("/setup/telegram-test", headers={**H, "X-TT-Remote": "1"}).status_code == 403 and not sent
        r = c.post("/setup/telegram-test", headers=H)
        assert r.status_code == 200 and r.json()["ok"] and len(sent) == 1
        assert sent[0][1]["chat_id"] == "999" and "test message" in sent[0][1]["text"]
