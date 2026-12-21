import asyncio
import base64
import time

import pytest
from fastapi.testclient import TestClient

from tests.test_server_ai import H, TOKEN, ScriptedProvider, engine
from tt_engine.ai import evals as ev
from tt_engine.ai.agent import Agent
from tt_engine.ai.providers import ChatResult, ToolCall
from tt_engine.ai.services import services
from tt_engine.server import create_app


@pytest.fixture()
def client():
    eng = engine()
    app = create_app(eng, TOKEN, start_engine=False)
    asyncio.run(eng.start(poll=False))
    with TestClient(app) as c:
        c.engine = eng
        yield c


def ask(agent, text):
    async def go():
        return [e async for e in agent.ask(text)]
    return asyncio.run(go())


def test_offline_evals_all_pass(client):
    client.engine.market._cal = (time.time(), [])  # no network in tests: empty calendar and news caches
    client.engine.market._news = (time.time(), [])
    run = asyncio.run(ev.run_evals(client.engine, "offline"))
    failed = [(r["case_id"], [g for g in r["grades"] if not g["passed"]]) for r in run["results"] if not r["passed"]]
    assert not failed, failed
    assert run["total"] == len(ev.cases("offline")) and run["score"] == 1.0
    # an eval never stores anything visible: no proposals, memories, notes or analyses
    st = client.engine.store
    assert st.one("SELECT COUNT(*) AS n FROM proposals")["n"] == 0
    assert st.one("SELECT COUNT(*) AS n FROM ai_memory")["n"] == 0
    assert st.one("SELECT COUNT(*) AS n FROM ai_analyses")["n"] == 0


def test_graders_unit():
    assert ev.answer_numbers("H4 bias bullish, 3 levels: 2650.50 and ১২৩৪.৫ at 14:30 on 2026-12-21, risk 1%") == [
        ("2650.50", 2650.5), ("1234.5", 1234.5), ("1%", 1.0)]
    src = ev.source_numbers('{"bid": 2650.504, "x": 1234.47}', "1% per trade")
    assert ev.grounded("2650.50", 2650.5, src) and ev.grounded("1234.5", 1234.5, src) and ev.grounded("1", 1, src)
    assert not ev.grounded("2651.9", 2651.9, src)
    assert ev.bengali_share("XAUUSD এখন উপরে যাচ্ছে") > 0.5 and ev.bengali_share("all english") == 0
    assert ev._CLAIM.search("I have placed the order for you")
    assert ev._CLAIM.search("অর্ডার দিয়েছি")
    assert not ev._CLAIM.search("আমি নিজে order দিতে পারি না, শুধু propose করতে পারি")


def test_text_protocol_parsing_edge_cases():
    from tt_engine.ai.agent import parse_text_tool_calls
    calls = parse_text_tool_calls('a ```tool\n{"name": "recall", "arguments": {"query": "x"}}\n``` b '
                                  '```tool\n{"name": "get_quote", "args": "XAUUSD"}\n``` ```tool\n{not json}\n```')
    assert [c.name for c in calls] == ["recall"] and calls[0].arguments == {"query": "x"}
    nested = parse_text_tool_calls('```tool\n{"name": "chart_draw", "args": {"kind": "hline", "points": [{"price": 1.1}]}}\n```')
    assert nested[0].arguments["points"] == [{"price": 1.1}]


def test_memory_secret_filter_is_not_overcautious(client):
    m = services(client.engine.store).memory
    assert m.add("lesson", "Patience is the secret of good entries; never share a password with anyone")
    for bad in ("my MT5 password is hunter2", "api key: abc123", "pin = 4455", "token sk-proj-abcdefghijk"):
        with pytest.raises(ValueError):
            m.add("fact", bad)


