"""One interface for every AI provider. Internal message format = OpenAI chat format.

- openai_compatible: OpenAI, OpenRouter, Ollama (/v1), Google Gemini's OpenAI endpoint, LM Studio,
  DeepSeek, Groq, or your own proxy: anything that speaks /chat/completions.
- anthropic: the Messages API, converted to/from the internal format.
- cli: a local command that uses a subscription login (for example Claude Code's `claude -p`).
  It has no native tool calling, so the agent uses the text tool protocol with it.
"""
from __future__ import annotations

import asyncio
import json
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


class ProviderError(RuntimeError):
    pass


class Provider:
    def __init__(self, cfg: AIProviderConfig, api_key: Optional[str] = None, client: Optional[httpx.AsyncClient] = None):
        self.cfg = cfg
        self.api_key = api_key if api_key is not None else secrets.get_secret(cfg.key_ref)
        self.client = client

    async def chat(self, messages: list[dict[str, Any]], tools: list[dict[str, Any]]) -> ChatResult:
        raise NotImplementedError

    async def _post(self, url: str, headers: dict[str, str], body: dict[str, Any]) -> dict[str, Any]:
        own = self.client is None
        client = self.client or httpx.AsyncClient(timeout=120)
        try:
            r = await client.post(url, headers=headers, json=body)
        except httpx.HTTPError as e:
            raise ProviderError(f"{self.cfg.label or self.cfg.id}: cannot reach {url}: {e}") from e
        finally:
            if own:
                await client.aclose()
        if r.status_code >= 400:
            raise ProviderError(f"{self.cfg.label or self.cfg.id}: HTTP {r.status_code}: {r.text[:400]}")
        return r.json()


class OpenAICompatible(Provider):
    async def chat(self, messages, tools):
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        body: dict[str, Any] = {"model": self.cfg.model, "messages": messages,
                                "max_tokens": self.cfg.max_output_tokens}
        if tools:
            body["tools"] = [{"type": "function", "function": t} for t in tools]
            body["tool_choice"] = "auto"
        data = await self._post(self.cfg.base_url.rstrip("/") + "/chat/completions", headers, body)
        try:
            choice = data["choices"][0]
            msg = choice["message"]
        except (KeyError, IndexError) as e:
            raise ProviderError(f"unexpected response: {str(data)[:300]}") from e
        calls = []
        for tc in msg.get("tool_calls") or []:
            args = tc.get("function", {}).get("arguments") or "{}"
            try:
                parsed = json.loads(args) if isinstance(args, str) else dict(args)
            except json.JSONDecodeError:
                parsed = {"_unparsed": args}
            calls.append(ToolCall(id=tc.get("id") or f"call_{len(calls)}", name=tc["function"]["name"], arguments=parsed))
        usage = data.get("usage") or {}
        return ChatResult(text=msg.get("content") or "", tool_calls=calls, tokens_in=usage.get("prompt_tokens", 0),
                          tokens_out=usage.get("completion_tokens", 0), raw_stop=choice.get("finish_reason") or "")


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
        body: dict[str, Any] = {"model": self.cfg.model, "max_tokens": self.cfg.max_output_tokens, "messages": msgs}
        if system:
            body["system"] = system
        if tools:
            body["tools"] = [{"name": t["name"], "description": t.get("description", ""),
                              "input_schema": t.get("parameters", {"type": "object"})} for t in tools]
        data = await self._post((self.cfg.base_url or "https://api.anthropic.com").rstrip("/") + "/v1/messages",
                                headers, body)
        text = "".join(b.get("text", "") for b in data.get("content", []) if b.get("type") == "text")
        calls = [ToolCall(id=b["id"], name=b["name"], arguments=b.get("input") or {})
                 for b in data.get("content", []) if b.get("type") == "tool_use"]
        u = data.get("usage") or {}
        return ChatResult(text=text, tool_calls=calls, tokens_in=u.get("input_tokens", 0),
                          tokens_out=u.get("output_tokens", 0), raw_stop=data.get("stop_reason") or "")


class CLIProvider(Provider):
    """Runs a local CLI (subscription login) with the conversation as plain text on stdin."""

    async def chat(self, messages, tools):
        if not self.cfg.command:
            raise ProviderError("no command set for this CLI provider")
        prompt = render_transcript(messages)
        # Run in an empty folder with a minimal environment: the CLI only answers text, it gets no
        # access to this app's files or secrets (tool results it reads may contain injected text).
        import os
        import tempfile
        keep = ("PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "TEMP", "TMP", "LANG")
        env = {k: v for k, v in os.environ.items() if k in keep}
        with tempfile.TemporaryDirectory(prefix="tt-cli-") as cwd:
            try:
                proc = await asyncio.create_subprocess_exec(
                    *shlex.split(self.cfg.command, posix=True), stdin=asyncio.subprocess.PIPE, cwd=cwd, env=env,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
            except FileNotFoundError as e:
                raise ProviderError(f"command not found: {self.cfg.command.split()[0]}") from e
            try:
                out, err = await asyncio.wait_for(proc.communicate(prompt.encode("utf-8")), timeout=300)
            except asyncio.TimeoutError as e:
                proc.kill()
                await proc.wait()
                raise ProviderError("the CLI did not answer in 5 minutes") from e
        if proc.returncode != 0:
            raise ProviderError(f"CLI exited {proc.returncode}: {err.decode('utf-8', 'replace')[:300]}")
        return ChatResult(text=out.decode("utf-8", "replace").strip())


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
