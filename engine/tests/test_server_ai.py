import asyncio
import json
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from tt_engine.ai.agent import Agent, parse_text_tool_calls
from tt_engine.ai.providers import ChatResult, OpenAICompatible, Provider, ToolCall, to_anthropic
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import AIConfig, AIProviderConfig, Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig
from tt_engine.server import create_app

TOKEN = "t" * 40
H = {"X-TT-Token": TOKEN}


def engine():
    def factory(cfg):
        sim = SimBroker(auto_walk=False, history_minutes=2000, seed=3)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        return InProcessWorker(sim)

    s = Settings(accounts=[AccountConfig(id="paper", name="Paper", platform="sim")],
                 ai=AIConfig(providers=[AIProviderConfig(id="fake", model="m")], default_provider="fake"))
    return Engine(s, Store(":memory:"), factory)


@pytest.fixture()
def client():
    eng = engine()
    app = create_app(eng, TOKEN, start_engine=False)
    asyncio.run(eng.start(poll=False))
    with TestClient(app) as c:
        c.engine = eng
        yield c


def test_token_is_required(client):
    assert client.get("/accounts").status_code == 401
    assert client.get("/accounts", headers=H).status_code == 200


def test_manual_order_and_ai_source_refused(client):
    body = {"client_order_id": "ui-00000001", "account_id": "paper", "symbol": "XAUUSD", "side": "buy",
            "risk_pct": 0.5, "sl": 2645.2}
    r = client.post("/orders", json=body, headers=H).json()
    assert r["ok"], r
    body2 = dict(body, client_order_id="ui-00000002", source="ai_proposal", proposal_id="x")
    assert client.post("/orders", json=body2, headers=H).status_code == 400


def test_bars_endpoint(client):
    bars = client.get("/bars", params={"account_id": "paper", "symbol": "XAUUSD", "timeframe": "15", "limit": 50},
                      headers=H).json()
    assert len(bars) == 50 and bars[0]["time"] < bars[-1]["time"]


class ScriptedProvider(Provider):
    def __init__(self, script):
        self.script = list(script)
        self.seen = []

    async def chat(self, messages, tools):
        self.seen.append(messages)
        return self.script.pop(0)


def test_agent_proposes_but_never_places_then_accept_places(client):
    eng = client.engine
    prov = ScriptedProvider([
        ChatResult(tool_calls=[ToolCall(id="c1", name="analyze", arguments={"symbol": "XAUUSD", "timeframe": "15", "kind": "structure"})]),
        ChatResult(tool_calls=[ToolCall(id="c2", name="propose_trade", arguments={
            "symbol": "XAUUSD", "side": "buy", "order_type": "market", "sl": 2645.2, "tp": 2660.2, "rationale": "test"})]),
        ChatResult(text="প্রস্তাব কার্ড দেখানো হলো।"),
    ])
    agent = Agent(eng, eng.settings.ai, eng.settings.ai.providers[0], provider=prov, account_id="paper")

    async def go():
        return [ev async for ev in agent.ask("gold দেখো")]

    events = asyncio.run(go())
    assert events[-1]["type"] == "done"
    assert eng.rt("paper").positions == []  # nothing was sent
    props = client.get("/proposals", headers=H).json()
    assert len(props) == 1 and props[0]["body"]["decision"]["allowed"]
    pid = props[0]["id"]
    r = client.post(f"/proposals/{pid}/accept", headers=H).json()
    assert r["ok"], r
    assert len(eng.rt("paper").positions) == 1
    assert client.post(f"/proposals/{pid}/accept", headers=H).status_code == 409  # one click = one order
    audit = eng.store.query("SELECT kind, name FROM ai_calls")
    assert ("tool", "propose_trade") in [(a["kind"], a["name"]) for a in audit]


def test_text_tool_protocol():
    calls = parse_text_tool_calls('ok\n```tool\n{"name": "get_quote", "args": {"symbol": "XAUUSD"}}\n```')
    assert calls[0].name == "get_quote" and calls[0].arguments == {"symbol": "XAUUSD"}
    assert parse_text_tool_calls("no tools here") == []


def test_anthropic_conversion_merges_tool_results():
    msgs = [{"role": "system", "content": "sys"}, {"role": "user", "content": "hi"},
            {"role": "assistant", "content": None, "tool_calls": [
                {"id": "a", "type": "function", "function": {"name": "x", "arguments": "{}"}},
                {"id": "b", "type": "function", "function": {"name": "y", "arguments": "{\"k\":1}"}}]},
            {"role": "tool", "tool_call_id": "a", "content": "1"}, {"role": "tool", "tool_call_id": "b", "content": "2"}]
    system, out = to_anthropic(msgs)
    assert system == "sys"
    assert out[1]["content"][1]["input"] == {"k": 1}
    assert [b["tool_use_id"] for b in out[2]["content"]] == ["a", "b"]


