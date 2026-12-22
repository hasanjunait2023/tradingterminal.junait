"""Two more AI presets (checked 2026-12-22): FreeLLMAPI, a free-tier router on this PC (OpenAI-compatible, one
unified key, X-Routed-Via names the model that answered), and the Google Antigravity CLI (`agy`, Google sign-in,
headless with stream-json on stdin, every tool denied). Mock FreeLLMAPI server and a fake `agy` script; nothing
real is run."""
import asyncio
import json
import os
import stat
import sys

import httpx
import pytest

from tests.test_ai_presets import REMOTE, Failing, client  # noqa: F401 - the shared route fixture
from tests.test_server_ai import H, ScriptedProvider, engine
from tt_engine.ai import agent as agent_mod
from tt_engine.ai import cli_support as cs
from tt_engine.ai import model_routes as mr
from tt_engine.ai import presets as ps
from tt_engine.ai.agent import Agent
from tt_engine.ai.providers import ChatResult, CLIProvider, OpenAICompatible, ProviderError, clean_routed_via
from tt_engine.ai.services import set_routing
from tt_engine.config import AIProviderConfig

KEY = "freellmapi-test-unified-key-123"


# ----- FreeLLMAPI: the preset -----------------------------------------------------------------------------------
def test_freellmapi_preset_is_local_free_keyed_and_warned():
    p = ps.get("freellmapi")
    assert p.group == "router" and "router" in ps.GROUPS and ps.GROUP_LABELS["router"]
    assert p.kind == "openai_compatible" and p.url_mode == "local" and p.needs_key and not p.vision
    # the Windows desktop app (the recommended install) listens on 31415; Docker and a source run on 3001
    assert p.base_url == "http://127.0.0.1:31415/v1" and p.extra["alt_base_urls"] == ["http://127.0.0.1:3001/v1"]
    assert p.model == "auto" and [m.id for m in p.models] == ["auto", "auto:fast", "auto:smart"]
    assert all(m.price_in == 0 and m.price_out == 0 for m in p.models) and p.extra["free"] is True
    assert p.extra["key_prefix"] == "freellmapi-"
    assert set(p.extra["not_for_routes"]) == {"deep", "brief"}
    for k in ("warning_en", "warning_bn", "badge"):
        assert p.extra[k], k
    assert "personal experimentation" in p.extra["warning_en"].lower()
    assert any("\u0980" <= ch <= "\u09ff" for ch in p.extra["warning_bn"])
    assert any("Microsoft Store" in s for s in p.steps_en) and any("Microsoft Store" in s for s in p.steps_bn)
    assert p.install_url.startswith("https://") and p.extra["docs_url"] == "https://github.com/tashfeenahmed/freellmapi"


def test_freellmapi_entry_is_loopback_only_with_its_own_key_ref():
    p = ps.get("freellmapi")
    c = ps.build_config(p, "freellmapi")
    assert c.base_url == "http://127.0.0.1:31415/v1" and c.key_ref == "ai:freellmapi" and c.model == "auto"
    assert (c.price_in_per_mtok, c.price_out_per_mtok) == (0, 0) and agent_mod.is_free(c)
    assert ps.build_config(p, "f", base_url="http://localhost:3001/v1").base_url == "http://localhost:3001/v1"
    with pytest.raises(ValueError, match="this PC"):
        ps.build_config(p, "f", base_url="http://192.168.1.20:3001/v1")
    with pytest.raises(ValueError, match="this PC"):
        ps.build_config(p, "f", base_url="https://freellmapi.example.com/v1")
    assert ps.build_config(p, "f", model="auto:smart").model == "auto:smart"


def test_routed_via_is_read_and_cleaned():
    assert clean_routed_via("groq/llama-3.3-70b-versatile") == "groq/llama-3.3-70b-versatile"
    assert clean_routed_via("  google/gemini-2.5-flash ") == "google/gemini-2.5-flash"
    assert clean_routed_via("") == "" and clean_routed_via(None) == ""
    assert clean_routed_via("evil\r\nX-Other: 1") == ""  # never a header splice or markup
    assert clean_routed_via("<script>") == ""
    assert len(clean_routed_via("a/" + "b" * 500)) <= 120


