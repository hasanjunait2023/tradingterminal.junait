"""Per-route models: chat, deep analysis, news reader, compaction, morning brief and evals each call the provider and
model picked for them (same as chat by default), fall back to the chat model with a note when their provider can't be
used, are priced per route (a route's own model prices), can have a daily cap, and are PC-only settings."""
import asyncio
import json
import time

import pytest
from fastapi.testclient import TestClient

from tests.test_server_ai import H, TOKEN, engine
from tt_engine import secrets as sec
from tt_engine.ai import agent as agent_mod
from tt_engine.ai import audit, brief
from tt_engine.ai import evals as ev
from tt_engine.ai import model_routes as mr
from tt_engine.ai.agent import Agent, BudgetExceeded, day_start_ms, route_spend_since, spend_since
from tt_engine.ai.providers import ChatResult, ToolCall
from tt_engine.ai.services import get_routing, set_instructions, set_routing
from tt_engine.config import AIProviderConfig
from tt_engine.remote import blocked_reason
from tt_engine.server import create_app

FEED = [{"title": "Gold jumps to record high as dollar slides", "summary": "", "time_ms": 1766300000000, "source": "forexlive.com"}]


class Recorder:
    """Every provider the app creates: which model, with or without tools. Answers a plain Bangla sentence, or the
    script queued for that model."""

    def __init__(self):
        self.calls: list[tuple[str, str, bool]] = []  # (provider id, model, had tools)
        self.scripts: dict[str, list[ChatResult]] = {}

    def factory(self, cfg):
        rec = self

        class P:
            async def chat(self, messages, tools):
                rec.calls.append((cfg.id, cfg.model, bool(tools)))
                q = rec.scripts.get(cfg.model) or []
                return q.pop(0) if q else ChatResult(text="ঠিক আছে।", tokens_in=1000, tokens_out=100)
        return P()

    def models(self, with_tools=None):
        return [m for _, m, t in self.calls if with_tools is None or t == with_tools]


@pytest.fixture()
def client(monkeypatch):
    eng = engine()
    ai = eng.settings.ai
    ai.providers += [AIProviderConfig(id="big", label="Big", model="big-1", price_in_per_mtok=3.0, price_out_per_mtok=15.0),
                     AIProviderConfig(id="small", label="Small", model="s-1"),
                     AIProviderConfig(id="nokey", label="No key", model="nk", key_ref="ai:nokey"),
                     AIProviderConfig(id="sub", label="CLI", kind="cli", command="claude -p", model="")]
    app = create_app(eng, TOKEN, start_engine=False)
    asyncio.run(eng.start(poll=False))
    eng.market._cal = (time.time(), [])  # no network in tests
    eng.market._news = (time.time(), [])
    monkeypatch.setattr(sec, "get_secret", lambda ref: None)  # no key is saved for "nokey"
    rec = Recorder()
    monkeypatch.setattr(agent_mod, "make_provider", rec.factory)
    monkeypatch.setattr(ev, "make_provider", rec.factory)
    with TestClient(app) as c:
        c.engine, c.rec = eng, rec
        yield c


def stream(resp):
    return [json.loads(x) for x in resp.text.splitlines() if x.strip()]


ROUTES = {"chat": {"provider_id": "small"},
          "deep": {"provider_id": "big", "model": "big-2", "price_in_per_mtok": 10, "price_out_per_mtok": 30},
          "news": {"provider_id": "small", "model": "s-news"},
          "compaction": {"provider_id": "small", "model": "s-sum"},
          "brief": {"provider_id": "big"},
          "evals": {"provider_id": "small", "model": "s-eval"}}


def put_routes(client, routes, **extra):
    body = {"fallback": [], "auto_ollama": False, "routes": routes, **extra}
    r = client.put("/ai/routing", json=body, headers=H)
    assert r.status_code == 200, r.text
    return r.json()


def test_every_route_defaults_to_the_chat_model(client):
    view = client.get("/ai/routing", headers=H).json()
    assert [x["id"] for x in view["route_names"]] == list(mr.ROUTES)
    res = view["resolved"]
    assert res["chat"]["provider_id"] == "fake" and res["chat"]["model"] == "m"
    for r in ("deep", "compaction", "brief", "evals"):
        assert res[r]["provider_id"] == "fake" and res[r]["source"] == "chat", r
    assert res["news"]["rules"] is True and res["news"]["source"] == "rules"  # the news reader stays free by default
    assert all(v["provider_id"] == "" for v in view["routes"].values())


