import asyncio
import json

from tt_engine import mcp_server
from tt_engine.db import Store


class FakeAlerts:
    def __init__(self): self.rules = {}
    def save(self, rule): self.rules[rule.id] = (rule, True); return rule
    def set_active(self, i, on): self.rules[i] = (self.rules[i][0], on)
    def list(self): return [{"id": i, "active": on} for i, (_r, on) in self.rules.items()]
    def delete(self, i): self.rules.pop(i, None)


class FakeEngine:
    def __init__(self):
        self.store = Store(":memory:")
        self.accounts = {"demo": object()}
        self.alerts = FakeAlerts()
        self.signals = None


async def ui(method, params, timeout):
    return {"ok": True, "method": method, "symbol": "XAUUSD", "timeframe": "60"}


def svc():
    return mcp_server.McpService(FakeEngine(), ui)


def test_no_order_tool():
    names = [t["name"] for t in mcp_server.tool_specs()]
    assert "propose_trade" in names
    assert not any(k in n for n in names for k in ("place_order", "close_position", "modify", "kill"))


def test_initialize_and_list():
    s = svc()
    r = asyncio.run(s.handle({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}))
    assert r["result"]["serverInfo"]["name"] == "trading-terminal"
    r = asyncio.run(s.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}))
    names = [t["name"] for t in r["result"]["tools"]]
    for want in ("mark_up_chart", "set_chart", "add_indicator", "generate_script", "validate_script",
                 "backtest_script", "plan_backtest_loop", "journal_log", "watchlist_save",
                 "layout_open", "library_search", "alerts_create", "prop_simulation", "signals_latest"):
        assert want in names, want


def test_token_roundtrip(monkeypatch):
    store = {}
    monkeypatch.setattr(mcp_server.secret_store, "set_secret", lambda r, v: store.__setitem__(r, v))
    monkeypatch.setattr(mcp_server.secret_store, "get_secret", lambda r: store.get(r))
    monkeypatch.setattr(mcp_server.secret_store, "has_secret", lambda r: r in store)
    monkeypatch.setattr(mcp_server.secret_store, "delete_secret", lambda r: store.pop(r, None))
    s = svc()
    tok = s.generate_token()
    assert s.check_token(tok) and not s.check_token("wrong")
    s.revoke_token()
    assert not s.check_token(tok)


def test_alert_created_inactive_and_prop_sim():
    s = svc()
    out = s.t_alerts_create({"symbol": "XAUUSD", "condition": {"left": {"src": "close"}, "op": ">", "right": {"value": 1}}})
    assert out["active"] is False
    assert s.t_alerts_list({})["alerts"][0]["active"] is False
    sim = s.t_prop_simulation({"runs": 200})
    assert 0 <= sim["pass_pct"] <= 100


def test_watchlist_layout_loop_plan():
    s = svc()
    out = asyncio.run(s.t_watchlist_save({"name": "Majors", "symbols": ["eurusd", "GBPUSD"]}))
    assert out["symbols"] == ["EURUSD", "GBPUSD"]
    assert s.t_watchlist_list({})["watchlists"][0]["name"] == "Majors"
    s.t_layout_save({"name": "Gold desk", "layout": "4"})
    assert s.t_layout_list({})["saved"][0]["name"] == "Gold desk"
    plan = s.t_plan_backtest_loop({"symbol": "XAUUSD", "timeframe": "15", "strategy": {},
                                   "params": [{"path": "stop.atr", "values": [1, 1.5, 2]}]})
    assert plan["plan"]["combos"] == 3
    assert s.t_backtest_loop_status({"plan_id": plan["plan_id"]})["status"] == "planned"


def test_generate_script():
    out = svc().t_generate_script({"kind": "strategy", "name": "EMA X"})
    assert "//@version=6" in out["source"] and "strategy.entry" in out["source"]