# ----- FreeLLMAPI: a mock router ----------------------------------------------------------------------------------
def mock_router(seen: dict, status: int = 200, via: str = "groq/llama-3.3-70b-versatile", tool: bool = False):
    def handler(req: httpx.Request) -> httpx.Response:
        seen.setdefault("calls", []).append({"url": str(req.url), "auth": req.headers.get("authorization"),
                                             "body": json.loads(req.content or b"{}")})
        if req.headers.get("authorization") != f"Bearer {KEY}":
            return httpx.Response(401, json={"error": {"message": "Invalid API key", "type": "authentication_error"}})
        if status != 200:
            return httpx.Response(status, json={"error": {"message": f"upstream {status}", "code": "quota_exceeded"}},
                                  headers={"Retry-After": "30"})
        msg: dict = {"role": "assistant", "content": "OK"}
        if tool:
            msg = {"role": "assistant", "content": None, "tool_calls": [
                {"id": "c1", "type": "function", "function": {"name": "get_quote", "arguments": "{\"symbol\": \"XAUUSD\"}"}}]}
        return httpx.Response(200, json={"choices": [{"message": msg, "finish_reason": "stop"}],
                                         "usage": {"prompt_tokens": 12, "completion_tokens": 1}},
                              headers={"X-Routed-Via": via} if via else {})
    return handler


def test_openai_adapter_against_the_mock_router_records_the_served_model():
    seen: dict = {}
    c = ps.build_config(ps.get("freellmapi"), "freellmapi")
    prov = OpenAICompatible(c, api_key=KEY, client=httpx.AsyncClient(transport=httpx.MockTransport(mock_router(seen))))
    res = asyncio.run(prov.chat([{"role": "user", "content": "hi"}], []))
    assert res.text == "OK" and res.served_by == "groq/llama-3.3-70b-versatile" and res.tokens_in == 12
    call = seen["calls"][0]
    assert call["url"] == "http://127.0.0.1:31415/v1/chat/completions" and call["body"]["model"] == "auto"
    # tool calling goes through the router the OpenAI way
    seen2: dict = {}
    prov2 = OpenAICompatible(c, api_key=KEY, client=httpx.AsyncClient(transport=httpx.MockTransport(mock_router(seen2, tool=True))))
    tools = [{"name": "get_quote", "description": "q", "parameters": {"type": "object"}}]
    r2 = asyncio.run(prov2.chat([{"role": "user", "content": "gold?"}], tools))
    assert r2.tool_calls[0].name == "get_quote" and r2.tool_calls[0].arguments == {"symbol": "XAUUSD"}
    assert seen2["calls"][0]["body"]["tools"][0]["function"]["name"] == "get_quote"
    # no header: nothing recorded; a wrong key: bad_key
    prov3 = OpenAICompatible(c, api_key=KEY, client=httpx.AsyncClient(transport=httpx.MockTransport(mock_router({}, via=""))))
    assert asyncio.run(prov3.chat([{"role": "user", "content": "hi"}], [])).served_by == ""
    bad = OpenAICompatible(c, api_key="freellmapi-wrong-key", client=httpx.AsyncClient(transport=httpx.MockTransport(mock_router({}))))
    with pytest.raises(ProviderError) as e:
        asyncio.run(bad.chat([{"role": "user", "content": "hi"}], []))
    assert e.value.code == "bad_key"


@pytest.mark.parametrize("status,code", [(429, "rate_limit"), (503, "server_down"), (502, "server_down")])
def test_router_errors_get_codes(status, code):
    c = ps.build_config(ps.get("freellmapi"), "freellmapi")
    prov = OpenAICompatible(c, api_key=KEY, client=httpx.AsyncClient(transport=httpx.MockTransport(mock_router({}, status=status))))
    with pytest.raises(ProviderError) as e:
        asyncio.run(prov.chat([{"role": "user", "content": "hi"}], []))
    assert e.value.code == code


