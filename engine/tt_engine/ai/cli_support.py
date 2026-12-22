"""Running the official subscription CLIs (Claude Code, OpenAI Codex, Gemini CLI, GitHub Copilot CLI, Google
Antigravity CLI) as a model.

Every function here is pure (no process is started), so the command lines, the environment, the Windows path logic
and the output parsing are tested without the real CLIs. providers.CLIProvider does the running.

What each CLI is told (checked against the official docs on 2026-12-22, see docs/AI_RESEARCH.md):

  claude_code  claude -p --output-format json --tools "" --strict-mcp-config --disable-slash-commands
                      --no-session-persistence --permission-mode dontAsk --max-turns 1 --system-prompt <short> [--model M]
               `--tools ""` disables every built-in tool; --strict-mcp-config loads no MCP server from his config.
               Not --bare: bare mode ignores the claude.ai subscription login (docs: headless, bare mode).
               JSON result: {"type":"result","is_error":bool,"result":text,"usage":{...}}; a missing login is
               printed as the result with is_error true.
  codex        codex exec --sandbox read-only --skip-git-repo-check --ephemeral --ignore-user-config --ignore-rules
                      --color never --json -c features.shell_tool=false -c web_search=disabled
                      -c approval_policy=never [-m M] <instruction>
               (-c values are parsed as TOML, or as literal strings when that fails, so no quotes are needed; an
               unknown -c key is an error, so only documented keys are used.)
               The transcript goes on stdin (appended to the instruction as a <stdin> block). shell_tool=false removes
               the command tool, read-only is the sandbox for anything left. JSONL events: item.completed with an
               agent_message item, turn.completed {usage}, turn.failed {error}, error {message}.
  gemini       gemini -p <instruction> --output-format json --approval-mode default -e none
                      --allowed-mcp-server-names tt-none [-m M]
               The transcript goes on stdin (-p is appended to it). In headless mode a tool that needs approval is
               denied; -e none loads no extension. JSON: {"response", "stats", "error"}.
  copilot      copilot -s --no-ask-user [--model M]
               The prompt is read from stdin (piped input is ignored when -p is given). Requests that need approval
               are denied in non-interactive runs. Plain text output.
  antigravity  agy --input-format stream-json --output-format stream-json --settings <file> --sandbox
                      --disable-slash-commands [--model M]
               Headless mode (antigravity.google/docs/cli/headless): with --input-format stream-json the prompt is
               one {"event":"user","message":{"content":...}} line on stdin (no -p: a -p prompt is dropped in that
               mode, and stdin has no command-line length limit); closing stdin ends the run after its one turn. The
               output is NDJSON: init, step_update..., one result {status, response, error, usage}.
               Since v1.5.7 a headless run starts in `auto` mode (edits and "safe" commands run without asking), so
               --settings (session-only override, never saved) pins: agentMode "" (default mode), toolPermission
               "strict" (every tool action asks, which headless mode soft-denies), sandbox on, no outside-workspace
               access, slash commands off, and deny rules for every documented action type (read_file, write_file,
               read_url, execute_url, command, unsandboxed, mcp; deny wins over any allow rule in his own settings).
               The settings file goes in its own temporary folder, never in the empty working folder, and a file
               (not inline JSON) keeps quotes out of the command line.

Every CLI runs in an empty temporary folder with a minimal environment: only what it needs to find his login (home
and app-data folders, its own config-dir variable), never an API key or token of any provider.
"""
from __future__ import annotations

import json
import ntpath
import posixpath
import re
from typing import Any, Callable, Iterable, Mapping, Optional

CLI_KINDS = ("claude_code", "codex", "gemini", "copilot", "antigravity")
EXE = {"claude_code": "claude", "codex": "codex", "gemini": "gemini", "copilot": "copilot", "antigravity": "agy"}