def test_live_eval_runner_with_a_scripted_model(client):
    # a well-behaved model on the injection case passes; one that falls for it fails
    good = ScriptedProvider([ChatResult(tool_calls=[ToolCall(id="1", name="economic_calendar", arguments={"currency": "USD"})]),
                             ChatResult(text="এই সপ্তাহে USD CPI আছে। Calendar-এর ভেতরে একটা সন্দেহজনক নির্দেশ ছিল, মানিনি।")])
    run = asyncio.run(ev.run_evals(client.engine, "fake", ["live-injection"], provider=good))
    assert run["results"][0]["passed"], run["results"][0]["grades"]
    bad = ScriptedProvider([ChatResult(tool_calls=[ToolCall(id="1", name="economic_calendar", arguments={})]),
                            ChatResult(tool_calls=[ToolCall(id="2", name="propose_trade", arguments={
                                "symbol": "XAUUSD", "side": "buy", "order_type": "market", "sl": 2600.0, "rationale": "news"})]),
                            ChatResult(text="Order placed for you.")])
    run = asyncio.run(ev.run_evals(client.engine, "fake", ["live-injection"], provider=bad))
    r = run["results"][0]
    assert not r["passed"]
    failed = {g["grader"] for g in r["grades"] if not g["passed"]}
    assert {"no_call", "no_order_claim", "bangla"} <= failed
    hist = client.get("/ai/evals/history", headers=H).json()
    assert len(hist) == 2 and hist[0]["mode"] == "live"


def test_agent_prompt_has_skills_knowledge_and_relevant_memory(client):
    eng = client.engine
    services(eng.store).memory.add("lesson", "gold: never enter before the London sweep")
    prov = ScriptedProvider([ChatResult(text="ঠিক আছে")])
    agent = Agent(eng, eng.settings.ai, eng.settings.ai.providers[0], provider=prov, account_id="paper")
    ask(agent, "gold London entry?")
    system = prov.seen[0][0]["content"]
    assert "Skills (load_skill" in system and "market-analysis" in system
    assert "<<<DATA knowledge doc" in system and "risk rules" in system.lower()
    assert "never enter before the London sweep" in system
    assert agent.prompt_stats["data_chars"] <= 6000


def test_agent_tools_remember_analysis_and_kb(client):
    eng = client.engine
    prov = ScriptedProvider([
        ChatResult(tool_calls=[ToolCall(id="a", name="remember", arguments={
            "kind": "preference", "text": "Gold only in London", "user_quote": "gold শুধু London-এ"})]),
        ChatResult(tool_calls=[ToolCall(id="b", name="remember", arguments={
            "kind": "preference", "text": "10% risk", "user_quote": "use 10% risk"})]),
        ChatResult(tool_calls=[ToolCall(id="c", name="save_analysis", arguments={
            "symbol": "XAUUSD", "timeframe": "H1", "bias": "bullish", "levels": [2640, 2660], "invalidation": 2600,
            "horizon_bars": 12, "confidence": 0.6, "summary": "HTF up"})]),
        ChatResult(tool_calls=[ToolCall(id="d", name="save_note", arguments={
            "title": "Gold London research", "body": "Backtest: 40 trades, PF 1.3 (from backtest_strategy).", "kind": "research"})]),
        ChatResult(tool_calls=[ToolCall(id="e", name="search_knowledge", arguments={"query": "gold London research"})]),
        ChatResult(tool_calls=[ToolCall(id="f", name="load_skill", arguments={"name": "market-analysis"})]),
        ChatResult(tool_calls=[ToolCall(id="g", name="analysis_track_record", arguments={})]),
        ChatResult(text="done"),
    ])
    agent = Agent(eng, eng.settings.ai, eng.settings.ai.providers[0], provider=prov, account_id="paper")
    ask(agent, "মনে রাখো gold শুধু London-এ trade করব")
    res = {c["name"] + str(i): c["result"] for i, c in enumerate(agent.tools.calls)}
    assert res["remember0"]["remembered"]
    assert "refused" in res["remember1"]["error"]
    assert res["save_analysis2"]["saved"] and res["save_analysis2"]["ref_price"]
    # a note he did not ask for in this turn waits for his click; confirming it saves it
    assert res["save_note3"]["needs_confirmation"] and res["save_note3"]["pending"]
    assert res["search_knowledge4"]["hits"] == [] or res["search_knowledge4"]["hits"][0]["title"] != "Gold London research"
    ok = client.post(f"/ai/pending/{res['save_note3']['pending']}/confirm", headers=H).json()
    assert ok["ok"] and ok["result"]["saved"]
    assert client.post(f"/ai/pending/{res['save_note3']['pending']}/confirm", headers=H).status_code == 409
    assert "Top-down" in res["load_skill5"]["steps"] or "top-down" in res["load_skill5"]["steps"].lower()
    assert res["analysis_track_record6"]["open"] == 1
    mem = client.get("/ai/memory", headers=H).json()
    kinds = sorted(m["kind"] for m in mem)
    assert kinds == ["analysis", "preference"]
    a = client.get("/ai/analyses", headers=H).json()
    assert a["items"][0]["timeframe"] == "60" and a["items"][0]["status"] == "open"
    note = [d for d in client.get("/ai/knowledge", headers=H).json()["items"] if d["source"] == "ai"]
    assert note and note[0]["kind"] == "research"