@pytest.mark.parametrize("status", [429, 503, 500])
def test_fallback_chain_moves_past_the_router_on_429_and_5xx(status):
    eng = engine()
    asyncio.run(eng.start(poll=False))
    fl = ps.build_config(ps.get("freellmapi"), "freellmapi")
    b = AIProviderConfig(id="b", label="B", model="mb")
    eng.settings.ai.providers = [fl, b]
    set_routing(eng.store, ["freellmapi", "b"], auto_ollama=False)
    client_ = httpx.AsyncClient(transport=httpx.MockTransport(mock_router({}, status=status)))
    made = {"freellmapi": OpenAICompatible(fl, api_key=KEY, client=client_), "b": ScriptedProvider([ChatResult(text="B answered")])}
    agent = Agent(eng, eng.settings.ai, fl, account_id="paper", grounding=False, provider_factory=lambda p: made[p.id])
    events = asyncio.run(_run(agent, "hi"))
    fb = [e for e in events if e["type"] == "fallback"]
    assert [(e["from"], e["to"]) for e in fb] == [("freellmapi", "b")]
    assert [e for e in events if e["type"] == "text"][-1]["text"] == "B answered"


def test_router_answer_carries_the_served_model_in_usage_and_audit():
    eng = engine()
    asyncio.run(eng.start(poll=False))
    fl = ps.build_config(ps.get("freellmapi"), "freellmapi")
    eng.settings.ai.providers = [fl]
    set_routing(eng.store, [], auto_ollama=False)
    prov = OpenAICompatible(fl, api_key=KEY, client=httpx.AsyncClient(transport=httpx.MockTransport(mock_router({}))))
    agent = Agent(eng, eng.settings.ai, fl, account_id="paper", grounding=False, provider=prov)
    events = asyncio.run(_run(agent, "hi"))
    usage = next(e for e in events if e["type"] == "usage")
    assert usage["served_by"] == [{"provider": "freellmapi", "label": fl.label, "via": "groq/llama-3.3-70b-versatile"}]
    assert usage["routes"]["chat"]["served_by"] == "groq/llama-3.3-70b-versatile"
    rows = eng.store.query("SELECT result FROM ai_calls WHERE kind='model' AND provider='freellmapi'")
    assert rows and json.loads(rows[-1]["result"])["served_by"] == "groq/llama-3.3-70b-versatile"


async def _run(agent, text):
    return [e async for e in agent.ask(text)]


def test_deep_and_brief_on_the_router_by_default_get_a_note_not_a_switch(monkeypatch):
    from tt_engine import secrets as sec
    monkeypatch.setattr(sec, "has_secret", lambda ref: True)  # the router's key is saved
    eng = engine()
    asyncio.run(eng.start(poll=False))
    fl = ps.build_config(ps.get("freellmapi"), "freellmapi")
    eng.settings.ai.providers = [fl]
    eng.settings.ai.default_provider = "freellmapi"
    for route in ("deep", "brief"):
        r = mr.resolve(eng.store, eng.settings.ai, route)
        assert r.cfg is not None and r.cfg.id == "freellmapi" and "not recommended" in r.note, route
    assert mr.resolve(eng.store, eng.settings.ai, "compaction").note == ""
    # when he picks it for the route himself, it is his choice: no note
    routes = mr.clean_routes({"deep": {"provider_id": "freellmapi"}})
    set_routing(eng.store, [], auto_ollama=False, routes=routes)
    assert mr.resolve(eng.store, eng.settings.ai, "deep").note == ""