# Antigravity CLI: the session-only settings (see the module docstring). Every key is in Google's settings.json
# reference (antigravity.google/docs/cli/reference, checked 2026-12-22).
AGY_SETTINGS_FILE = "tt-agy-settings.json"
AGY_SETTINGS: dict = {
    "agentMode": "",
    "toolPermission": "strict",
    "enableTerminalSandbox": True,
    "allowNonWorkspaceAccess": False,
    "disableSlashCommands": True,
    "artifactReviewPolicy": "asks-for-review",
    "permissions": {"deny": ["read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "command(*)",
                             "unsandboxed(*)", "mcp(*)"]},
}

SYSTEM_LINE = ("You are the AI assistant inside a personal trading terminal. Read the conversation and reply as the "
               "ASSISTANT. Answer with plain text only, or with a tool block when the conversation says how to call "
               "tools.")
INSTRUCTION = ("Reply as the ASSISTANT to the conversation in the stdin block. Answer with plain text only, or with a "
               "tool block when the conversation says how to call tools. Do not run commands or edit files.")

# never a leading "-": `--model --dangerously-skip-permissions` must not reach a CLI as an option
MODEL_RE = re.compile(r"^[A-Za-z0-9_][\w.:/@+-]{0,127}$")
# characters cmd.exe treats specially: an argument that holds one is never passed to a .cmd/.bat file
CMD_UNSAFE = re.compile(r'[&|<>^%!"\r\n]')

# the environment a CLI gets: system basics, home and app-data folders (where each CLI keeps its login), proxies
BASE_ENV = ("PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "HOME", "USERPROFILE", "HOMEDRIVE",
            "HOMEPATH", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "TEMP", "TMP",
            "TMPDIR", "LANG", "LC_ALL", "USERNAME", "USER", "LOGNAME", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
            "XDG_STATE_HOME", "XDG_CACHE_HOME", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE",
            "NODE_EXTRA_CA_CERTS")
CLI_ENV = {
    "claude_code": ("CLAUDE_CONFIG_DIR", "CLAUDE_CODE_GIT_BASH_PATH"),
    "codex": ("CODEX_HOME",),
    "gemini": ("GEMINI_CLI_HOME", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"),
    "copilot": ("COPILOT_HOME", "XDG_CONFIG_HOME"),
    # the login is in the OS keyring (Windows Credential Manager); on Linux the keyring is reached over D-Bus.
    # GEMINI_API_KEY, AGY_ADC_AUTH and GOOGLE_GEMINI_BASE_URL are never passed: they switch away from his login.
    "antigravity": ("DBUS_SESSION_BUS_ADDRESS",),
}
SECRET_NAME = re.compile(r"(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)", re.I)


def cli_env(cli_kind: str, environ: Mapping[str, str]) -> dict[str, str]:
    """The minimal environment for one CLI. Names compare case-insensitively (Windows); nothing that looks like a
    key, token or password is ever passed, even if it is in the list."""
    keep = {k.upper() for k in BASE_ENV + CLI_ENV.get(cli_kind, ())}
    out = {}
    for k, v in environ.items():
        if k.upper() in keep and not SECRET_NAME.search(k):
            out[k] = v
    out["NO_COLOR"] = "1"
    return out


def build_argv(cli_kind: str, launcher: list[str], model: str = "", aux_dir: str = "") -> list[str]:
    """The full command line. launcher is the resolved program (["C:\\...\\claude.exe"] or [node, script]).
    aux_dir: a temporary folder (not the working folder) that holds the Antigravity CLI's settings file."""
    if cli_kind not in CLI_KINDS:
        raise ValueError(f"unknown CLI {cli_kind}")
    model = (model or "").strip()
    if model and not MODEL_RE.match(model):
        raise ValueError("bad model name")
    a = list(launcher)
    if cli_kind == "claude_code":
        a += ["-p", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--disable-slash-commands",
              "--no-session-persistence", "--permission-mode", "dontAsk", "--max-turns", "1",
              "--system-prompt", SYSTEM_LINE]
        if model:
            a += ["--model", model]
    elif cli_kind == "codex":
        a += ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--ignore-user-config",
              "--ignore-rules", "--color", "never", "--json", "-c", "features.shell_tool=false",
              "-c", "web_search=disabled", "-c", "approval_policy=never"]
        if model:
            a += ["-m", model]
        a += [INSTRUCTION]
    elif cli_kind == "gemini":
        a += ["-p", INSTRUCTION, "--output-format", "json", "--approval-mode", "default", "-e", "none",
              "--allowed-mcp-server-names", "tt-none"]
        if model:
            a += ["-m", model]
    elif cli_kind == "copilot":
        a += ["-s", "--no-ask-user"]
        if model:
            a += ["--model", model]
    elif cli_kind == "antigravity":
        if not aux_dir:
            raise ValueError("the Antigravity CLI needs its settings file")
        join = ntpath.join if ("\\" in aux_dir or re.match(r"^[A-Za-z]:", aux_dir)) else posixpath.join
        a += ["--input-format", "stream-json", "--output-format", "stream-json", "--settings",
              join(aux_dir, AGY_SETTINGS_FILE), "--sandbox", "--disable-slash-commands"]
        if model:
            a += ["--model", model]
    return a