def test_openai_compatible_custom_base_url_and_tool_parsing():
    seen = {}

    def handler(request: httpx.Request):
        seen["url"] = str(request.url)
        seen["auth"] = request.headers.get("authorization")
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, json={"choices": [{"finish_reason": "tool_calls", "message": {"content": None, "tool_calls": [
            {"id": "z", "type": "function", "function": {"name": "get_quote", "arguments": "{\"symbol\":\"EURUSD\"}"}}]}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5}})

    cfg = AIProviderConfig(id="proxy", base_url="http://127.0.0.1:8080/v1/", model="my-model")
    p = OpenAICompatible(cfg, api_key="k", client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    res = asyncio.run(p.chat([{"role": "user", "content": "q"}], [{"name": "get_quote", "parameters": {}}]))
    assert seen["url"] == "http://127.0.0.1:8080/v1/chat/completions" and seen["auth"] == "Bearer k"
    assert seen["body"]["model"] == "my-model"
    assert res.tool_calls[0].arguments == {"symbol": "EURUSD"} and res.tokens_in == 10


def test_account_risk_rules_change_live_but_never_above_the_ceiling(client):
    hdr = {"X-TT-Token": TOKEN}
    ok = client.put("/settings/accounts/paper/risk", headers=hdr, json={
        "risk_per_trade_pct": 0.5, "daily_loss_pct": 3, "max_dd_pct": 10, "max_open_risk_pct": 2,
        "max_losses_in_row": 3, "pause_minutes": 90, "symbol_cooldown_minutes": 15})
    assert ok.status_code == 200, ok.text
    acc = client.get("/accounts", headers=hdr).json()[0]
    assert acc["risk"]["max_losses_in_row"] == 3 and acc["risk"]["risk_per_trade_pct"] == 0.5
    assert client.engine.rt("paper").cfg.risk.symbol_cooldown_minutes == 15
    looser = client.put("/settings/accounts/paper/risk", headers=hdr, json={"risk_per_trade_pct": 2})
    assert looser.status_code == 400
    assert client.put("/settings/accounts/nope/risk", headers=hdr, json={}).status_code == 404


def test_optimize_and_montecarlo_routes(client):
    import time as _t
    now = int(_t.time() * 1000)
    base = {"long": {"left": {"src": "close"}, "op": "crosses_above", "right": {"ind": "ema", "len": 20}},
            "short": {"left": {"src": "close"}, "op": "crosses_below", "right": {"ind": "ema", "len": 20}},
            "stop": {"atr": 1.5}, "target": {"r": 2}, "magnifier": False}
    r = client.post("/backtest/optimize", headers=H, json={
        "account_id": "paper", "symbol": "XAUUSD", "timeframe": "15", "from_ms": now - 20 * 86_400_000, "to_ms": now,
        "strategy": base, "optimize": {"params": [{"path": "target.r", "values": [1, 2]}], "min_trades": 1}})
    assert r.status_code == 200, r.text
    assert len(r.json()["rows"]) == 2
    bad = client.post("/backtest/optimize", headers=H, json={
        "account_id": "paper", "symbol": "XAUUSD", "from_ms": now - 86_400_000, "to_ms": now,
        "strategy": {"stop": {"atr": 1}}, "optimize": {"params": [{"path": "target.r", "values": [1]}]}})
    assert bad.status_code in (400, 422)
    mc = client.post("/backtest/montecarlo", headers=H, json={"pnls": [10, -5, 20, -8, 3, -2, 7], "runs": 200, "seed": 1})
    assert mc.status_code == 200 and "max_dd_pct" in mc.json()
    assert client.post("/backtest/montecarlo", headers=H, json={"pnls": [1]}).status_code == 422


def test_journal_import_calendar_breakdown_playbooks(client):
    import base64
    from tests.test_statement import REPORT
    r = client.post("/journal/import", headers=H, json={"label": "Exness 99", "content_b64": base64.b64encode(REPORT.encode("utf-16")).decode()})
    assert r.status_code == 200 and r.json()["added"] == 2, r.text
    src = client.get("/journal/sources", headers=H).json()
    assert {"id": "import:Exness-99", "trades": 2, "imported": True} in src
    q = {"account_id": "import:Exness-99", "from_ms": 0, "to_ms": 10**14, "tz_min": 360}
    assert len(client.get("/journal/calendar", headers=H, params=q).json()["days"]) == 2
    assert "setup" in client.get("/journal/breakdown", headers=H, params=q).json()
    assert client.put("/journal/playbooks", headers=H, json=[{"name": "London breakout", "rules": ["HTF trend agrees", "SL beyond range"]}]).status_code == 200
    assert client.get("/journal/playbooks", headers=H).json()[0]["rules"][1] == "SL beyond range"
    assert client.post("/journal/import", headers=H, json={"label": "x", "content_b64": base64.b64encode(b"hello").decode()}).status_code == 400
    ok = client.put("/journal/import:Exness-99/1001", headers=H, json={"strategy": "London breakout", "checklist": [0, 1], "plan_followed": 1})
    assert ok.status_code == 200
    t = [x for x in client.get("/journal/trades", headers=H, params={"account_id": "import:Exness-99"}).json()["trades"] if x["position_id"] == 1001][0]
    assert t["checklist"] == "[0, 1]" and t["strategy"] == "London breakout"