# ----- FreeLLMAPI: detection and the routes -----------------------------------------------------------------------
def test_detect_finds_the_router_on_either_port_and_checks_a_saved_key():
    calls = []

    async def probe(url, key=None, timeout=1.0):
        calls.append((url, key))
        if "3001" in url:
            return 200 if key == KEY else 401
        return None  # 31415 not running

    fl = ps.build_config(ps.get("freellmapi"), "freellmapi", base_url="http://127.0.0.1:3001/v1")
    out = asyncio.run(ps.detect([fl], lambda ref: ref == "ai:freellmapi", find=lambda k: None,
                                probe=lambda url, timeout=1.0: _false(), get_secret=lambda ref: KEY, probe_key=probe))
    d = next(x for x in out if x["id"] == "freellmapi")["detected"]
    assert d == {"running": True, "url": "http://127.0.0.1:3001/v1", "key_ok": True}
    assert ("http://127.0.0.1:3001/v1", KEY) in calls and all(u.startswith("http://127.0.0.1:") for u, _ in calls)
    # no entry yet: the default ports are probed without a key; a 401 still means it is running
    out2 = asyncio.run(ps.detect([], lambda ref: False, find=lambda k: None, probe=lambda url, timeout=1.0: _false(),
                                 get_secret=lambda ref: None, probe_key=probe))
    d2 = next(x for x in out2 if x["id"] == "freellmapi")["detected"]
    assert d2 == {"running": True, "url": "http://127.0.0.1:3001/v1", "key_ok": None}
    # a refused key
    out3 = asyncio.run(ps.detect([fl], lambda ref: True, find=lambda k: None, probe=lambda url, timeout=1.0: _false(),
                                 get_secret=lambda ref: "freellmapi-old", probe_key=probe))
    assert next(x for x in out3 if x["id"] == "freellmapi")["detected"]["key_ok"] is False


async def _false():
    return False


def test_probe_with_key_never_leaves_this_pc():
    assert asyncio.run(ps.probe_router("http://192.168.1.5:3001/v1", KEY)) is None
    assert asyncio.run(ps.probe_router("https://example.com/v1", KEY)) is None
    assert asyncio.run(ps.probe_router("http://127.0.0.1:9/v1", KEY, timeout=0.3)) is None  # nothing listens


def test_router_routes_add_key_test_and_summary(client, monkeypatch):  # noqa: F811
    async def probe_key(url, key=None, timeout=1.0):
        return 200 if "31415" in url else None
    monkeypatch.setattr(ps, "probe_router", probe_key)
    r = client.get("/ai/presets", headers=H).json()
    assert [g["id"] for g in r["groups"]] == ["subscription", "api", "local", "router"]
    fl = next(p for p in r["presets"] if p["id"] == "freellmapi")
    assert fl["detected"]["running"] is True and fl["extra"]["warning_en"] and fl["group_label"]
    add = client.post("/ai/providers", json={"preset_id": "freellmapi", "add_to_fallback": True}, headers=H)
    assert add.status_code == 200, add.text
    s = add.json()["provider"]
    assert s["id"] == "freellmapi" and s["needs_key"] and s["has_key"] is False and s["free"] and not s["unpriced_api"]
    assert client.post("/ai/providers", json={"preset_id": "freellmapi", "base_url": "http://10.0.0.2:3001/v1"},
                       headers=H).status_code == 400
    assert client.post("/ai/providers/freellmapi/key", json={"value": KEY}, headers=H).json()["has_key"] is True
    assert client.keys.d["ai:freellmapi"] == KEY and KEY not in client.sf.read_text()

    def factory(cfg):
        assert cfg.id == "freellmapi"
        return ScriptedProvider([ChatResult(text="OK", tokens_in=9, tokens_out=1, served_by="cerebras/qwen-3-32b")])
    monkeypatch.setattr(agent_mod, "make_provider", factory)
    t = client.post("/ai/providers/freellmapi/test", headers=H).json()
    assert t["ok"] and t["served_by"] == "cerebras/qwen-3-32b" and "cerebras/qwen-3-32b" in t["en"]
    assert "cerebras/qwen-3-32b" in t["bn"] and t["cost_usd"] == 0
    # a down router: the explanation says to open the app or start Docker, in both languages
    monkeypatch.setattr(agent_mod, "make_provider", lambda cfg: Failing(ProviderError("cannot reach http://127.0.0.1:31415/v1: ConnectError", code="server_down")))
    down = client.post("/ai/providers/freellmapi/test", headers=H).json()
    assert down["code"] == "server_down" and "FreeLLMAPI" in down["en"] and "Docker" in down["en"]
    assert any("\u0980" <= ch <= "\u09ff" for ch in down["bn"])
    assert client.post("/ai/providers/freellmapi/test", headers=REMOTE).status_code == 403