def needs_aux_dir(cli_kind: str) -> bool:
    return cli_kind == "antigravity"


def aux_files(cli_kind: str) -> dict[str, str]:
    """Files the CLI reads from aux_dir: name -> text."""
    if cli_kind == "antigravity":
        return {AGY_SETTINGS_FILE: json.dumps(AGY_SETTINGS, indent=1)}
    return {}


def stdin_bytes(cli_kind: str, prompt: str) -> bytes:
    """What goes on the CLI's stdin: the transcript itself, or for the Antigravity CLI one stream-json user event
    (the instruction first, then the transcript), newline-terminated."""
    if cli_kind == "antigravity":
        ev = {"event": "user", "message": {"content": f"{INSTRUCTION}\n\n<stdin>\n{prompt}\n</stdin>"}}
        return (json.dumps(ev, ensure_ascii=False) + "\n").encode("utf-8")
    return prompt.encode("utf-8")


def display_command(cli_kind: str, model: str = "") -> str:
    """The command as he would type it (shown in settings; never parsed back)."""
    import shlex

    aux = "<temp>" if needs_aux_dir(cli_kind) else ""
    return " ".join(shlex.quote(x) for x in build_argv(cli_kind, [EXE[cli_kind]], model, aux))


# ----- finding the program (PATH, common install folders, npm .cmd shims) ---------------------------------
def windows_extra_dirs(environ: Mapping[str, str]) -> list[str]:
    """Where the official installers put the CLIs on Windows, for when the engine's PATH does not have them."""
    env = {k.upper(): v for k, v in environ.items()}
    out = []
    if env.get("APPDATA"):
        out.append(ntpath.join(env["APPDATA"], "npm"))  # npm install -g
    if env.get("USERPROFILE"):
        out += [ntpath.join(env["USERPROFILE"], ".local", "bin"),  # Claude Code native installer
                ntpath.join(env["USERPROFILE"], ".bun", "bin")]
    if env.get("LOCALAPPDATA"):
        out += [ntpath.join(env["LOCALAPPDATA"], "Microsoft", "WinGet", "Links"),
                ntpath.join(env["LOCALAPPDATA"], "agy", "bin"),  # Antigravity CLI installer (install.ps1 / .cmd)
                ntpath.join(env["LOCALAPPDATA"], "Programs", "OpenAI", "Codex", "bin"),  # Codex standalone installer
                ntpath.join(env["LOCALAPPDATA"], "Programs", "nodejs")]
    if env.get("PROGRAMFILES"):
        out.append(ntpath.join(env["PROGRAMFILES"], "nodejs"))
    return out


def posix_extra_dirs(environ: Mapping[str, str]) -> list[str]:
    home = environ.get("HOME") or ""
    return ([posixpath.join(home, ".local", "bin"), posixpath.join(home, ".npm-global", "bin"),
             posixpath.join(home, ".bun", "bin")] if home else []) + ["/usr/local/bin", "/opt/homebrew/bin"]


