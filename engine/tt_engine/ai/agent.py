"""Agent loop: model <-> tools, with audit log, budget caps (monthly and daily), a provider fallback chain,
a numeric grounding check with one automatic revise round, and a text tool protocol for models without
native tool calling (CLI subscriptions, small local models).

Events yielded by ask():
  text           {"text"}                                 visible model text (the final answer comes once, after the check)
  tool           {"name", "args"}                         a tool is about to run
  tool_result    {"name", "result"}                       its (shortened) result
  analysis       {"analysis": {...}}                      a saved analysis, drawn as a card in the chat
  pending_action {"action": {...}}                        a persistent action waiting for his confirm click
  grounding      {"stage": "revise"|"final", "ok", "checked", "unverified"}
  fallback       {"from", "to", "reason"}                 the chosen provider failed or is over budget
  usage          {"tokens_in", "tokens_out", "cost_usd", ...}  cost of this answer
  done           {"session_id"}
"""
from __future__ import annotations

import datetime as dt
import json
import re
import uuid
from typing import Any, AsyncIterator, Callable, Optional

from ..config import AIConfig, AIProviderConfig
from ..db import Store, now_ms
from . import grounding as gr
from .prompt import BASE_PROMPT, build_system_prompt_ex
from .providers import ChatResult, Provider, ProviderError, ToolCall, make_provider
from .services import get_routing
from .tools import TOOL_SPECS, ToolBox

SYSTEM_PROMPT = BASE_PROMPT  # the base rules; build_system_prompt adds instructions, skills, knowledge, memory

TEXT_TOOL_PROTOCOL = """You can call tools. To call one, reply with ONLY a fenced block, nothing else:
```tool
{"name": "<tool name>", "args": { ... }}
```
You will get the result in the next message. When you are done, answer normally without a tool block.
Tools (JSON schema):
"""

_TOOL_BLOCK = re.compile(r"```tool\s*(\{.*?\})\s*```", re.S)


def parse_text_tool_calls(text: str) -> list[ToolCall]:
    calls = []
    for i, m in enumerate(_TOOL_BLOCK.finditer(text or "")):
        try:
            d = json.loads(m.group(1))
            args = d.get("args", d.get("arguments")) or {}
            if not isinstance(d["name"], str) or not isinstance(args, dict):
                continue
            calls.append(ToolCall(id=f"txt_{i}_{uuid.uuid4().hex[:6]}", name=d["name"], arguments=args))
        except (json.JSONDecodeError, KeyError, TypeError):
            continue
    return calls