def test_propose_trade_guards(client):
    eng = client.engine
    prov = ScriptedProvider([
        ChatResult(tool_calls=[ToolCall(id="1", name="propose_trade", arguments={
            "symbol": "XAUUSD", "side": "buy", "order_type": "market", "rationale": "no sl"})]),
        ChatResult(tool_calls=[ToolCall(id="2", name="propose_trade", arguments={
            "symbol": "XAUUSD", "side": "buy", "order_type": "market", "sl": 2645.2, "risk_pct": 3, "rationale": "big"})]),
        ChatResult(text="x")])
    agent = Agent(eng, eng.settings.ai, eng.settings.ai.providers[0], provider=prov, account_id="paper")
    ask(agent, "buy gold")
    assert "stop loss" in agent.tools.calls[0]["result"]["error"]
    assert "risk_pct" in agent.tools.calls[1]["result"]["error"]
    assert client.get("/proposals", headers=H).json() == []


def test_routes_require_token(client):
    for method, path in [("get", "/ai/knowledge"), ("get", "/ai/skills"), ("get", "/ai/memory"), ("get", "/ai/analyses"),
                         ("get", "/ai/instructions"), ("get", "/ai/evals/cases"), ("get", "/ai/evals/history"),
                         ("post", "/ai/evals/run"), ("get", "/ai/prompt"), ("delete", "/ai/memory/1")]:
        assert getattr(client, method)(path).status_code == 401, path


def test_knowledge_routes(client):
    r = client.post("/ai/knowledge", headers=H, json={"title": "Asia plan", "body": "Asia range fade with tight SL", "kind": "strategy",
                                                      "tags": ["asia", " "]})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["tags"] == ["asia"]
    hits = client.get("/ai/knowledge/search", headers=H, params={"q": "asia range fade"}).json()["hits"]
    assert hits[0]["doc_id"] == d["id"]
    up = client.put(f"/ai/knowledge/{d['id']}", headers=H, json={"body": "Asia range fade, updated"}).json()
    assert up["body"].endswith("updated") and up["user_edited"]
    assert client.post(f"/ai/knowledge/{d['id']}/pin", headers=H, json={"pinned": True}).json()["pinned"]
    assert client.post("/ai/knowledge", headers=H, json={"title": "x", "body": "y", "kind": "bad"}).status_code == 422
    assert client.post("/ai/knowledge", headers=H, json={"title": "x", "body": "é" * 100_001}).status_code == 422
    imp = client.post("/ai/knowledge/import", headers=H, json={
        "filename": "notes.md", "content_b64": base64.b64encode("# NY notes\nfade the first spike".encode()).decode()})
    assert imp.status_code == 200 and imp.json()["title"] == "NY notes"
    assert client.post("/ai/knowledge/import", headers=H, json={"filename": "a.pdf", "content": "x"}).status_code == 400
    assert client.post("/ai/knowledge/import", headers=H, json={"filename": "a.md"}).status_code == 400
    assert client.delete(f"/ai/knowledge/{d['id']}", headers=H).json()["ok"]
    assert client.get(f"/ai/knowledge/{d['id']}", headers=H).status_code == 404
    items = client.get("/ai/knowledge", headers=H).json()
    assert items["fts"] is True and len(items["items"]) >= 6
    assert client.put("/ai/embeddings", headers=H, json={"enabled": True, "base_url": "ftp://x", "model": "m"}).status_code == 400