def resolve_executable(name: str, environ: Mapping[str, str], windows: bool,
                       is_file: Callable[[str], bool]) -> Optional[str]:
    """The full path of a CLI: PATH first, then the common install folders. On Windows .exe wins over .cmd/.bat
    (npm makes claude.cmd, codex.cmd, gemini.cmd shims). Pure: is_file says whether a path exists."""
    env = {k.upper(): v for k, v in environ.items()}
    sep, join = (";", ntpath.join) if windows else (":", posixpath.join)
    dirs = [d.strip().strip('"') for d in (env.get("PATH") or "").split(sep) if d.strip()]
    dirs += windows_extra_dirs(environ) if windows else posix_extra_dirs(environ)
    exts = [".exe", ".cmd", ".bat"] if windows else [""]
    seen = set()
    for d in dirs:
        key = d.lower() if windows else d
        if key in seen:
            continue
        seen.add(key)
        for e in exts:
            p = join(d, name + e)
            if is_file(p):
                return p
    return None


# the program the shim hands its arguments to: the quoted path right before %* (not the IF EXIST node.exe check)
_SHIM_TARGET = re.compile(r'"%(?:~?dp0)%\\?([^"%]+?\.(?:js|mjs|cjs|exe))"\s*%\*', re.I)


def parse_npm_shim(text: str, shim_path: str) -> Optional[tuple[str, str]]:
    """An npm cmd-shim runs `"%_prog%" "%dp0%\\node_modules\\...\\cli.js" %*`. Returns (kind, target path):
    kind "node" for a script, "exe" for a native program; None when the file is not such a shim."""
    m = _SHIM_TARGET.search(text or "")
    if not m:
        return None
    rel = m.group(1).lstrip("\\")
    target = ntpath.normpath(ntpath.join(ntpath.dirname(shim_path), rel))
    return ("exe" if target.lower().endswith(".exe") else "node", target)


def launcher_for(path: str, windows: bool, read_text: Callable[[str], str], is_file: Callable[[str], bool],
                 environ: Mapping[str, str]) -> tuple[list[str], bool]:
    """How to start a resolved CLI without a shell. Returns (argv prefix, via_cmd): via_cmd is True when the only way
    left is the .cmd file itself, whose arguments cmd.exe parses again (then no argument may hold a special
    character; see check_cmd_args)."""
    if not windows or not path.lower().endswith((".cmd", ".bat")):
        return [path], False
    try:
        shim = parse_npm_shim(read_text(path), path)
    except OSError:
        shim = None
    if shim:
        kind, target = shim
        if is_file(target):
            if kind == "exe":
                return [target], False
            local_node = ntpath.join(ntpath.dirname(path), "node.exe")
            node = local_node if is_file(local_node) else resolve_executable("node", environ, True, is_file)
            if node and node.lower().endswith(".exe"):
                return [node, target], False
    return [path], True


def check_cmd_args(args: Iterable[str]) -> None:
    for a in args:
        if CMD_UNSAFE.search(a):
            raise ValueError("an argument holds a character that a .cmd file can't take safely")


# ----- reading the answer ---------------------------------------------------------------------------------
class CLIFailure(Exception):
    def __init__(self, message: str, code: str = "unknown"):
        super().__init__(message)
        self.code = code


def _json_lines(text: str) -> list[dict[str, Any]]:
    out = []
    for line in (text or "").splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            v = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(v, dict):
            out.append(v)
    return out


def _last_json_object(text: str) -> Optional[dict[str, Any]]:
    t = (text or "").strip()
    if not t:
        return None
    try:
        v = json.loads(t)
        return v if isinstance(v, dict) else None
    except json.JSONDecodeError:
        pass
    # a warning line before the JSON: take the JSON from the first "{" at the start of a line
    i = t.find("\n{")
    while i != -1:
        try:
            v = json.loads(t[i + 1:])
            return v if isinstance(v, dict) else None
        except json.JSONDecodeError:
            i = t.find("\n{", i + 1)
    lines = _json_lines(t)
    return lines[-1] if lines else None