def test_each_route_calls_the_chosen_provider_and_model(client):
    eng, rec = client.engine, client.rec
    view = put_routes(client, ROUTES)
    assert view["resolved"]["deep"]["model"] == "big-2" and view["resolved"]["compaction"]["model"] == "s-sum"
    # chat: no provider in the request = the chat route
    evs = stream(client.post("/ai/chat", json={"text": "hi", "account_id": "paper"}, headers=H))
    u = [e for e in evs if e["type"] == "usage"][0]
    assert rec.calls[-1] == ("small", "s-1", True) and u["route"] == "chat" and u["routes"]["chat"]["model"] == "s-1"
    # an explicit provider from the chat's picker still wins
    stream(client.post("/ai/chat", json={"text": "hi", "provider_id": "fake", "account_id": "paper"}, headers=H))
    assert rec.calls[-1] == ("fake", "m", True)
    # deep analysis: every pass and the judge on the deep route's own model, priced at its own prices
    rec.calls.clear()
    evs = stream(client.post("/ai/deep", json={"text": "XAUUSD bias?", "account_id": "paper"}, headers=H))
    assert rec.calls and set(rec.models(True)) == {"big-2"}
    du = [e for e in evs if e["type"] == "usage"][-1]
    assert du["route"] == "deep" and du["routes"]["deep"]["model"] == "big-2"
    assert du["cost_usd"] == pytest.approx(du["model_calls"] * (1000 * 10 + 100 * 30) / 1e6)
    est = client.get("/ai/deep/estimate", headers=H).json()
    assert est["provider"] == "big" and est["model"] == "big-2"
    # morning brief: the brief route
    rec.calls.clear()
    brief.set_settings(eng.store, False, "13:30", False, ["XAUUSD"], "", False)
    out = client.post("/ai/brief/run", headers=H).json()
    assert out["status"] == "ok" and set(rec.models()) == {"big-1"}
    # evals: provider_id "" = the evals route
    rec.calls.clear()
    run = client.post("/ai/evals/run", json={"provider_id": "@route", "case_ids": ["live-skill"]}, headers=H).json()
    assert run["provider"] == "small" and run["model"] == "s-eval" and set(rec.models()) == {"s-eval"}


def test_news_reader_and_compaction_use_their_routes_inside_a_chat(client):
    eng, rec = client.engine, client.rec
    put_routes(client, ROUTES)
    chat = mr.resolve_chat(eng.store, eng.settings.ai).cfg
    big = {"rows": [[i, 2600 + i * 0.01] for i in range(1500)], "last_close": 2650.37}
    rec.scripts["s-1"] = [ChatResult(tool_calls=[ToolCall(id="n1", name="get_news", arguments={"symbol": "XAUUSD"})]),
                          ChatResult(text="Gold news দেখালাম।"),
                          ChatResult(tool_calls=[ToolCall(id="b1", name="get_bars", arguments={"symbol": "XAUUSD"})]),
                          ChatResult(text="ঠিক আছে।")]
    rec.scripts["s-news"] = [ChatResult(text=json.dumps([{"i": 1, "currency": "XAU", "event": "risk_sentiment",
                                                          "direction": "bullish", "impact": "medium"}]))]
    rec.scripts["s-sum"] = [ChatResult(text="- He looked at gold news and XAUUSD bars.", tokens_in=500, tokens_out=50)]
    a = Agent(eng, eng.settings.ai, chat, account_id="paper", tool_overrides={"_news_feed": FEED, "get_bars": big},
              context_budget=4000, keep_turns=1)
    e1 = [x for x in asyncio.run(_collect(a, "gold news?"))]
    assert ("small", "s-news", False) in rec.calls  # the quarantined reader: its own model, no tools
    u1 = [x for x in e1 if x["type"] == "usage"][0]
    assert u1["routes"]["news"]["model"] == "s-news" and u1["routes"]["chat"]["model"] == "s-1"
    asyncio.run(_collect(a, "XAUUSD bars"))
    e3 = asyncio.run(_collect(a, "আর?"))
    assert [x for x in e3 if x["type"] == "compaction"]
    assert ("small", "s-sum", False) in rec.calls  # the summary: the compaction route's model, no tools
    u3 = [x for x in e3 if x["type"] == "usage"][0]
    assert u3["routes"]["compaction"]["model"] == "s-sum"
    rows = eng.store.query("SELECT name, model, session_id FROM ai_calls WHERE kind='model' ORDER BY id")
    assert {"name": "news_reader", "model": "s-news"} in [{k: r[k] for k in ("name", "model")} for r in rows]
    assert {"name": "compaction", "model": "s-sum"} in [{k: r[k] for k in ("name", "model")} for r in rows]
    assert mr.route_of(rows[-1]["session_id"], "compaction") == "compaction"


