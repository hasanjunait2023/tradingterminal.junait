"""Regression tests for the security and money-safety review of the pending-move / brackets / accounts-live /
AI-provider presets / desktop-quit round."""
import asyncio
import sys
import time

import pytest

from tt_engine import remote
from tt_engine.ai import cli_support as cs
from tt_engine.ai import presets as ps
from tt_engine.ai import providers as pv
from tt_engine.config import AIProviderConfig

from test_remote import RFC_SECRET, make_gateway


# ----- /engine/shutdown: the phone gateway never passes a control token on ----------------------------------------
def test_gateway_drops_a_client_control_token(tmp_path):
    gw, _, _ = make_gateway(tmp_path)
    scope = {"type": "http", "path": "/api/engine/shutdown",
             "headers": [(b"x-tt-control", b"guess"), (b"X-TT-Control", b"guess2")]}
    inner = gw._inner_scope(scope, "/engine/shutdown")
    assert not [v for k, v in inner["headers"] if k.lower() == b"x-tt-control"]


def test_phone_cannot_reach_shutdown_even_with_remote_trading(tmp_path):
    from starlette.testclient import TestClient

    gw, seen, _ = make_gateway(tmp_path, allow_trading=True)
    c = TestClient(gw, base_url="https://pc.example.ts.net")
    hdr = {"X-TT-Remote": "1", "Origin": "https://pc.example.ts.net"}
    did = c.post("/auth/login", json={"code": remote.totp(RFC_SECRET, int(time.time() // 30))}, headers=hdr).json()["device_id"]
    gw.devices.approve(did)
    n = len(seen)
    for path in ("/api/engine/shutdown", "/api/engine/shutdown/"):
        r = c.post(path, headers={**hdr, "X-TT-Control": "x"})
        assert r.status_code == 403, path
    assert len(seen) == n  # never forwarded to the engine


# ----- CLI providers: a model name can't smuggle an option onto the command line ----------------------------------
@pytest.mark.parametrize("model", ["--dangerously-skip-permissions", "-p", "--yolo", "-c", "--sandbox"])
def test_cli_model_name_starting_with_a_dash_is_refused(model):
    for kind in cs.CLI_KINDS:
        with pytest.raises(ValueError):
            cs.build_argv(kind, [cs.EXE[kind]], model, aux_dir="/tmp/x")
    for pid in ("claude-code", "codex", "openai"):
        with pytest.raises(ValueError):
            ps.build_config(ps.get(pid), "p1", model=model)


def test_normal_model_names_still_pass():
    for m in ("claude-opus-5-6", "gpt-5.2", "gemini-3.8-flash", "qwen3:8b", "auto:fast", "meta-llama/llama-4", "_x"):
        assert cs.MODEL_RE.match(m) and ps.MODEL_RE.match(m), m
    for p in ps.PRESETS:  # every preset model is still accepted
        for mc in p.models:
            assert ps.MODEL_RE.match(mc.id), (p.id, mc.id)


# ----- a server on this PC is never called through a proxy ------------------------------------------------------
def test_loopback_provider_ignores_proxy_settings(monkeypatch):
    seen = []

    class FakeClient:
        def __init__(self, **kw):
            seen.append(kw)

        async def post(self, url, headers=None, json=None):
            import httpx
            return httpx.Response(200, json={"choices": [{"message": {"content": "OK"}}]}, request=httpx.Request("POST", url))

        async def aclose(self):
            pass

    monkeypatch.setattr(pv.httpx, "AsyncClient", FakeClient)
    for url, trust in (("http://127.0.0.1:31415/v1", False), ("http://localhost:11434/v1", False),
                       ("https://api.openai.com/v1", True)):
        cfg = AIProviderConfig(id="t", base_url=url, model="m")
        asyncio.run(pv.OpenAICompatible(cfg, api_key="freellmapi-secretkey").chat([{"role": "user", "content": "hi"}], []))
        assert seen[-1]["trust_env"] is trust, url


# ----- a cancelled CLI chat kills the CLI instead of leaving it running -------------------------------------------
def test_cancelled_cli_chat_kills_the_process(monkeypatch):
    procs = []
    real = asyncio.create_subprocess_exec

    async def spy(*a, **kw):
        p = await real(*a, **kw)
        procs.append(p)
        return p

    monkeypatch.setattr(pv.asyncio, "create_subprocess_exec", spy)
    cfg = AIProviderConfig(id="slow", kind="cli", command=f"{sys.executable} -c \"import time; time.sleep(60)\"",
                           timeout_s=120)

    async def run():
        t = asyncio.create_task(pv.CLIProvider(cfg, "").chat([{"role": "user", "content": "hi"}], []))
        for _ in range(100):
            if procs:
                break
            await asyncio.sleep(0.05)
        await asyncio.sleep(0.2)
        t.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t
        return procs[0]

    p = asyncio.run(run())
    assert p.returncode is not None  # killed and reaped, not left running


# ----- a bracket link that can't be attached right now never stops managing the account's other positions --------
def test_failing_bracket_attach_does_not_stop_trailing_on_other_positions():
    from tt_engine.brokers.base import BrokerError
    from tt_engine.models import OrderRequest, Side
    from tt_engine.trade_manager import ManageRules

    from test_brackets import engine_on, link, make_tpl, new_sim, order, pos_of, step

    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        r1 = await eng.place(OrderRequest(client_order_id="plain-0001", account_id="a", symbol="XAUUSD", side=Side.BUY,
                                          risk_pct=1.0, sl=2645.20))
        t1 = r1["result"]["position_ticket"]
        await eng.manager.set_rules("a", t1, ManageRules.model_validate({"trailing": {"mode": "pips", "distance_pips": 30}}))
        tid = make_tpl(eng)
        assert (await eng.place(order("brk-fail-0001", tid)))["ok"]

        async def broken(*_a, **_k):
            raise BrokerError("terminal busy")
        eng.manager._set_rules_unlocked = broken  # attaching the template fails with a broker error, every pass
        sim.set_price("XAUUSD", 2656.00, 2656.20)
        await step(eng, 2)
        assert pos_of(eng, t1).sl == pytest.approx(2653.0)  # the other position's trail still moved
        assert link(eng, "brk-fail-0001")["status"] == "waiting"  # retried on a later pass, not given up
    asyncio.run(go())


def test_route_model_override_starting_with_a_dash_is_refused():
    from tt_engine.ai import model_routes as mr

    assert not mr.MODEL_RE.match("--dangerously-skip-permissions")
    assert mr.MODEL_RE.match("claude-opus-5-6") and mr.MODEL_RE.match("~openai/gpt-sol-latest")