# ----- Antigravity CLI: the preset and its command line -----------------------------------------------------------
def test_antigravity_preset_and_the_gemini_hint():
    p = ps.get("antigravity-cli")
    assert p.group == "subscription" and p.kind == "cli" and p.cli_kind == "antigravity" and cs.EXE["antigravity"] == "agy"
    assert p.install_cmd == "irm https://antigravity.google/cli/install.ps1 | iex" and p.login_cmd == "agy login"
    assert p.install_url.startswith("https://antigravity.google/docs/") and not p.native_tools and not p.needs_key
    assert p.extra["warning_en"] and p.extra["warning_bn"] and p.extra["badge"]
    assert "section 6" in p.extra["warning_en"].lower()
    g = ps.get("gemini-cli")
    for preset, other in ((p, "Gemini CLI"), (g, "Antigravity")):
        assert any(other in s for s in preset.steps_en), preset.id
        assert any(other in s for s in preset.steps_bn), preset.id


def test_antigravity_argv_denies_every_tool_and_reads_stdin():
    a = cs.build_argv("antigravity", ["agy"], "gemini-3.8-flash-medium", aux_dir="/tmp/x")
    assert a[0] == "agy" and "-p" not in a  # with stream-json input the prompt comes on stdin; -p would be dropped
    assert a[a.index("--input-format") + 1] == "stream-json" and a[a.index("--output-format") + 1] == "stream-json"
    # build_argv joins in the style of aux_dir itself (posix here, nt for a Windows path),
    # so the expected path must not use this machine's os.path.join.
    assert a[a.index("--settings") + 1] == "/tmp/x/" + cs.AGY_SETTINGS_FILE
    win = cs.build_argv("antigravity", ["agy"], "", aux_dir=r"C:\Users\J\AppData\Local\Temp\tt-1")
    assert win[win.index("--settings") + 1] == r"C:\Users\J\AppData\Local\Temp\tt-1" + "\\" + cs.AGY_SETTINGS_FILE
    assert "--sandbox" in a and "--disable-slash-commands" in a and "--dangerously-skip-permissions" not in a
    assert a[-2:] == ["--model", "gemini-3.8-flash-medium"]
    s = cs.AGY_SETTINGS
    assert s["agentMode"] == "" and s["toolPermission"] == "strict" and s["enableTerminalSandbox"] is True
    assert s["allowNonWorkspaceAccess"] is False and s["disableSlashCommands"] is True
    assert set(s["permissions"]["deny"]) == {"read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)",
                                             "command(*)", "unsandboxed(*)", "mcp(*)"}
    assert "allow" not in s["permissions"]
    with pytest.raises(ValueError):
        cs.build_argv("antigravity", ["agy"], "")  # the settings file is required
    cs.check_cmd_args(cs.build_argv("antigravity", ["x"], "m-1", aux_dir="C:\\Users\\J\\AppData\\Local\\Temp\\tt-1")[1:])
    shown = cs.display_command("antigravity", "")
    assert shown.startswith("agy --input-format stream-json") and "--settings" in shown


def test_antigravity_stdin_is_one_user_event_line():
    raw = cs.stdin_bytes("antigravity", "USER: hello\n\nASSISTANT:")
    assert raw.endswith(b"\n") and raw.count(b"\n") == 1
    ev = json.loads(raw)
    assert ev["event"] == "user" and isinstance(ev["message"]["content"], str)
    assert ev["message"]["content"].startswith(cs.INSTRUCTION) and "USER: hello" in ev["message"]["content"]
    assert cs.stdin_bytes("claude_code", "plain") == b"plain"