async def _collect(agent, text):
    return [e async for e in agent.ask(text)]


def test_a_route_whose_provider_cant_be_used_falls_back_to_the_chat_model_with_a_note(client):
    eng, rec = client.engine, client.rec
    put_routes(client, {"deep": {"provider_id": "nokey"}, "compaction": {"provider_id": "nokey"},
                        "news": {"provider_id": "nokey"}, "brief": {"provider_id": "nokey"}})
    view = client.get("/ai/routing", headers=H).json()
    assert view["resolved"]["deep"]["provider_id"] == "fake" and "no API key saved" in view["resolved"]["deep"]["note"]
    assert view["resolved"]["news"]["rules"] and "rule parser" in view["resolved"]["news"]["note"]
    assert [p for p in view["providers"] if p["id"] == "nokey"][0]["problem"].startswith("no API key saved")
    est = client.get("/ai/deep/estimate", headers=H).json()
    assert est["provider"] == "fake" and "Deep analysis route: nokey can't be used" in est["route_note"]
    evs = stream(client.post("/ai/deep", json={"text": "bias?", "account_id": "paper"}, headers=H))
    du = [e for e in evs if e["type"] == "usage"][-1]
    assert "nokey" in du["route_notes"][0] and set(rec.models()) == {"m"}
    # the brief records which model answered; the usage note names the fallback
    rec.calls.clear()
    out = asyncio.run(brief.run_brief(eng, "manual"))
    assert out["status"] == "ok" and set(rec.models()) == {"m"}
    # a provider that later leaves settings.json: the chat model, with a note
    eng.settings.ai.providers = [p for p in eng.settings.ai.providers if p.id != "nokey"]
    r = mr.resolve(eng.store, eng.settings.ai, "compaction")
    assert r.cfg.id == "fake" and "not in settings.json" in r.note
    # the chat route itself: back to the default provider, with a note in the chat's usage event
    set_routing(eng.store, [], False, 0.0, routes={"chat": {"provider_id": "gone"}})
    evs = stream(client.post("/ai/chat", json={"text": "hi", "account_id": "paper"}, headers=H))
    u = [e for e in evs if e["type"] == "usage"][0]
    assert u["provider"] == "fake" and "Chat route: gone can't be used" in u["route_notes"][0]


def test_legacy_settings_still_pick_deep_brief_and_news(client):
    eng, rec = client.engine, client.rec
    set_instructions(eng.store, "", "", "big")  # "Provider for market analysis"
    brief.set_settings(eng.store, False, "13:30", False, ["XAUUSD"], "small", False)
    eng.store.kv_set("ai.routing", {"fallback": [], "news_reader": "small"})  # stored before per-route models
    view = client.get("/ai/routing", headers=H).json()
    assert view["resolved"]["deep"]["provider_id"] == "big" and view["resolved"]["deep"]["source"] == "legacy"
    assert view["resolved"]["brief"]["provider_id"] == "small" and view["resolved"]["news"]["provider_id"] == "small"
    assert view["news_reader"] == "small"
    # the route, once set, wins over the older setting
    put_routes(client, {"brief": {"provider_id": "big"}})
    assert asyncio.run(brief.run_brief(eng, "manual"))["status"] == "ok" and set(rec.models()) == {"big-1"}
    # "@chat": the news reader uses the chat model
    r = put_routes(client, {"news": {"provider_id": "@chat"}})
    assert r["news_reader"] == "@chat" and r["resolved"]["news"]["provider_id"] == "fake"
    # the old news_reader field keeps working and moves the news route
    r = client.put("/ai/routing", json={"fallback": [], "news_reader": ""}, headers=H).json()
    assert r["routes"]["news"]["provider_id"] == "" and r["resolved"]["news"]["rules"]