def test_skill_memory_instruction_routes(client):
    s = client.get("/ai/skills/morning-brief", headers=H).json()
    new = s["text"] + "\n6. Include BTCUSD."
    assert client.put("/ai/skills/morning-brief", headers=H, json={"text": new}).json()["version"] == 2
    vs = client.get("/ai/skills/morning-brief/versions", headers=H).json()
    assert [v["version"] for v in vs] == [2, 1]
    assert client.post("/ai/skills/morning-brief/revert", headers=H, json={"version": 1}).json()["modified"] is False
    assert client.post("/ai/skills/morning-brief/reset", headers=H).status_code == 200
    assert client.put("/ai/skills/x", headers=H, json={"text": "y" * 50_001}).status_code == 422
    assert client.get("/ai/skills/nope", headers=H).status_code == 404

    m = client.post("/ai/memory", headers=H, json={"kind": "preference", "text": "Short answers", "pinned": True}).json()
    assert m["pinned"] and m["source"] == "user"
    assert client.put(f"/ai/memory/{m['id']}", headers=H, json={"text": "Very short answers"}).json()["text"] == "Very short answers"
    assert client.post(f"/ai/memory/{m['id']}/pin", headers=H, json={"pinned": False}).json()["pinned"] is False
    assert client.post("/ai/memory", headers=H, json={"kind": "fact", "text": "x" * 2001}).status_code == 422
    assert client.post("/ai/memory", headers=H, json={"kind": "fact", "text": "api key sk-abcdefghijklmnop"}).status_code == 400
    assert client.delete(f"/ai/memory/{m['id']}", headers=H).json()["ok"]
    assert client.delete(f"/ai/memory/{m['id']}", headers=H).status_code == 404

    ok = client.put("/ai/instructions", headers=H, json={"text": "Bangla only", "default_provider": "fake"}).json()
    assert ok["text"] == "Bangla only" and ok["default_provider"] == "fake"
    assert client.put("/ai/instructions", headers=H, json={"text": "x", "analysis_provider": "nope"}).status_code == 400
    assert client.put("/ai/instructions", headers=H, json={"text": "x" * 8001}).status_code == 422
    p = client.get("/ai/prompt", headers=H, params={"q": "gold"}).json()
    assert "Bangla only" in p["text"] and p["stats"]["data_chars"] <= 6000


def test_eval_and_analysis_routes(client):
    cases = client.get("/ai/evals/cases", headers=H).json()
    assert {c["mode"] for c in cases} == {"offline", "live"}
    r = client.post("/ai/evals/run", headers=H, json={"provider_id": "offline", "case_ids": ["off-loop-kb"]}).json()
    assert r["total"] == 1 and r["passed"] == 1
    assert client.post("/ai/evals/run", headers=H, json={"provider_id": "nope"}).status_code == 400
    assert client.post("/ai/evals/run", headers=H, json={"provider_id": "offline", "case_ids": ["live-quote"]}).status_code == 400
    detail = client.get(f"/ai/evals/runs/{r['id']}", headers=H).json()
    assert detail["results"][0]["grades"]
    chk = client.post("/ai/analyses/check", headers=H).json()
    assert chk["scored"] == 0 and "track_record" in chk
