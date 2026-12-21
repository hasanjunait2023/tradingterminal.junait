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