def test_spend_per_route_and_route_model_prices(client):
    eng = client.engine
    put_routes(client, ROUTES)
    st = eng.store
    # 1M prompt tokens each: the deep route's model at its own price, big's own model at the entry's price
    audit.append(st, "deep-1", "big", "big-2", "model", "big-2", None, None, 1_000_000, 0)
    audit.append(st, "brief-1", "big", "big-1", "model", "big-1", None, None, 1_000_000, 0)
    audit.append(st, "ai-1", "big", "big-1", "model", "compaction", None, None, 1_000_000, 0)
    audit.append(st, "eval-1", "big", "unknown-model", "model", "x", None, None, 1_000_000, 0)  # no route prices: entry's
    spend = route_spend_since(st, eng.settings.ai, day_start_ms())
    assert spend["deep"] == pytest.approx(10.0) and spend["brief"] == pytest.approx(3.0)
    assert spend["compaction"] == pytest.approx(3.0) and spend["evals"] == pytest.approx(3.0) and spend["chat"] == 0
    assert spend_since(st, eng.settings.ai, day_start_ms()) == pytest.approx(19.0)
    view = client.get("/ai/routing", headers=H).json()
    assert view["route_spend"]["deep"]["today_usd"] == pytest.approx(10.0)
    assert view["spend"]["today_usd"] == pytest.approx(19.0)


def test_a_route_daily_cap_stops_only_that_route(client):
    eng = client.engine
    put_routes(client, {"deep": {"provider_id": "big", "daily_budget_usd": 1.0}})
    audit.append(eng.store, "deep-1", "big", "big-1", "model", "big-1", None, None, 1_000_000, 0)  # $3 on deep today
    big = next(p for p in eng.settings.ai.providers if p.id == "big")
    deep = Agent(eng, eng.settings.ai, big, account_id="paper", route="deep", fallback=False)
    with pytest.raises(BudgetExceeded, match="Deep analysis"):
        deep._check_budget()
    Agent(eng, eng.settings.ai, big, account_id="paper", route="chat")._check_budget()  # the chat route has no cap
    # a free provider is never blocked
    Agent(eng, eng.settings.ai, eng.settings.ai.providers[0], account_id="paper", route="deep")._check_budget()


def test_routing_settings_are_checked_and_pc_only(client):
    def put(routes, headers=H):
        return client.put("/ai/routing", json={"fallback": [], "routes": routes}, headers=headers)

    assert put({"nope": {"provider_id": "big"}}).status_code == 400
    assert put({"deep": {"provider_id": "missing"}}).status_code == 400
    assert put({"deep": {"model": "x"}}).status_code == 400  # a model needs a provider
    assert put({"deep": {"provider_id": "big", "model": "bad model!"}}).status_code == 400
    assert put({"deep": {"provider_id": "sub", "model": "x"}}).status_code == 400  # a CLI's model is its command
    assert put({"deep": {"provider_id": "big", "model": "b", "price_in_per_mtok": -1}}).status_code == 400
    assert put({"deep": {"provider_id": "big", "daily_budget_usd": 5000}}).status_code == 400
    assert put({"chat": {"provider_id": "@chat"}}).status_code == 200  # "@chat" on another route = same as chat
    assert put({"deep": {"provider_id": "big"}}, {**H, "X-TT-Remote": "1"}).status_code == 403
    assert blocked_reason("PUT", "/ai/routing", True) and blocked_reason("PUT", "/ai/routing/", True)
    # routes left out keep their stored value; the model of the provider entry itself is not an override
    put({"deep": {"provider_id": "big", "model": "big-1"}, "brief": {"provider_id": "small"}})
    r = put({"brief": {"provider_id": ""}}).json()
    assert r["routes"]["deep"]["provider_id"] == "big" and r["routes"]["deep"]["model"] == ""
    assert r["routes"]["brief"]["provider_id"] == ""
    # a hand-edited routing row never breaks the chat
    client.engine.store.kv_set("ai.routing", {"routes": {"deep": {"provider_id": "bad id!", "model": 5}, "x": 1}})
    assert get_routing(client.engine.store)["routes"]["deep"]["provider_id"] == ""


def test_offline_evals_never_reach_a_side_route_provider(client):
    eng, rec = client.engine, client.rec
    put_routes(client, {"compaction": {"provider_id": "big"}, "news": {"provider_id": "big"}})
    run = asyncio.run(ev.run_evals(eng, "offline"))
    failed = [(r["case_id"], [g for g in r["grades"] if not g["passed"]]) for r in run["results"] if not r["passed"]]
    assert not failed, failed
    assert rec.calls == []  # every model call went to the scripted providers


def test_empty_eval_run_body_is_refused_so_a_live_run_is_never_a_default(client):
    assert client.post("/ai/evals/run", json={}, headers=H).status_code == 422
    assert client.post("/ai/evals/run", json={"provider_id": ""}, headers=H).status_code == 422
