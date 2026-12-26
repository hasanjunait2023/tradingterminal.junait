"""One interface for every AI provider. Internal message format = OpenAI chat format.

- openai_compatible: OpenAI, OpenRouter, Ollama (/v1), Google Gemini's OpenAI endpoint, LM Studio,
  DeepSeek, Groq, or your own proxy: anything that speaks /chat/completions.
- anthropic: the Messages API, converted to/from the internal format.
- cli: a local command that uses a subscription login (for example Claude Code's `claude -p`).
  It has no native tool calling, so the agent uses the text tool protocol with it.

Prompt caching: the Anthropic path marks the stable prefix with cache_control (the tool list, the stable part of the
system prompt, and the newest message so a multi-round tool loop reads its own history from the cache). OpenAI-
compatible providers cache long prefixes automatically; their usage reports prompt_tokens_details.cached_tokens.
ChatResult.tokens_in is always the whole prompt, cached tokens included; cache_read and cache_write say how many of
them were read from or written to the cache, so the budget can price them at the provider's discounted rate.

A system message may carry "_cache_prefix" (characters of its content that stay the same between questions); keys
that start with "_" are internal and never sent to a provider.
"""
from __future__ import annotations

import asyncio
import json
import re
import shlex
from typing import Any, Optional

import httpx
from pydantic import BaseModel, Field

from ..config import AIProviderConfig
from .. import secrets


class ToolCall(BaseModel):
    id: str
    name: str
    arguments: dict[str, Any] = Field(default_factory=dict)


class ChatResult(BaseModel):
    text: str = ""
    tool_calls: list[ToolCall] = Field(default_factory=list)
    tokens_in: int = 0
    tokens_out: int = 0
    raw_stop: str = ""
    cache_read: int = 0   # prompt tokens read from the provider's cache (part of tokens_in)
    cache_write: int = 0  # prompt tokens written to the cache (part of tokens_in; Anthropic bills them at 1.25x)
    # the model that really answered, when the endpoint is a router that says so (FreeLLMAPI's X-Routed-Via header,
    # "<platform>/<model>"); "" otherwise
    served_by: str = ""


_ROUTED_VIA = re.compile(r"^[\w.:/@+~-]{1,120}$")


def clean_routed_via(value: Optional[str]) -> str:
    """A router's X-Routed-Via value as plain "<platform>/<model>" text, or "" when it holds anything else (it is
    shown in the chat and written to the audit log)."""
    v = (value or "").strip()[:120]
    return v if _ROUTED_VIA.match(v) else ""


# price factors of cached prompt tokens relative to the normal input price: Anthropic documents 0.1x for reads and
# 1.25x for 5-minute writes. OpenAI-compatible discounts differ by model (0.1x-0.5x), so 0.5x is used: the budget
# never undercounts.
CACHE_PRICE = {"anthropic": (0.1, 1.25), "openai_compatible": (0.5, 1.0), "cli": (1.0, 1.0)}


