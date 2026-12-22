"""AI provider presets: the catalogue, building settings entries, the official CLIs (command lines, environment,
Windows path and .cmd shim logic, output parsing, fake CLI processes), the strict text tool protocol with one
corrected retry, the fallback chain with notes, and the PC-only provider routes (add, key, test, remove)."""
import asyncio
import json
import os
import stat
import sys
import textwrap

import httpx
import pytest
from fastapi.testclient import TestClient

from tests.test_server_ai import H, TOKEN, ScriptedProvider, engine
from tt_engine import secrets as sec
from tt_engine.ai import agent as agent_mod
from tt_engine.ai import cli_support as cs
from tt_engine.ai import presets as ps
from tt_engine.ai.agent import Agent, parse_text_tool_calls_strict
from tt_engine.ai.providers import ChatResult, CLIProvider, OpenAICompatible, ProviderError, chat_url
from tt_engine.ai.services import get_routing, set_routing
from tt_engine.config import AIProviderConfig, load_settings
from tt_engine.remote import blocked_reason
from tt_engine.server import create_app

REMOTE = {**H, "X-TT-Remote": "1"}


# ----- catalogue ---------------------------------------------------------------------------------------------
def test_catalogue_is_complete_and_consistent():
    ids = [p.id for p in ps.PRESETS]
    assert len(ids) == len(set(ids))
    for want in ("claude-code", "codex", "gemini-cli", "copilot-cli", "antigravity-cli", "freellmapi", "anthropic", "openai", "gemini", "openrouter", "groq",
                 "deepseek", "mistral", "xai", "azure-openai", "together", "fireworks", "custom", "ollama", "lmstudio",
                 "llamacpp"):
        assert want in ids
    for p in ps.PRESETS:
        assert p.group in ps.GROUPS and p.kind in ("openai_compatible", "anthropic", "cli")
        assert p.steps_en and len(p.steps_en) == len(p.steps_bn), p.id
        assert all(any("\u0980" <= ch <= "\u09ff" for ch in s) for s in p.steps_bn), p.id  # Bangla text
        for m in p.models:
            assert ps.MODEL_RE.match(m.id) and m.price_in >= 0 and m.price_out >= 0
        if p.kind == "cli":
            assert p.cli_kind in cs.CLI_KINDS and p.login_cmd and p.install_cmd and not p.needs_key and not p.native_tools
            assert p.group == "subscription"
        elif p.group == "api":
            assert p.needs_key and (p.url_mode == "custom" or p.key_url.startswith("https://"))
            if p.url_mode == "fixed":
                assert p.base_url.startswith("https://")
        elif p.group == "local":
            assert not p.needs_key and p.url_mode == "local"
            assert ps.is_loopback_host(httpx.URL(p.base_url).host)
        elif p.group == "router":  # a free-tier router on this PC: one key of its own, never another host
            assert p.needs_key and p.url_mode == "local" and p.extra.get("free") and p.extra.get("warning_en")
            assert ps.is_loopback_host(httpx.URL(p.base_url).host)
        d = p.public()
        assert d["price_checked_on"] == ps.PRICE_CHECKED_ON and d["group_label"]
    # prices that were read are on the default model; unconfirmed ones are 0 with a note
    assert ps.get("anthropic").default_choice().price_in == 2.0
    assert all(m.price_in == 0 and m.note for m in ps.get("deepseek").models)


def test_build_config_fixes_key_ref_url_and_command():
    c = ps.build_config(ps.get("openai"), "openai-2")
    assert c.key_ref == "ai:openai-2" and c.base_url == "https://api.openai.com/v1" and c.preset == "openai"
    assert (c.price_in_per_mtok, c.price_out_per_mtok) == (2.0, 10.0)
    with pytest.raises(ValueError, match="always uses"):
        ps.build_config(ps.get("openai"), "x", base_url="https://evil.example/v1")
    with pytest.raises(ValueError, match="this PC"):
        ps.build_config(ps.get("ollama"), "o", base_url="http://192.168.1.5:11434/v1")
    assert ps.build_config(ps.get("ollama"), "o", base_url="http://localhost:11500/v1").base_url == "http://localhost:11500/v1"
    with pytest.raises(ValueError, match="https"):
        ps.build_config(ps.get("custom"), "c", model="m", base_url="http://my-proxy.example/v1")
    assert ps.build_config(ps.get("custom"), "c", model="m", base_url="https://my-proxy.example/v1/").base_url == "https://my-proxy.example/v1"
    with pytest.raises(ValueError):
        ps.build_config(ps.get("custom"), "c", model="m", base_url="https://user:pw@host/v1")
    with pytest.raises(ValueError, match="model"):
        ps.build_config(ps.get("lmstudio"), "l", model="")
    cli = ps.build_config(ps.get("claude-code"), "cc", model="opus")
    assert cli.kind == "cli" and cli.cli_kind == "claude_code" and cli.key_ref == "" and not cli.native_tools
    assert "--tools ''" in cli.command and "--model opus" in cli.command and cli.price_in_per_mtok == 0
    with pytest.raises(ValueError, match="model"):
        ps.build_config(ps.get("codex"), "cx", model="gpt; rm -rf /")