def test_antigravity_env_and_windows_install_dir():
    env = {"LOCALAPPDATA": "C:\\Users\\J\\AppData\\Local", "PATH": "", "GEMINI_API_KEY": "g", "AGY_ADC_AUTH": "true",
           "USERPROFILE": "C:\\Users\\J", "GOOGLE_GEMINI_BASE_URL": "https://x.example"}
    e = cs.cli_env("antigravity", env)
    assert "USERPROFILE" in e and "LOCALAPPDATA" in e
    assert not {"GEMINI_API_KEY", "AGY_ADC_AUTH", "GOOGLE_GEMINI_BASE_URL"} & set(e)
    files = {"C:\\Users\\J\\AppData\\Local\\agy\\bin\\agy.exe"}
    assert cs.resolve_executable("agy", env, True, files.__contains__) == "C:\\Users\\J\\AppData\\Local\\agy\\bin\\agy.exe"


def _events(*evs):
    return "\n".join(json.dumps(e) for e in evs) + "\n"


def test_parse_antigravity_stream_json():
    ok = _events({"event": "init", "conversation_id": "c", "init": {"cwd": "/t", "tools": [], "permission_mode": "strict"}},
                 {"event": "step_update", "step_update": {"step_index": 1, "state": "DONE", "step_type": "agent_response", "text_delta": "OK\n"}},
                 {"event": "result", "result": {"conversation_id": "c", "status": "SUCCESS", "response": "OK\n", "num_turns": 1,
                                                "usage": {"input_tokens": 100, "output_tokens": 3, "thinking_tokens": 1,
                                                          "cache_read_tokens": 60, "total_tokens": 103}}})
    assert cs.parse_output("antigravity", "warning: x\n" + ok, "", 0) == {"text": "OK", "tokens_in": 100, "tokens_out": 3, "cache_read": 60}
    # no response field: the streamed text
    streamed = _events({"event": "step_update", "step_update": {"step_type": "agent_response", "state": "ACTIVE", "text_delta": "O"}},
                       {"event": "step_update", "step_update": {"step_type": "agent_response", "state": "DONE", "text_delta": "K"}},
                       {"event": "result", "result": {"status": "SUCCESS", "response": "", "usage": {}}})
    assert cs.parse_output("antigravity", streamed, "", 0)["text"] == "OK"


@pytest.mark.parametrize("stdout,stderr,rc,code", [
    ("", "Error: authentication required. Run agy to sign in.", 1, "not_logged_in"),
    (_events({"event": "result", "result": {"status": "ERROR", "response": "", "error":
        "invalid model selection (--model \"x\"): model x is not recognized as a known model or custom model in settings"}}), "", 1, "model_not_found"),
    (_events({"event": "result", "result": {"status": "ERROR", "response": "", "error": "RESOURCE_EXHAUSTED: quota exceeded for the model"}}), "", 1, "rate_limit"),
    (_events({"event": "result", "result": {"status": "WAITING", "response": "", "error": ""}}), "", 0, "unknown"),
    ("", "", 1, "unknown"),
])
def test_parse_antigravity_failures(stdout, stderr, rc, code):
    with pytest.raises(cs.CLIFailure) as e:
        cs.parse_output("antigravity", stdout, stderr, rc)
    assert e.value.code == code


@pytest.mark.parametrize("text,code", [
    ("'agy' is not recognized as an internal or external command", "not_installed"),
    ("The term 'agy' is not recognized as the name of a cmdlet", "not_installed"),
    ("model foo is not recognized as a known model", "model_not_found"),
])
def test_not_recognized_is_split_between_missing_program_and_unknown_model(text, code):
    assert ps.classify_error(text, cli=True) == code


# ----- Antigravity CLI: a fake `agy` ----------------------------------------------------------------------------
FAKE_AGY = r'''#!{py}
import json, os, sys
mode = {mode!r}
argv = sys.argv[1:]
raw = sys.stdin.read()
if mode == "nologin":
    sys.stderr.write("Error: authentication required. Run `agy` once to sign in.\n")
    sys.exit(1)
settings_path = argv[argv.index("--settings") + 1]
settings = json.load(open(settings_path))
ev = json.loads(raw.strip().splitlines()[0])
info = {{"argv": argv, "cwd_files": os.listdir("."), "env": sorted(os.environ), "settings": settings,
        "settings_in_cwd": os.path.dirname(os.path.abspath(settings_path)) == os.path.abspath("."),
        "lines": len(raw.strip().splitlines()), "event": ev["event"], "has_prompt": "USER: Reply with OK." in ev["message"]["content"]}}
print(json.dumps({{"event": "init", "conversation_id": "c", "init": {{"cwd": os.getcwd(), "tools": [], "permission_mode": "strict"}}}}))
print(json.dumps({{"event": "result", "result": {{"status": "SUCCESS", "response": json.dumps(info), "usage": {{"input_tokens": 8, "output_tokens": 1}}}}}}))
'''