def to_text_protocol(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """History for a model without native tools: tool calls become ```tool blocks, results become user messages."""
    out: list[dict[str, Any]] = []
    for m in messages:
        if m["role"] == "assistant" and m.get("tool_calls"):
            blocks = []
            for tc in m["tool_calls"]:
                args = tc["function"]["arguments"]
                args = json.loads(args) if isinstance(args, str) else args
                blocks.append("```tool\n" + json.dumps({"name": tc["function"]["name"], "args": args}, ensure_ascii=False) + "\n```")
            text = ((m.get("content") or "") + "\n" + "\n".join(blocks)).strip()
            out.append({"role": "assistant", "content": text})
        elif m["role"] == "tool":
            out.append({"role": "user", "content": f"[tool result {m.get('name', '')}]\n{m.get('content') or ''}"})
        else:
            out.append(m)
    return out


class BudgetExceeded(RuntimeError):
    pass


def provider_cost(p: Optional[AIProviderConfig], tokens_in: int, tokens_out: int) -> float:
    if p is None:
        return 0.0
    return (tokens_in or 0) / 1e6 * p.price_in_per_mtok + (tokens_out or 0) / 1e6 * p.price_out_per_mtok


def is_free(p: AIProviderConfig) -> bool:
    """No USD cost per token (Ollama, LM Studio, a CLI subscription): never blocked by a budget cap."""
    return not p.price_in_per_mtok and not p.price_out_per_mtok


def spend_since(store: Store, cfg: AIConfig, start_ms: int) -> float:
    rows = store.query("SELECT provider, SUM(tokens_in) AS ti, SUM(tokens_out) AS tout FROM ai_calls "
                       "WHERE kind='model' AND time_ms>=? GROUP BY provider", (int(start_ms),))
    prices = {p.id: p for p in cfg.providers}
    return round(sum(provider_cost(prices.get(r["provider"]), r["ti"] or 0, r["tout"] or 0) for r in rows), 4)


def month_start_ms() -> int:
    start = dt.datetime.now(dt.timezone.utc).replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    return int(start.timestamp() * 1000)


def day_start_ms() -> int:
    """Midnight of the PC's local day (Dhaka on Junait's PC)."""
    local = dt.datetime.now().astimezone()
    return int(local.replace(hour=0, minute=0, second=0, microsecond=0).timestamp() * 1000)


def month_spend(store: Store, cfg: AIConfig) -> float:
    return spend_since(store, cfg, month_start_ms())


def day_spend(store: Store, cfg: AIConfig) -> float:
    return spend_since(store, cfg, day_start_ms())


def looks_local(p: AIProviderConfig) -> bool:
    url = (p.base_url or "").lower()
    return "11434" in url or "ollama" in url or "ollama" in (p.id + " " + p.label).lower()


def fallback_chain(store: Store, cfg: AIConfig, primary: AIProviderConfig) -> list[AIProviderConfig]:
    """The chosen provider, then the fallback list from AI settings, ending at a local Ollama provider if one is set up."""
    routing = get_routing(store)
    by_id = {p.id: p for p in cfg.providers}
    chain = [primary]
    for pid in routing["fallback"]:
        p = by_id.get(pid)
        if p is not None and all(c.id != p.id for c in chain):
            chain.append(p)
    if routing["auto_ollama"]:
        for p in cfg.providers:
            if looks_local(p) and p.kind == "openai_compatible" and all(c.id != p.id for c in chain):
                chain.append(p)
                break
    return chain


class Agent:
    def __init__(self, engine: Any, ai_cfg: AIConfig, provider_cfg: AIProviderConfig, provider: Optional[Provider] = None,
                 ui_call=None, account_id: str = "", chart: Optional[dict[str, Any]] = None, max_rounds: int = 12,
                 dry_run: bool = False, tool_overrides: Optional[dict[str, Any]] = None, session_prefix: str = "ai",
                 provider_factory: Optional[Callable[[AIProviderConfig], Provider]] = None,
                 allowed_tools: Optional[frozenset[str]] = None, role_prompt: str = "", grounding: bool = True,
                 fallback: bool = True, fallback_providers: Optional[list[AIProviderConfig]] = None):
        self.engine = engine
        self.store: Store = engine.store
        self.ai_cfg = ai_cfg
        self.primary_cfg = provider_cfg
        self.pcfg = provider_cfg
        self.factory = provider_factory or make_provider
        self.provider = provider or self.factory(provider_cfg)
        self._providers: dict[str, Provider] = {provider_cfg.id: self.provider}
        self.max_rounds = max_rounds
        self.allowed_tools = allowed_tools
        self.role_prompt = role_prompt
        self.grounding = grounding
        self.use_fallback = fallback
        self.fallback_providers = fallback_providers  # None: the chain from AI settings (evals pass their own)
        self.session_id = f"{session_prefix}-{uuid.uuid4().hex[:10]}"
        self.tools = ToolBox(engine, ui_call, account_id or next(iter(engine.accounts), ""), chart or {},
                             session_id=self.session_id, dry_run=dry_run, overrides=tool_overrides, allowed=allowed_tools)
        self.prompt_stats: dict[str, Any] = {}
        self.grounding_text = ""  # the trusted part of the system prompt (no AI-written memory or notes)
        self.extra_source_objects: list[Any] = []  # deep analysis: the passes' tool results ground the judge
        self.last_grounding: Optional[gr.GroundingResult] = None
        self.last_usage: dict[str, Any] = {}
        self._turn_text = ""
        self.messages: list[dict[str, Any]] = [{"role": "system", "content": self.system_prompt("")}]

    # ----- prompt and tools ------------------------------------------------------------------------
    def tool_specs(self) -> list[dict[str, Any]]:
        if self.allowed_tools is None:
            return TOOL_SPECS
        return [t for t in TOOL_SPECS if t["name"] in self.allowed_tools]

    def system_prompt(self, user_text: str) -> str:
        """Rebuilt for every question: pinned knowledge/memory plus memory relevant to this question."""
        sym = (self.tools.chart or {}).get("symbol")
        try:
            system, self.prompt_stats, self.grounding_text = build_system_prompt_ex(self.store, user_text, sym)
        except Exception as e:  # noqa: BLE001 - a broken knowledge store must not stop the chat
            system, self.prompt_stats = BASE_PROMPT, {"error": f"{type(e).__name__}: {e}"}
            self.grounding_text = BASE_PROMPT
        if self.role_prompt:
            system += "\n\n" + self.role_prompt
        if not self.pcfg.native_tools:
            system += "\n\n" + TEXT_TOOL_PROTOCOL + json.dumps(self.tool_specs(), ensure_ascii=False, separators=(",", ":"))
        return system

    def _audit(self, kind: str, name: str = "", args: Any = None, result: Any = None, ti: int = 0, tout: int = 0) -> None:
        self.store.execute(
            "INSERT INTO ai_calls(session_id,time_ms,provider,model,kind,name,args,result,tokens_in,tokens_out) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)",
            (self.session_id, now_ms(), self.pcfg.id, self.pcfg.model, kind, name,
             json.dumps(args, default=str)[:4000] if args is not None else None,
             json.dumps(result, default=str)[:4000] if result is not None else None, ti, tout))

    # ----- budget and fallback ---------------------------------------------------------------------
    def _check_budget(self, p: Optional[AIProviderConfig] = None) -> None:
        p = p or self.pcfg
        if is_free(p):
            return
        cap = self.ai_cfg.monthly_budget_usd
        if cap and month_spend(self.store, self.ai_cfg) >= cap:
            raise BudgetExceeded(f"monthly AI budget ${cap:g} is used up")
        daily = get_routing(self.store)["daily_budget_usd"]
        if daily and day_spend(self.store, self.ai_cfg) >= daily:
            raise BudgetExceeded(f"daily AI budget ${daily:g} is used up (resets at local midnight)")

    def _use(self, p: AIProviderConfig) -> None:
        if p.id not in self._providers:
            self._providers[p.id] = self.factory(p)
        self.pcfg, self.provider = p, self._providers[p.id]
        self.messages[0] = {"role": "system", "content": self.system_prompt(self._turn_text)}

    def chain(self) -> list[AIProviderConfig]:
        """Providers to try from the current one on: his choice, the fallback list, then local Ollama."""
        if not self.use_fallback:
            return [self.pcfg]
        if self.fallback_providers is not None:
            full = [self.primary_cfg] + [p for p in self.fallback_providers if p.id != self.primary_cfg.id]
        else:
            full = fallback_chain(self.store, self.ai_cfg, self.primary_cfg)
        ids = [p.id for p in full]
        return full[ids.index(self.pcfg.id):] if self.pcfg.id in ids else [self.pcfg]

    async def _model_call(self) -> tuple[ChatResult, list[dict[str, Any]]]:
        chain = self.chain()
        events: list[dict[str, Any]] = []
        last: Optional[Exception] = None
        errors: list[Exception] = []
        for i, p in enumerate(chain):
            if i > 0:
                prev = self.pcfg.id
                try:
                    self._use(p)
                except Exception as e:  # noqa: BLE001 - e.g. a missing key for the next provider
                    last = ProviderError(f"{p.label or p.id}: {e}")
                    errors.append(last)
                    continue
                events.append({"type": "fallback", "from": prev, "to": p.id, "label": p.label or p.id,
                               "reason": str(last)[:240] if last else ""})
            try:
                self._check_budget(p)
                msgs = self.messages if p.native_tools else to_text_protocol(self.messages)
                res = await self.provider.chat(msgs, self.tool_specs() if p.native_tools else [])
                return res, events
            except (ProviderError, BudgetExceeded) as e:
                last = e
                errors.append(e)
                self._audit("error", p.model, None, {"error": str(e)[:500]})
        assert last is not None
        if len(errors) == 1:
            raise last
        msg = "; then ".join(str(e)[:300] for e in errors)
        if all(isinstance(e, BudgetExceeded) for e in errors):
            raise BudgetExceeded(msg)
        raise ProviderError(f"every provider in the fallback chain failed: {msg}")

    # ----- grounding -------------------------------------------------------------------------------
    def grounding_sources(self) -> gr.Sources:
        # the trusted part of the system prompt, plus the role prompt this agent was given (not AI-written)
        texts = [self.grounding_text, self.role_prompt] + list(self.tools.user_texts)
        objs = gr.call_objects(self.tools.calls) + list(self.extra_source_objects)
        return gr.build_sources(texts, objs)

    def check_numbers(self, text: str) -> gr.GroundingResult:
        return gr.check(text, self.grounding_sources())

    # ----- the loop --------------------------------------------------------------------------------
    async def ask(self, user_text: str, image_b64: Optional[str] = None,
                  context_blocks: Optional[list[str]] = None) -> AsyncIterator[dict[str, Any]]:
        """context_blocks: extra data blocks for this question (deep analysis reports); they are not his words."""
        if self.pcfg.id != self.primary_cfg.id:
            self._use(self.primary_cfg)  # each question starts at the provider he chose
        text_for_model = user_text
        if context_blocks:
            text_for_model = user_text + "\n\n" + "\n".join(context_blocks)
        content: Any = text_for_model
        if image_b64 and self.pcfg.vision:
            content = [{"type": "text", "text": text_for_model},
                       {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{image_b64}"}}]
        self.tools.user_texts.append(user_text)
        self._turn_text = user_text
        self.messages[0] = {"role": "system", "content": self.system_prompt(user_text)}
        self.messages.append({"role": "user", "content": content})
        usage: dict[str, Any] = {"type": "usage", "tokens_in": 0, "tokens_out": 0, "cost_usd": 0.0, "model_calls": 0,
                                 "providers": [], "priced": False}
        draft: Optional[str] = None
        draft_check: Optional[gr.GroundingResult] = None

        def finish_usage() -> dict[str, Any]:
            usage["cost_usd"] = round(usage["cost_usd"], 6)
            usage["provider"], usage["model"] = self.pcfg.id, self.pcfg.model
            try:
                usage["day_spend_usd"] = day_spend(self.store, self.ai_cfg)
                usage["month_spend_usd"] = month_spend(self.store, self.ai_cfg)
            except Exception:  # noqa: BLE001 - spend totals are informative only
                pass
            self.last_usage = dict(usage)
            return usage

        for _ in range(self.max_rounds):
            try:
                res, evs = await self._model_call()
            except (ProviderError, BudgetExceeded):
                if draft is None:
                    raise
                break  # the revise round failed: send the draft with its warning marks
            for e in evs:
                yield e
            usage["tokens_in"] += res.tokens_in
            usage["tokens_out"] += res.tokens_out
            usage["cost_usd"] += provider_cost(self.pcfg, res.tokens_in, res.tokens_out)
            usage["model_calls"] += 1
            usage["priced"] = usage["priced"] or not is_free(self.pcfg)
            if self.pcfg.id not in usage["providers"]:
                usage["providers"].append(self.pcfg.id)
            self._audit("model", self.pcfg.model, None, {"text": res.text[:500], "calls": [c.name for c in res.tool_calls]},
                        res.tokens_in, res.tokens_out)
            calls = res.tool_calls if self.pcfg.native_tools else parse_text_tool_calls(res.text)
            if not calls:
                text = res.text or ""
                if self.grounding:
                    if not text.strip() and draft is not None:
                        break  # an empty revision: keep the draft
                    g = self.check_numbers(text)
                    if not g.ok and draft is None:
                        draft, draft_check = text, g
                        self.messages.append({"role": "assistant", "content": text})
                        self.messages.append({"role": "user", "content": gr.revise_message(g.unverified)})
                        self._audit("grounding", "revise", None, {"unverified": g.unverified})
                        yield {"type": "grounding", "stage": "revise", "ok": False, "checked": g.checked,
                               "unverified": g.unverified}
                        continue
                    self.last_grounding = g
                self.messages.append({"role": "assistant", "content": text})
                yield {"type": "text", "text": text}
                if self.grounding and self.last_grounding is not None:
                    if not self.last_grounding.ok:
                        self._audit("grounding", "unverified", None, {"unverified": self.last_grounding.unverified})
                    yield {**self.last_grounding.to_event(), "stage": "final", "revised": draft is not None}
                yield finish_usage()
                yield {"type": "done", "session_id": self.session_id}
                return
            visible = _TOOL_BLOCK.sub("", res.text).strip() if not self.pcfg.native_tools else res.text
            self.messages.append({"role": "assistant", "content": visible or None, "tool_calls": [
                {"id": c.id, "type": "function", "function": {"name": c.name, "arguments": json.dumps(c.arguments)}}
                for c in calls]})
            if visible:
                yield {"type": "text", "text": visible}
            for c in calls:
                yield {"type": "tool", "name": c.name, "args": c.arguments}
                out = await self.tools.run(c.name, c.arguments)
                image = None
                if c.name == "chart_screenshot" and isinstance(out, dict) and out.get("png_base64"):
                    image = out.pop("png_base64")
                    out = {"ok": True, "note": "chart image attached in the next message"}
                if isinstance(out, dict):
                    card = out.pop("card", None)
                    if card:
                        yield {"type": "analysis", "analysis": card}
                    action = out.pop("pending_action", None)
                    if action:
                        yield {"type": "pending_action", "action": action}
                self._audit("tool", c.name, c.arguments, out)
                yield {"type": "tool_result", "name": c.name, "result": _short(out)}
                self.messages.append({"role": "tool", "tool_call_id": c.id, "name": c.name,
                                      "content": json.dumps(out, default=str)[:20000]})
                if image and self.pcfg.vision:
                    self.messages.append({"role": "user", "content": [
                        {"type": "text", "text": "Chart screenshot:"},
                        {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{image}"}}]})
        if draft is not None and draft_check is not None:
            # out of rounds (or the model failed) during the revise round: the draft goes out with its warning marks
            self.messages.append({"role": "assistant", "content": draft})
            self.last_grounding = draft_check
            self._audit("grounding", "unverified", None, {"unverified": draft_check.unverified})
            yield {"type": "text", "text": draft}
            yield {**draft_check.to_event(), "stage": "final", "revised": False}
        else:
            yield {"type": "text", "text": "(tool-এর সীমা শেষ, এখানেই থামলাম)"}
        yield finish_usage()
        yield {"type": "done", "session_id": self.session_id}


def _short(x: Any) -> Any:
    s = json.dumps(x, default=str)
    return x if len(s) < 1500 else json.loads(json.dumps({"summary": s[:1500] + "…"}))