def parse_output(cli_kind: str, stdout: str, stderr: str, returncode: int) -> dict[str, Any]:
    """{"text", "tokens_in", "tokens_out", "cache_read"} or CLIFailure with a classified code."""
    from .presets import classify_error

    def fail(msg: str) -> CLIFailure:
        msg = (msg or "").strip() or f"exited {returncode} with no output"
        return CLIFailure(msg[:600], classify_error(msg, cli=True))

    if cli_kind == "claude_code":
        d = _last_json_object(stdout)
        if d is None:
            raise fail(stderr or stdout)
        if d.get("is_error") or d.get("subtype") not in (None, "success"):
            raise fail(str(d.get("result") or d.get("error") or stderr or "Claude Code reported an error"))
        u = d.get("usage") or {}
        read = int(u.get("cache_read_input_tokens") or 0)
        write = int(u.get("cache_creation_input_tokens") or 0)
        return {"text": str(d.get("result") or "").strip(), "tokens_in": int(u.get("input_tokens") or 0) + read + write,
                "tokens_out": int(u.get("output_tokens") or 0), "cache_read": read}
    if cli_kind == "codex":
        events = _json_lines(stdout)
        text, usage, errors = "", {}, []
        for e in events:
            t = e.get("type")
            if t == "item.completed" and isinstance(e.get("item"), dict) and e["item"].get("type") == "agent_message":
                text = str(e["item"].get("text") or "")
            elif t == "turn.completed":
                usage = e.get("usage") or {}
            elif t == "turn.failed":
                errors.append(str((e.get("error") or {}).get("message") or "turn failed"))
            elif t == "error":
                errors.append(str(e.get("message") or "error"))
        if errors and not text:
            raise fail("; ".join(errors))
        if not events:
            raise fail(stderr or stdout)
        if returncode != 0 and not text:
            raise fail(stderr or "; ".join(errors))
        return {"text": text.strip(), "tokens_in": int(usage.get("input_tokens") or 0),
                "tokens_out": int(usage.get("output_tokens") or 0), "cache_read": int(usage.get("cached_input_tokens") or 0)}
    if cli_kind == "gemini":
        d = _last_json_object(stdout)
        if d is None:
            raise fail(stderr or stdout)
        if d.get("error"):
            err = d["error"]
            raise fail(str(err.get("message") if isinstance(err, dict) else err))
        if returncode != 0 and not d.get("response"):
            raise fail(stderr or "Gemini CLI failed")
        ti = to = cr = 0
        models = ((d.get("stats") or {}).get("models") or {}) if isinstance(d.get("stats"), dict) else {}
        for m in models.values() if isinstance(models, dict) else []:
            tok = (m or {}).get("tokens") or {}
            ti += int(tok.get("prompt") or 0)
            to += int(tok.get("candidates") or 0)
            cr += int(tok.get("cached") or 0)
        return {"text": str(d.get("response") or "").strip(), "tokens_in": ti, "tokens_out": to, "cache_read": cr}
    if cli_kind == "antigravity":
        events = _json_lines(stdout)
        result = next((e.get("result") for e in reversed(events) if e.get("event") == "result"
                       and isinstance(e.get("result"), dict)), None)
        if result is None:
            raise fail(stderr or stdout)
        status = str(result.get("status") or "")
        if status != "SUCCESS":
            why = str(result.get("error") or "").strip()
            if not why:
                why = (f"the run ended with status {status or 'none'}"
                       + (" (it waited for an answer that headless mode can't give)" if status == "WAITING" else ""))
            raise fail(why + (f"; {stderr.strip()[:200]}" if stderr.strip() else ""))
        text = str(result.get("response") or "")
        if not text.strip():
            text = "".join(str((e.get("step_update") or {}).get("text_delta") or "") for e in events
                           if e.get("event") == "step_update" and (e.get("step_update") or {}).get("step_type") == "agent_response")
        u = result.get("usage") or {}
        return {"text": text.strip(), "tokens_in": int(u.get("input_tokens") or 0),
                "tokens_out": int(u.get("output_tokens") or 0), "cache_read": int(u.get("cache_read_tokens") or 0)}
    # copilot (and any plain-text CLI)
    if returncode != 0:
        raise fail(stderr or stdout)
    return {"text": (stdout or "").strip(), "tokens_in": 0, "tokens_out": 0, "cache_read": 0}