def _fake_agy(tmp_path, monkeypatch, mode):
    d = tmp_path / "bin"
    d.mkdir(exist_ok=True)
    p = d / "agy"
    p.write_text(FAKE_AGY.format(py=sys.executable, mode=mode))
    p.chmod(p.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("PATH", str(d) + os.pathsep + os.environ.get("PATH", ""))
    monkeypatch.setenv("GEMINI_API_KEY", "should-not-pass")
    monkeypatch.setenv("AGY_ADC_AUTH", "true")


@pytest.mark.skipif(sys.platform == "win32", reason="fake CLIs are POSIX scripts")
def test_fake_agy_gets_stdin_settings_outside_cwd_and_no_keys(tmp_path, monkeypatch):
    _fake_agy(tmp_path, monkeypatch, "info")
    cfg = ps.build_config(ps.get("antigravity-cli"), "agy", model="gemini-3.8-flash-medium")
    assert cfg.cli_kind == "antigravity" and cfg.key_ref == "" and "--settings" in cfg.command
    res = asyncio.run(CLIProvider(cfg).chat([{"role": "user", "content": "Reply with OK."}], []))
    info = json.loads(res.text)
    assert info["cwd_files"] == [] and not info["settings_in_cwd"]  # the empty folder stays empty
    assert info["settings"] == cs.AGY_SETTINGS and info["lines"] == 1 and info["event"] == "user" and info["has_prompt"]
    assert info["argv"][-2:] == ["--model", "gemini-3.8-flash-medium"]
    assert "GEMINI_API_KEY" not in info["env"] and "AGY_ADC_AUTH" not in info["env"] and "PATH" in info["env"]
    assert res.tokens_in == 8


@pytest.mark.skipif(sys.platform == "win32", reason="fake CLIs are POSIX scripts")
def test_fake_agy_not_logged_in_and_missing(tmp_path, monkeypatch):
    _fake_agy(tmp_path, monkeypatch, "nologin")
    cfg = ps.build_config(ps.get("antigravity-cli"), "agy")
    with pytest.raises(ProviderError) as e:
        asyncio.run(CLIProvider(cfg).chat([{"role": "user", "content": "x"}], []))
    assert e.value.code == "not_logged_in"
    ex = ps.explain(e.value.code, ps.get("antigravity-cli"))
    assert "agy login" in ex["en"] and "agy login" in ex["bn"]
    monkeypatch.setattr(cs, "resolve_executable", lambda *a, **k: None)
    with pytest.raises(ProviderError) as e:
        asyncio.run(CLIProvider(cfg).chat([{"role": "user", "content": "x"}], []))
    assert e.value.code == "not_installed"
    assert "install.ps1" in ps.explain("not_installed", ps.get("antigravity-cli"))["en"]


def test_antigravity_detected_without_running(client, monkeypatch):  # noqa: F811
    monkeypatch.setattr(ps, "find_cli", lambda k: "C:\\Users\\J\\AppData\\Local\\agy\\bin\\agy.exe" if k == "antigravity" else None)
    r = client.get("/ai/presets", headers=H).json()
    agy = next(p for p in r["presets"] if p["id"] == "antigravity-cli")
    assert agy["detected"] == {"installed": True, "path": "C:\\Users\\J\\AppData\\Local\\agy\\bin\\agy.exe"}
    add = client.post("/ai/providers", json={"preset_id": "antigravity-cli", "add_to_fallback": True}, headers=H).json()
    assert add["provider"]["cli_kind"] == "antigravity" and add["provider"]["needs_key"] is False
    assert "antigravity-cli" in add["fallback"]