def test_azure_openai_url_header_and_validation():
    p = ps.get("azure-openai")
    with pytest.raises(ValueError, match="Azure endpoint"):
        ps.build_config(p, "az", base_url="https://example.com", azure_deployment="d", api_version="2024-10-21")
    with pytest.raises(ValueError, match="deployment"):
        ps.build_config(p, "az", base_url="https://myres.openai.azure.com", azure_deployment="", api_version="2024-10-21")
    c = ps.build_config(p, "az", base_url="https://MyRes.openai.azure.com/", azure_deployment="gpt-prod", api_version="2024-10-21")
    assert c.base_url == "https://myres.openai.azure.com" and c.model == "gpt-prod"
    assert chat_url(c) == "https://myres.openai.azure.com/openai/deployments/gpt-prod/chat/completions?api-version=2024-10-21"
    seen = {}

    def handler(req: httpx.Request):
        seen["url"], seen["h"] = str(req.url), dict(req.headers)
        return httpx.Response(200, json={"choices": [{"message": {"content": "OK"}, "finish_reason": "stop"}]})
    prov = OpenAICompatible(c, api_key="azure-key-123", client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    assert asyncio.run(prov.chat([{"role": "user", "content": "hi"}], [])).text == "OK"
    assert seen["h"]["api-key"] == "azure-key-123" and "authorization" not in seen["h"]
    assert seen["url"].endswith("api-version=2024-10-21")


@pytest.mark.parametrize("text,status,cli,code", [
    ("HTTP 401: invalid x-api-key", 401, False, "bad_key"),
    ("Invalid API key · Please run /login", None, True, "not_logged_in"),
    ("Error: not logged in. Run codex login", None, True, "not_logged_in"),
    ("Please set an Auth method in your settings.json", None, True, "not_logged_in"),
    ("HTTP 404: model not found", 404, False, "model_not_found"),
    ("The model `gpt-x` does not exist", 400, False, "model_not_found"),
    ("HTTP 429: rate limit", 429, False, "rate_limit"),
    ("You've hit your usage limit", None, True, "rate_limit"),
    ("cannot reach http://127.0.0.1:11434/v1: ConnectError", None, False, "server_down"),
    ("HTTP 404: Not Found", 404, False, "server_down"),
    ("something odd", None, False, "unknown"),
])
def test_classify_error(text, status, cli, code):
    assert ps.classify_error(text, status, cli) == code


def test_explain_gives_english_and_bangla_with_the_login_command():
    e = ps.explain("not_logged_in", ps.get("codex"))
    assert "codex login" in e["en"] and "codex login" in e["bn"] and any("\u0980" <= ch <= "\u09ff" for ch in e["bn"])
    assert ps.explain("nonsense", None)["code"] == "unknown"


# ----- CLI command lines, environment, Windows paths -------------------------------------------------------------
def test_cli_argv_uses_the_no_tools_read_only_flags():
    a = cs.build_argv("claude_code", ["claude"], "sonnet")
    i = a.index("--tools")
    assert a[i + 1] == "" and "--strict-mcp-config" in a and "--no-session-persistence" in a and "--bare" not in a
    assert a[a.index("--output-format") + 1] == "json" and a[a.index("--permission-mode") + 1] == "dontAsk"
    assert a[-2:] == ["--model", "sonnet"]
    c = cs.build_argv("codex", ["codex"], "")
    assert c[1] == "exec" and c[c.index("--sandbox") + 1] == "read-only" and "--json" in c and "--ephemeral" in c
    assert "features.shell_tool=false" in c and "web_search=disabled" in c and "-m" not in c
    assert c[-1] == cs.INSTRUCTION  # the transcript goes on stdin
    g = cs.build_argv("gemini", ["gemini"], "flash")
    assert g[g.index("-e") + 1] == "none" and g[g.index("--approval-mode") + 1] == "default" and g[-2:] == ["-m", "flash"]
    p = cs.build_argv("copilot", ["copilot"], "")
    assert p[1:] == ["-s", "--no-ask-user"] and "-p" not in p  # -p would make it ignore stdin
    with pytest.raises(ValueError):
        cs.build_argv("claude_code", ["claude"], "bad model")
    with pytest.raises(ValueError):
        cs.build_argv("bash", ["bash"])
    # no argument of the official commands needs a character cmd.exe treats specially
    for k in cs.CLI_KINDS:
        cs.check_cmd_args(cs.build_argv(k, ["x"], "m-1", aux_dir="C:\\Users\\J\\AppData\\Local\\Temp\\tt-1")[1:])


def test_cli_env_keeps_only_login_folders_never_keys():
    env = {"Path": "C:\\bin", "USERPROFILE": "C:\\Users\\J", "AppData": "C:\\Users\\J\\AppData\\Roaming",
           "LOCALAPPDATA": "C:\\L", "SystemRoot": "C:\\Windows", "CLAUDE_CONFIG_DIR": "C:\\cc", "CODEX_HOME": "C:\\cx",
           "ANTHROPIC_API_KEY": "sk-ant", "OPENAI_API_KEY": "sk", "CODEX_API_KEY": "k", "GEMINI_API_KEY": "g",
           "GH_TOKEN": "t", "GITHUB_TOKEN": "t", "AWS_SECRET_ACCESS_KEY": "s", "TT_TOKEN": "x", "RANDOM": "r"}
    c = cs.cli_env("claude_code", env)
    assert {"Path", "USERPROFILE", "AppData", "LOCALAPPDATA", "SystemRoot", "CLAUDE_CONFIG_DIR"} <= set(c)
    assert not {"ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN",
                "AWS_SECRET_ACCESS_KEY", "TT_TOKEN", "RANDOM", "CODEX_HOME"} & set(c)
    assert "CODEX_HOME" in cs.cli_env("codex", env) and "CLAUDE_CONFIG_DIR" not in cs.cli_env("codex", env)


def test_resolve_executable_windows_prefers_exe_and_finds_npm_dir():
    env = {"PATH": "C:\\Tools;C:\\Other", "APPDATA": "C:\\Users\\J\\AppData\\Roaming", "USERPROFILE": "C:\\Users\\J",
           "LOCALAPPDATA": "C:\\Users\\J\\AppData\\Local"}
    files = {"C:\\Other\\claude.cmd", "C:\\Other\\claude.exe", "C:\\Users\\J\\AppData\\Roaming\\npm\\gemini.cmd",
             "C:\\Users\\J\\.local\\bin\\codex.exe"}
    is_file = files.__contains__
    assert cs.resolve_executable("claude", env, True, is_file) == "C:\\Other\\claude.exe"
    assert cs.resolve_executable("gemini", env, True, is_file) == "C:\\Users\\J\\AppData\\Roaming\\npm\\gemini.cmd"
    assert cs.resolve_executable("codex", env, True, is_file) == "C:\\Users\\J\\.local\\bin\\codex.exe"
    assert cs.resolve_executable("copilot", env, True, is_file) is None
    assert cs.resolve_executable("claude", {"PATH": "/usr/bin:/home/j/bin"}, False, {"/home/j/bin/claude"}.__contains__) == "/home/j/bin/claude"


NPM_SHIM = textwrap.dedent(r'''
    @ECHO off
    GOTO start
    :find_dp0
    SET dp0=%~dp0
    EXIT /b
    :start
    SETLOCAL
    CALL :find_dp0
    IF EXIST "%dp0%\node.exe" (
      SET "_prog=%dp0%\node.exe"
    ) ELSE (
      SET "_prog=node"
      SET PATHEXT=%PATHEXT:;.JS;=;%
    )
    endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\node_modules\@google\gemini-cli\dist\index.js" %*
''')


def test_npm_shim_runs_node_and_the_script_without_cmd():
    shim = "C:\\Users\\J\\AppData\\Roaming\\npm\\gemini.cmd"
    kind, target = cs.parse_npm_shim(NPM_SHIM, shim)
    assert kind == "node" and target == "C:\\Users\\J\\AppData\\Roaming\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js"
    files = {target, "C:\\Program Files\\nodejs\\node.exe"}
    env = {"PATH": "C:\\Program Files\\nodejs", "APPDATA": "C:\\Users\\J\\AppData\\Roaming"}
    argv, via_cmd = cs.launcher_for(shim, True, lambda p: NPM_SHIM, files.__contains__, env)
    assert argv == ["C:\\Program Files\\nodejs\\node.exe", target] and not via_cmd
    # a native program behind the shim runs directly
    exe_shim = '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.exe" %*'
    files2 = {"C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.exe"}
    assert cs.launcher_for("C:\\npm\\codex.cmd", True, lambda p: exe_shim, files2.__contains__, {}) == (
        ["C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.exe"], False)
    # an unknown .cmd: run it, but only with arguments cmd.exe can't misread
    argv, via_cmd = cs.launcher_for("C:\\x\\tool.cmd", True, lambda p: "@echo off", lambda p: False, {})
    assert argv == ["C:\\x\\tool.cmd"] and via_cmd
    with pytest.raises(ValueError):
        cs.check_cmd_args(["a & del x"])
    assert cs.launcher_for("/usr/bin/claude", False, lambda p: "", lambda p: True, {}) == (["/usr/bin/claude"], False)


# ----- CLI output parsing --------------------------------------------------------------------------------------
def test_parse_claude_code_json():
    ok = json.dumps({"type": "result", "subtype": "success", "is_error": False, "result": "OK",
                     "usage": {"input_tokens": 10, "output_tokens": 2, "cache_read_input_tokens": 90}})
    r = cs.parse_output("claude_code", "warning line\n" + ok, "", 0)
    assert r["text"] == "OK" and r["tokens_in"] == 100 and r["cache_read"] == 90
    bad = json.dumps({"type": "result", "subtype": "success", "is_error": True, "result": "Not logged in · Please run /login"})
    with pytest.raises(cs.CLIFailure) as e:
        cs.parse_output("claude_code", bad, "", 1)
    assert e.value.code == "not_logged_in"
    with pytest.raises(cs.CLIFailure):
        cs.parse_output("claude_code", "not json at all", "boom", 1)


def test_parse_codex_jsonl():
    lines = [{"type": "thread.started", "thread_id": "t"}, {"type": "turn.started"},
             {"type": "item.completed", "item": {"id": "1", "type": "reasoning", "text": "thinking"}},
             {"type": "item.completed", "item": {"id": "2", "type": "agent_message", "text": "OK"}},
             {"type": "turn.completed", "usage": {"input_tokens": 50, "cached_input_tokens": 20, "output_tokens": 3}}]
    r = cs.parse_output("codex", "\n".join(json.dumps(x) for x in lines), "", 0)
    assert r == {"text": "OK", "tokens_in": 50, "tokens_out": 3, "cache_read": 20}
    fail = [{"type": "turn.failed", "error": {"message": "unexpected status 401 Unauthorized"}}]
    with pytest.raises(cs.CLIFailure) as e:
        cs.parse_output("codex", json.dumps(fail[0]), "", 1)
    assert e.value.code == "not_logged_in"


def test_parse_gemini_json_and_copilot_text():
    out = json.dumps({"response": "OK", "stats": {"models": {"gemini-2.5-pro": {"tokens": {"prompt": 40, "candidates": 2, "cached": 5}}}}})
    assert cs.parse_output("gemini", out, "", 0) == {"text": "OK", "tokens_in": 40, "tokens_out": 2, "cache_read": 5}
    with pytest.raises(cs.CLIFailure) as e:
        cs.parse_output("gemini", json.dumps({"error": {"message": "Please set an Auth method"}}), "", 1)
    assert e.value.code == "not_logged_in"
    assert cs.parse_output("copilot", "OK\n", "", 0)["text"] == "OK"
    with pytest.raises(cs.CLIFailure):
        cs.parse_output("copilot", "", "error: rate limit", 1)


# ----- fake CLI processes ---------------------------------------------------------------------------------------
FAKE = r'''#!{py}
import json, os, sys, time
prompt = sys.stdin.read()
mode = {mode!r}
if mode == "sleep":
    time.sleep(30)
if mode == "notlogged":
    print(json.dumps({{"type": "result", "subtype": "success", "is_error": True, "result": "Invalid API key · Please run /login"}}))
    sys.exit(1)
if mode == "codex":
    print(json.dumps({{"type": "turn.started"}}))
    print(json.dumps({{"type": "item.completed", "item": {{"type": "agent_message", "text": "codex says OK"}}}}))
    print(json.dumps({{"type": "turn.completed", "usage": {{"input_tokens": 7, "output_tokens": 1}}}}))
    sys.exit(0)
info = {{"argv": sys.argv[1:], "cwd_files": os.listdir("."), "env": sorted(os.environ), "has_prompt": "USER: Reply with OK." in prompt}}
print(json.dumps({{"type": "result", "subtype": "success", "is_error": False, "result": json.dumps(info), "usage": {{"input_tokens": 5, "output_tokens": 1}}}}))
'''


def _fake_cli(tmp_path, monkeypatch, name, mode):
    d = tmp_path / "bin"
    d.mkdir(exist_ok=True)
    p = d / name
    p.write_text(FAKE.format(py=sys.executable, mode=mode))
    p.chmod(p.stat().st_mode | stat.S_IEXEC)
    monkeypatch.setenv("PATH", str(d) + os.pathsep + os.environ.get("PATH", ""))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-should-not-pass")
    monkeypatch.setenv("GH_TOKEN", "gh-should-not-pass")
    return p


@pytest.mark.skipif(sys.platform == "win32", reason="fake CLIs are POSIX scripts")
def test_fake_claude_cli_gets_the_flags_an_empty_folder_and_no_keys(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch, "claude", "info")
    cfg = ps.build_config(ps.get("claude-code"), "cc", model="sonnet")
    res = asyncio.run(CLIProvider(cfg).chat([{"role": "user", "content": "Reply with OK."}], []))
    info = json.loads(res.text)
    assert info["argv"][:1] == ["-p"] and "" in info["argv"] and info["argv"][-2:] == ["--model", "sonnet"]
    assert info["cwd_files"] == [] and info["has_prompt"]
    assert "ANTHROPIC_API_KEY" not in info["env"] and "GH_TOKEN" not in info["env"] and "PATH" in info["env"]
    assert res.tokens_in == 5


@pytest.mark.skipif(sys.platform == "win32", reason="fake CLIs are POSIX scripts")
def test_fake_cli_not_logged_in_timeout_and_missing(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch, "claude", "notlogged")
    cfg = ps.build_config(ps.get("claude-code"), "cc")
    with pytest.raises(ProviderError) as e:
        asyncio.run(CLIProvider(cfg).chat([{"role": "user", "content": "x"}], []))
    assert e.value.code == "not_logged_in"
    _fake_cli(tmp_path, monkeypatch, "gemini", "sleep")
    slow = ps.build_config(ps.get("gemini-cli"), "g").model_copy(update={"timeout_s": 1})
    with pytest.raises(ProviderError) as e:
        asyncio.run(CLIProvider(slow).chat([{"role": "user", "content": "x"}], []))
    assert e.value.code == "timeout"
    monkeypatch.setattr(cs, "resolve_executable", lambda *a, **k: None)
    with pytest.raises(ProviderError) as e:
        asyncio.run(CLIProvider(ps.build_config(ps.get("copilot-cli"), "cp")).chat([{"role": "user", "content": "x"}], []))
    assert e.value.code == "not_installed"


@pytest.mark.skipif(sys.platform == "win32", reason="fake CLIs are POSIX scripts")
def test_fake_codex_cli_jsonl(tmp_path, monkeypatch):
    _fake_cli(tmp_path, monkeypatch, "codex", "codex")
    res = asyncio.run(CLIProvider(ps.build_config(ps.get("codex"), "cx")).chat([{"role": "user", "content": "x"}], []))
    assert res.text == "codex says OK" and res.tokens_in == 7


# ----- text tool protocol: strict parse, one corrected retry, then a clear error ----------------------------------
def test_strict_parse_reports_each_bad_block():
    calls, errs = parse_text_tool_calls_strict('```tool\n{"name": "get_quote", "args": {"symbol": "X"}}\n```')
    assert calls[0].name == "get_quote" and errs == []
    for bad, why in [('```tool\n{"name": "a", "args": {}, }\n```', "JSON"), ('```tool\n{"args": {}}\n```', "name"),
                     ('```tool\n{"name": "a", "args": [1]}\n```', "object"), ('```tool\n{"name": "a"', "closed")]:
        calls, errs = parse_text_tool_calls_strict(bad)
        assert not calls and why in errs[0], (bad, errs)
    assert parse_text_tool_calls_strict("plain answer") == ([], [])


def _text_agent(script):
    eng = engine()
    asyncio.run(eng.start(poll=False))
    cfg = AIProviderConfig(id="cli", kind="cli", cli_kind="claude_code", native_tools=False, label="CLI")
    eng.settings.ai.providers = [cfg]
    prov = ScriptedProvider(script)
    return Agent(eng, eng.settings.ai, cfg, provider=prov, account_id="paper", grounding=False), prov


async def _run(agent, text):
    return [e async for e in agent.ask(text)]


def test_malformed_tool_block_gets_one_corrected_retry():
    good = '```tool\n{"name": "get_risk_rules", "args": {}}\n```'
    agent, prov = _text_agent([ChatResult(text="```tool\n{name: get_risk_rules}\n```"), ChatResult(text=good),
                               ChatResult(text="Rules read.")])
    events = asyncio.run(_run(agent, "rules?"))
    kinds = [e["type"] for e in events]
    assert "tool_format" in kinds and ("tool", "get_risk_rules") in [(e["type"], e.get("name")) for e in events]
    assert events[-1]["type"] == "done" and [e for e in events if e["type"] == "text"][-1]["text"] == "Rules read."
    note = [m for m in prov.seen[1] if m["role"] == "user" and "tool-format check" in str(m["content"])]
    assert note  # the retry carried the correction note
    assert not any(e["type"] == "text" and "```tool" in e["text"] for e in events)  # the broken block is never shown


def test_malformed_twice_is_a_clear_error():
    bad = ChatResult(text="```tool\n{oops}\n```")
    agent, _ = _text_agent([bad, bad])
    with pytest.raises(ProviderError) as e:
        asyncio.run(_run(agent, "rules?"))
    assert e.value.code == "bad_reply" and "could not be read" in str(e.value)


# ----- fallback chain ----------------------------------------------------------------------------------------------
class Failing:
    def __init__(self, err):
        self.err = err

    async def chat(self, messages, tools):
        raise self.err


def test_fallback_chain_moves_on_with_a_note_and_route_provider_first():
    eng = engine()
    asyncio.run(eng.start(poll=False))
    a = AIProviderConfig(id="a", label="A", model="ma")
    b = AIProviderConfig(id="b", label="B", model="mb")
    c = AIProviderConfig(id="c", label="C", model="mc")
    eng.settings.ai.providers = [a, b, c]
    set_routing(eng.store, ["c", "b"], auto_ollama=False)
    made = {"a": Failing(ProviderError("A: cannot reach", code="server_down")),
            "c": Failing(ProviderError("C: HTTP 429", status=429)),
            "b": ScriptedProvider([ChatResult(text="B answered")])}
    agent = Agent(eng, eng.settings.ai, a, account_id="paper", grounding=False, provider_factory=lambda p: made[p.id])
    assert [p.id for p in agent.chain()] == ["a", "c", "b"]  # the route's provider, then his order
    events = asyncio.run(_run(agent, "hi"))
    fb = [e for e in events if e["type"] == "fallback"]
    assert [(e["from"], e["to"], e["code"]) for e in fb] == [("a", "c", "server_down"), ("c", "b", "rate_limit")]
    usage = next(e for e in events if e["type"] == "usage")
    assert [f["to"] for f in usage["fallbacks"]] == ["c", "b"] and usage["provider"] == "b"


# ----- routes ---------------------------------------------------------------------------------------------------------
class Keys:
    def __init__(self):
        self.d = {}

    def set(self, ref, v):
        self.d[ref] = v

    def get(self, ref):
        return self.d.get(ref)

    def delete(self, ref):
        self.d.pop(ref, None)


@pytest.fixture()
def client(monkeypatch, tmp_path):
    eng = engine()
    sf = tmp_path / "settings.json"
    app = create_app(eng, TOKEN, settings_file=sf, start_engine=False)
    asyncio.run(eng.start(poll=False))
    keys = Keys()
    monkeypatch.setattr(sec, "set_secret", keys.set)
    monkeypatch.setattr(sec, "get_secret", keys.get)
    monkeypatch.setattr(sec, "delete_secret", keys.delete)
    monkeypatch.setattr(ps, "find_cli", lambda k: "/opt/bin/claude" if k == "claude_code" else None)

    async def probe(url, timeout=1.0):
        return "11434" in url
    monkeypatch.setattr(ps, "probe_local", probe)
    with TestClient(app) as c:
        c.engine, c.keys, c.sf = eng, keys, sf
        yield c


def test_presets_route_shows_detection(client):
    r = client.get("/ai/presets", headers=H).json()
    by = {p["id"]: p for p in r["presets"]}
    assert by["claude-code"]["detected"] == {"installed": True, "path": "/opt/bin/claude"}
    assert by["codex"]["detected"]["installed"] is False
    assert by["ollama"]["detected"]["running"] is True and by["lmstudio"]["detected"]["running"] is False
    assert [g["id"] for g in r["groups"]] == ["subscription", "api", "local", "router"]
    remote = client.get("/ai/presets", headers=REMOTE).json()
    assert "path" not in {p["id"]: p for p in remote["presets"]}["claude-code"]["detected"]


def test_add_key_edit_remove_provider(client):
    r = client.post("/ai/providers", json={"preset_id": "openai", "add_to_fallback": True}, headers=H)
    assert r.status_code == 200, r.text
    p = r.json()["provider"]
    assert p["id"] == "openai" and p["has_key"] is False and p["problem"] and "openai" in r.json()["fallback"]
    assert client.post("/ai/providers", json={"preset_id": "openai", "base_url": "https://evil.example/v1"}, headers=H).status_code == 400
    second = client.post("/ai/providers", json={"preset_id": "openai"}, headers=H).json()["provider"]
    assert second["id"] == "openai-2"
    # the key goes to the credential store under the entry's own reference and is never returned or saved in the file
    assert client.post("/ai/providers/openai/key", json={"value": "sk-test key"}, headers=H).status_code == 400
    assert client.post("/ai/providers/openai/key", json={"value": "sk-test-1234567890"}, headers=H).json() == {"ok": True, "has_key": True}
    assert client.keys.d == {"ai:openai": "sk-test-1234567890"}
    text = client.sf.read_text()
    assert "sk-test-1234567890" not in text and '"key_ref": "ai:openai"' in text
    assert "sk-test-1234567890" not in json.dumps(client.get("/ai/presets", headers=H).json())
    assert "sk-test-1234567890" not in json.dumps(client.get("/settings", headers=H).json())
    # picking another model takes that model's prices
    e = client.put("/ai/providers/openai", json={"model": "gpt-6-luna"}, headers=H).json()["provider"]
    assert (e["model"], e["price_in_per_mtok"], e["price_out_per_mtok"]) == ("gpt-6-luna", 0.1, 0.5)
    assert client.put("/ai/providers/openai", json={"base_url": "https://evil.example/v1"}, headers=H).status_code == 400
    # remove: gone from settings, the fallback list and the credential store
    assert client.delete("/ai/providers/openai", headers=H).status_code == 200
    assert "ai:openai" not in client.keys.d and "openai" not in get_routing(client.engine.store)["fallback"]
    assert [x.id for x in load_settings(client.sf).ai.providers] == ["fake", "openai-2"]
    assert client.delete("/ai/providers/nope", headers=H).status_code == 404


def test_hand_written_entry_only_safe_edits(client):
    r = client.put("/ai/providers/fake", json={"base_url": "https://x.example/v1"}, headers=H)
    assert r.status_code == 400 and "settings.json" in r.json()["detail"]
    assert client.put("/ai/providers/fake", json={"label": "Mine", "price_in_per_mtok": 1}, headers=H).json()["provider"]["label"] == "Mine"


def test_provider_changes_are_pc_only(client):
    for method, path, body in [("post", "/ai/providers", {"preset_id": "ollama"}), ("put", "/ai/providers/fake", {"label": "x"}),
                               ("delete", "/ai/providers/fake", None), ("post", "/ai/providers/fake/key", {"value": "k" * 20}),
                               ("delete", "/ai/providers/fake/key", None), ("post", "/ai/providers/fake/test", None),
                               ("put", "/ai/providers-fallback", {"fallback": []})]:
        kw = {"json": body} if body is not None else {}
        assert getattr(client, method)(path, headers=REMOTE, **kw).status_code == 403, path
        assert blocked_reason(method.upper(), path, allow_trading=True), path
    assert blocked_reason("GET", "/ai/presets", allow_trading=False) is None


def test_connection_test_ok_errors_and_budget(client, monkeypatch):
    client.post("/ai/providers", json={"preset_id": "ollama"}, headers=H)
    client.post("/ai/providers", json={"preset_id": "anthropic"}, headers=H)
    outcome = {"ollama": ChatResult(text="OK", tokens_in=20, tokens_out=1),
               "anthropic": ProviderError("Anthropic API (Claude): HTTP 401: invalid x-api-key", status=401)}

    def factory(cfg):
        assert cfg.max_output_tokens == 256  # tiny
        o = outcome[cfg.id]
        return Failing(o) if isinstance(o, Exception) else ScriptedProvider([o])
    monkeypatch.setattr(agent_mod, "make_provider", factory)
    ok = client.post("/ai/providers/ollama/test", headers=H).json()
    assert ok["ok"] and ok["reply"] == "OK" and "সেকেন্ডে" in ok["bn"]
    rows = client.engine.store.query("SELECT kind, name, tokens_in FROM ai_calls WHERE provider='ollama'")
    assert rows == [{"kind": "model", "name": "connection_test", "tokens_in": 20}]  # counted like any call
    nokey = client.post("/ai/providers/anthropic/test", headers=H).json()
    assert not nokey["ok"] and nokey["code"] == "no_key"
    client.post("/ai/providers/anthropic/key", json={"value": "sk-ant-123456789"}, headers=H)
    bad = client.post("/ai/providers/anthropic/test", headers=H).json()
    assert not bad["ok"] and bad["code"] == "bad_key" and bad["bn"] and "401" in bad["detail"]
    # a used-up budget refuses the test of a priced provider before anything is sent
    client.engine.settings.ai.monthly_budget_usd = 0.000001
    from tt_engine.ai import audit
    audit.append(client.engine.store, "ai-x", "anthropic", "claude-sonnet-5-6", "model", "m", None, None, 1_000_000, 0)
    over = client.post("/ai/providers/anthropic/test", headers=H).json()
    assert over["code"] == "budget"


def test_fallback_order_route(client):
    client.post("/ai/providers", json={"preset_id": "ollama"}, headers=H)
    r = client.put("/ai/providers-fallback", json={"fallback": ["ollama", "fake"]}, headers=H)
    assert r.status_code == 200 and r.json()["fallback"] == ["ollama", "fake"]
    assert client.put("/ai/providers-fallback", json={"fallback": ["ghost"]}, headers=H).status_code == 400


def test_cli_entry_route_model_override_allowed(client):
    client.post("/ai/providers", json={"preset_id": "claude-code", "model": "sonnet"}, headers=H)
    body = {"fallback": [], "auto_ollama": False, "routes": {"deep": {"provider_id": "claude-code", "model": "opus"}}}
    r = client.put("/ai/routing", json=body, headers=H)
    assert r.status_code == 200, r.text
    assert r.json()["resolved"]["deep"]["model"] == "opus"


def test_an_older_cli_entry_becomes_the_preset_entry_on_edit(client):
    eng = client.engine
    eng.settings.ai.providers.append(AIProviderConfig(id="claude-cli", kind="cli", label="Claude subscription",
                                                      command="claude -p --output-format text --tools \"\"", native_tools=False))
    view = client.get("/ai/providers", headers=H).json()
    old = next(p for p in view["providers"] if p["id"] == "claude-cli")
    assert old["preset"] == "claude-code" and old["cli_kind"] == ""
    new = client.put("/ai/providers/claude-cli", json={"model": "opus"}, headers=H).json()["provider"]
    assert new["cli_kind"] == "claude_code" and new["model"] == "opus" and "--model opus" in new["command"]
    assert new["label"] == "Claude subscription"