def public_messages(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Messages without the internal "_" keys."""
    return [{k: v for k, v in m.items() if not str(k).startswith("_")} for m in messages]


class ProviderError(RuntimeError):
    """code: why it failed (presets.CODES: not_logged_in, bad_key, model_not_found, server_down, rate_limit, timeout,
    not_installed, bad_reply, unknown). The fallback chain moves on for every code; the connection test explains it."""

    def __init__(self, message: str = "", code: str = "", status: Optional[int] = None):
        super().__init__(message)
        self.status = status
        if not code:
            from .presets import classify_error
            code = classify_error(message, status)
        self.code = code


class Provider:
    def __init__(self, cfg: AIProviderConfig, api_key: Optional[str] = None, client: Optional[httpx.AsyncClient] = None):
        self.cfg = cfg
        self.api_key = api_key if api_key is not None else secrets.get_secret(cfg.key_ref)
        self.client = client
        self.last_headers: dict[str, str] = {}

    async def chat(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> ChatResult:
        raise NotImplementedError

    async def _post(self, url: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        own = self.client is None
        # a server on this PC (FreeLLMAPI, Ollama, LM Studio...) is called directly: never through a proxy from the
        # environment or the Windows proxy settings, which would get its key and every prompt over plain http
        client = self.client or httpx.AsyncClient(timeout=float(self.cfg.timeout_s or 120),
                                                  trust_env=not _is_loopback_url(url))
        name = self.cfg.label or self.cfg.id
        shown = url.split("?", 1)[0]
        try:
            r = await client.post(url, headers=headers, json=body)
        except httpx.TimeoutException as e:
            raise ProviderError(f"{name}: no answer from {shown} in time", code="timeout") from e
        except httpx.HTTPError as e:
            raise ProviderError(f"{name}: cannot reach {shown}: {type(e).__name__}", code="server_down") from e
        finally:
            if own:
                await client.aclose()
        self.last_headers = {k.lower(): v for k, v in r.headers.items()}
        if r.status_code >= 400:
            raise ProviderError(f"{name}: HTTP {r.status_code}: {r.text[:400]}", status=r.status_code)
        try:
            return r.json()
        except ValueError as e:
            raise ProviderError(f"{name}: the answer is not JSON: {r.text[:200]}", code="bad_reply") from e


def _is_loopback_url(url: str) -> bool:
    from urllib.parse import urlparse

    from .presets import is_loopback_host

    try:
        return is_loopback_host(urlparse(url).hostname or "")
    except ValueError:
        return False


def chat_url(cfg: AIProviderConfig) -> str:
    """Azure OpenAI: {endpoint}/openai/deployments/{deployment}/chat/completions?api-version=...; every other
    OpenAI-compatible server: {base_url}/chat/completions."""
    if cfg.azure_deployment:
        from urllib.parse import quote
        return (f"{cfg.base_url.rstrip('/')}/openai/deployments/{quote(cfg.azure_deployment, safe='')}/chat/completions"
                f"?api-version={quote(cfg.api_version or '2024-10-21', safe='')}")
    return cfg.base_url.rstrip("/") + "/chat/completions"


class OpenAICompatible(Provider):
    async def chat(self, messages, tools):
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            if self.cfg.azure_deployment:
                headers["api-key"] = self.api_key  # Azure OpenAI's key header
            else:
                headers["Authorization"] = f"Bearer {self.api_key}"
        body: dict[str, Any] = {"model": self.cfg.model, "messages": public_messages(messages),
                                "max_tokens": self.cfg.max_output_tokens}
        if tools:
            body["tools"] = [{"type": "function", "function": t} for t in tools]
            body["tool_choice"] = "auto"
        data = await self._post(chat_url(self.cfg), headers, body)
        try:
            choice = data["choices"][0]
            msg = choice["message"]
        except (KeyError, IndexError) as e:
            raise ProviderError(f"unexpected response: {str(data)[:300]}", code="bad_reply") from e
        calls = []
        for tc in msg.get("tool_calls") or []:
            args = tc.get("function", {}).get("arguments") or "{}"
            try:
                parsed = json.loads(args) if isinstance(args, str) else dict(args)
            except json.JSONDecodeError:
                parsed = {"_unparsed": args}
            calls.append(ToolCall(id=tc.get("id") or f"call_{len(calls)}", name=tc["function"]["name"], arguments=parsed))
        usage = data.get("usage") or {}
        details = usage.get("prompt_tokens_details") or {}
        cached = details.get("cached_tokens") if isinstance(details, dict) else 0
        return ChatResult(text=msg.get("content") or "", tool_calls=calls, tokens_in=usage.get("prompt_tokens", 0) or 0,
                          tokens_out=usage.get("completion_tokens", 0) or 0, raw_stop=choice.get("finish_reason") or "",
                          cache_read=int(cached or 0), served_by=clean_routed_via(self.last_headers.get("x-routed-via")))


def system_blocks(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The system prompt as Anthropic text blocks: the stable prefix (marked for the cache) and the part that changes
    with each question (memory relevant to it), so the cached prefix survives a new question."""
    blocks: list[dict[str, Any]] = []
    for m in messages:
        if m["role"] != "system" or not isinstance(m["content"], str) or not m["content"]:
            continue
        text = m["content"]
        cut = m.get("_cache_prefix")
        if isinstance(cut, int) and 0 < cut < len(text):
            blocks.append({"type": "text", "text": text[:cut], "cache_control": {"type": "ephemeral"}})
            blocks.append({"type": "text", "text": text[cut:]})
        else:
            blocks.append({"type": "text", "text": text, "cache_control": {"type": "ephemeral"}})
    # at most 4 cache breakpoints per request: tools, system and the newest message use 3
    marked = [b for b in blocks if "cache_control" in b]
    for b in marked[:-1]:
        b.pop("cache_control", None)
    return blocks


def mark_last_message(msgs: list[dict[str, Any]]) -> None:
    """Cache breakpoint on the newest message's last block, so the next round of a tool loop reads the whole
    conversation so far from the cache."""
    if not msgs:
        return
    content = msgs[-1].get("content")
    if isinstance(content, list) and content:
        last = content[-1]
        if last.get("type") in ("text", "tool_result", "image") and (last.get("type") != "text" or last.get("text")):
            last["cache_control"] = {"type": "ephemeral"}


def to_anthropic(messages: list[dict[str, Any]]) -> tuple[str, list[dict[str, Any]]]:
    system = "\n\n".join(m["content"] for m in messages if m["role"] == "system" and isinstance(m["content"], str))
    out: list[dict[str, Any]] = []

    def parts(content: Any) -> list[dict[str, Any]]:
        if isinstance(content, str):
            return [{"type": "text", "text": content}] if content else []
        blocks = []
        for p in content or []:
            if p.get("type") == "text":
                blocks.append({"type": "text", "text": p["text"]})
            elif p.get("type") == "image_url":
                url = p["image_url"]["url"]
                if url.startswith("data:"):
                    head, b64 = url.split(",", 1)
                    media = head[5:].split(";")[0]
                    blocks.append({"type": "image", "source": {"type": "base64", "media_type": media, "data": b64}})
        return blocks

    for m in messages:
        role = m["role"]
        if role == "system":
            continue
        if role == "tool":
            block = {"type": "tool_result", "tool_use_id": m["tool_call_id"], "content": m.get("content") or ""}
            if out and out[-1]["role"] == "user" and all(b.get("type") == "tool_result" for b in out[-1]["content"]):
                out[-1]["content"].append(block)
            else:
                out.append({"role": "user", "content": [block]})
            continue
        if role == "assistant":
            blocks = parts(m.get("content"))
            for tc in m.get("tool_calls") or []:
                args = tc["function"]["arguments"]
                blocks.append({"type": "tool_use", "id": tc["id"], "name": tc["function"]["name"],
                               "input": json.loads(args) if isinstance(args, str) else args})
            out.append({"role": "assistant", "content": blocks or [{"type": "text", "text": ""}]})
            continue
        out.append({"role": "user", "content": parts(m.get("content"))})
    return system, out


class Anthropic(Provider):
    async def chat(self, messages, tools):
        system, msgs = to_anthropic(messages)
        headers = {"Content-Type": "application/json", "anthropic-version": "2023-06-01"}
        if self.api_key:
            headers["x-api-key"] = self.api_key
        mark_last_message(msgs)
        body: dict[str, Any] = {"model": self.cfg.model, "max_tokens": self.cfg.max_output_tokens, "messages": msgs}
        if system:
            body["system"] = system_blocks(messages)
        if tools:
            body["tools"] = [{"name": t["name"], "description": t.get("description", ""),
                              "input_schema": t.get("parameters", {"type": "object"})} for t in tools]
            body["tools"][-1]["cache_control"] = {"type": "ephemeral"}  # caches the whole tool list
        data = await self._post((self.cfg.base_url or "https://api.anthropic.com").rstrip("/") + "/v1/messages",
                                headers, body)
        text = "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
        calls = [ToolCall(id=b["id"], name=b["name"], arguments=b.get("input") or {})
                 for b in data.get("content", []) if b.get("type") == "tool_use"]
        u = data.get("usage") or {}
        read, write = int(u.get("cache_read_input_tokens") or 0), int(u.get("cache_creation_input_tokens") or 0)
        # Anthropic's input_tokens counts only the uncached part; tokens_in here is the whole prompt
        return ChatResult(text=text, tool_calls=calls, tokens_in=int(u.get("input_tokens") or 0) + read + write,
                          tokens_out=int(u.get("output_tokens") or 0), raw_stop=data.get("stop_reason") or "",
                          cache_read=read, cache_write=write)


class CLIProvider(Provider):
    """Runs a local CLI (subscription login) with the conversation as plain text on stdin.

    With cli_kind (an official CLI from the presets) the app builds the command: no tools, read-only, JSON output,
    the npm .cmd shim resolved to node + script on Windows (cli_support.py). Without it, `command` runs as written
    and its stdout is the answer (settings files from before the presets)."""

    def launch(self, aux_dir: str = "") -> tuple[list[str], dict[str, str]]:
        """(argv, env) for this entry. Raises ProviderError(code=not_installed) when the program is not found.
        aux_dir: the temporary folder with the files the CLI reads (cli_support.aux_files), outside its cwd."""
        import os
        import sys

        from . import cli_support as cs

        windows = sys.platform == "win32"

        def read_text(path: str) -> str:
            with open(path, encoding="utf-8", errors="replace") as f:
                return f.read(20000)

        kind = self.cfg.cli_kind
        if kind:
            name = cs.EXE.get(kind)
            if not name:
                raise ProviderError(f"unknown CLI {kind}", code="not_installed")
            path = cs.resolve_executable(name, os.environ, windows, os.path.isfile)
            if not path:
                raise ProviderError(f"{self.cfg.label or self.cfg.id}: `{name}` not found on this PC", code="not_installed")
            launcher, via_cmd = cs.launcher_for(path, windows, read_text, os.path.isfile, os.environ)
            try:
                argv = cs.build_argv(kind, launcher, self.cfg.model, aux_dir)
                if via_cmd:
                    cs.check_cmd_args(argv[1:])
            except ValueError as e:
                raise ProviderError(str(e), code="unknown") from e
            return argv, cs.cli_env(kind, os.environ)
        if not self.cfg.command:
            raise ProviderError("no command set for this CLI provider", code="not_installed")
        # On Windows a path like C:\... keeps its backslashes: posix parsing would drop them; non-posix
        # keeps the quotes around an argument, so a quoted part is unquoted.
        parts = shlex.split(self.cfg.command, posix=not windows)
        if windows:
            parts = [p[1:-1] if len(p) >= 2 and p[0] == p[-1] == '"' else p for p in parts]
        path = cs.resolve_executable(parts[0], os.environ, windows, os.path.isfile) if not os.path.isabs(parts[0]) else parts[0]
        if not path:
            raise ProviderError(f"command not found: {parts[0]}", code="not_installed")
        launcher, via_cmd = cs.launcher_for(path, windows, read_text, os.path.isfile, os.environ)
        if via_cmd:
            try:
                cs.check_cmd_args(parts[1:])
            except ValueError as e:
                raise ProviderError(str(e), code="unknown") from e
        return launcher + parts[1:], cs.cli_env("", os.environ)

    async def chat(self, messages, tools):
        import os
        import tempfile

        from . import cli_support as cs

        prompt = render_transcript(messages)
        timeout = float(self.cfg.timeout_s or 300)
        kind = self.cfg.cli_kind
        # Run in an empty folder with a minimal environment: the CLI only answers text, it gets no
        # access to this app's files or secrets (tool results it reads may contain injected text). A CLI that reads
        # a settings file of ours (the Antigravity CLI) gets it in a second folder, so the working folder stays empty.
        with tempfile.TemporaryDirectory(prefix="tt-cli-") as cwd, \
                tempfile.TemporaryDirectory(prefix="tt-cli-cfg-") as aux:
            if kind and cs.needs_aux_dir(kind):
                for name, text in cs.aux_files(kind).items():
                    with open(os.path.join(aux, name), "w", encoding="utf-8") as f:
                        f.write(text)
            argv, env = self.launch(aux)
            try:
                proc = await asyncio.create_subprocess_exec(
                    *argv, stdin=asyncio.subprocess.PIPE, cwd=cwd, env=env,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            except (FileNotFoundError, PermissionError, OSError) as e:
                raise ProviderError(f"{self.cfg.label or self.cfg.id}: cannot start {argv[0]}: {type(e).__name__}",
                                    code="not_installed") from e
            try:
                out, err = await asyncio.wait_for(proc.communicate(cs.stdin_bytes(kind, prompt)), timeout=timeout)
            except asyncio.TimeoutError as e:
                await _kill(proc)
                raise ProviderError(f"{self.cfg.label or self.cfg.id}: the CLI did not answer in {timeout:g} s",
                                    code="timeout") from e
            except BaseException:
                # the chat was cancelled (window closed, Stop, engine shutting down): the CLI must not keep running
                # on its own, and on Windows its folder can't be removed while it runs in it
                await _kill(proc)
                raise
        stdout, stderr = out.decode("utf-8", "replace"), err.decode("utf-8", "replace")
        if not self.cfg.cli_kind:
            if proc.returncode != 0:
                raise ProviderError(f"CLI exited {proc.returncode}: {stderr[:300]}", code="")
            return ChatResult(text=stdout.strip())
        try:
            r = cs.parse_output(self.cfg.cli_kind, stdout, stderr, proc.returncode or 0)
        except cs.CLIFailure as e:
            raise ProviderError(f"{self.cfg.label or self.cfg.id}: {e}", code=e.code) from e
        return ChatResult(text=r["text"], tokens_in=r["tokens_in"], tokens_out=r["tokens_out"], cache_read=r["cache_read"])


async def _kill(proc: Any) -> None:
    if proc.returncode is None:
        try:
            proc.kill()
        except ProcessLookupError:
            pass
    try:
        await asyncio.shield(asyncio.wait_for(proc.wait(), 10))
    except BaseException:  # noqa: BLE001 - best effort: the kill was sent
        pass


def render_transcript(messages: list[dict[str, Any]]) -> str:
    lines = []
    for m in messages:
        c = m.get("content")
        if isinstance(c, list):
            c = "\n".join(p.get("text", "[image]") for p in c)
        if m["role"] == "tool":
            lines.append(f"[tool result {m.get('name', '')}]\n{c}")
        elif m["role"] == "assistant" and m.get("tool_calls"):
            for tc in m["tool_calls"]:
                lines.append(f"ASSISTANT called tool:\n```tool\n{json.dumps({'name': tc['function']['name'], 'args': json.loads(tc['function']['arguments'])})}\n```")
            if c:
                lines.append(f"ASSISTANT: {c}")
        else:
            lines.append(f"{m['role'].upper()}: {c}")
    lines.append("ASSISTANT:")
    return "\n\n".join(lines)


def make_provider(cfg: AIProviderConfig, api_key: Optional[str] = None, client: Optional[httpx.AsyncClient] = None) -> Provider:
    if cfg.kind == "anthropic":
        return Anthropic(cfg, api_key, client)
    if cfg.kind == "cli":
        return CLIProvider(cfg, api_key or "", client)
    return OpenAICompatible(cfg, api_key, client)
