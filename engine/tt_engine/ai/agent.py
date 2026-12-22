"""Agent loop: model <-> tools, with audit log, budget caps (monthly and daily), a provider fallback chain,
a numeric grounding check with one automatic revise round, and a text tool protocol for models without
native tool calling (CLI subscriptions, small local models).

Events yielded by ask():
  text           {"text"}                                 visible model text (the final answer comes once, after the check)
  tool           {"name", "args"}                         a tool is about to run
  tool_result    {"name", "result"}                       its (shortened) result
  analysis       {"analysis": {...}}                      a saved analysis, drawn as a card in the chat
  pending_action {"action": {...}}                        a persistent action waiting for his confirm click
  grounding      {"stage": "revise"|"final", "ok", "checked", "unverified", "marks"}  marks: per-figure sources
  news           {"items": [...]}                          headlines for his eyes only (never fed back to the model)
  compaction     {"removed_messages", "tokens_before", "tokens_after", ...}  older turns were summarised
  fallback       {"from", "to", "reason", "code"}         the chosen provider failed or is over budget (code: presets.CODES)
  tool_format    {"stage": "retry", "errors"}             a text-protocol tool block could not be read; one corrected retry
  usage          {"tokens_in", "tokens_out", "cost_usd", "cache_read", "cache_write", "cache_saved_usd", "route", "fallbacks",
                  "routes": {route: {"cost_usd", "model_calls", "provider", "model"}}, "route_notes", ...}
  done           {"session_id"}

Per-route models (model_routes.py): the agent answers on its route's model (chat, deep, brief, evals); its side calls
use their own routes (news reader, compaction). A route whose provider can't be used falls back to the chat model
and the usage event's route_notes say so. A route can have its own daily cap.

Every model and tool call is written to the hash-chained audit log (audit.py). The answer's numbers carry source
marks: which tool call (and audit row) each one was matched to.
"""
from __future__ import annotations

import datetime as dt
import json
import re
import uuid
from typing import Any, AsyncIterator, Callable, Optional

from ..config import AIConfig, AIProviderConfig
from ..db import Store
from . import audit
from . import compaction as cmp
from . import grounding as gr
from . import model_routes as mr
from .prompt import BASE_PROMPT, build_system_prompt_ex
from .providers import CACHE_PRICE, ChatResult, Provider, ProviderError, ToolCall, make_provider
from .services import get_routing
from .tools import TOOL_SPECS, ToolBox

SYSTEM_PROMPT = BASE_PROMPT  # the base rules; build_system_prompt adds instructions, skills, knowledge, memory

REMOTE_NOTE = ("This message reached you through remote access (Junait's phone or another device, not the PC). From "
               "here create_alert, save_note and remember never act at once: each becomes a card he confirms later on "
               "the PC. Tell him that it waits for his Confirm on the PC.")

TEXT_TOOL_PROTOCOL = """You can call tools. To call one, reply with ONLY a fenced block, nothing else:
```tool
{"name": "<tool name>", "args": { ... }}
```
You will get the result in the next message. When you are done, answer normally without a tool block.
Tools (JSON schema):
"""

_TOOL_BLOCK = re.compile(r"```tool\s*(\{.*?\})\s*```", re.S)
_TOOL_FENCE = re.compile(r"```tool\b(.*?)(```|\Z)", re.S)
MAX_TOOL_FORMAT_RETRIES = 1

TOOL_FORMAT_NOTE = ("[Automatic tool-format check] Your last reply had a ```tool block the app could not read: {errors}. "
                    "To call a tool, reply with ONLY one fenced block, exactly like this:\n```tool\n"
                    "{{\"name\": \"<tool name>\", \"args\": {{ ... }}}}\n```\nThe JSON must be valid (double quotes, no "
                    "comments, no trailing commas). If you do not need a tool, answer normally without a tool block.")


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


def parse_text_tool_calls_strict(text: str) -> tuple[list[ToolCall], list[str]]:
    """Every ```tool block: the calls that parse, and a short reason for each block that doesn't (bad JSON, no name,
    args not an object, a block that is never closed). A reply with no tool block has neither."""
    calls: list[ToolCall] = []
    errors: list[str] = []
    for i, m in enumerate(_TOOL_FENCE.finditer(text or "")):
        body, closed = m.group(1).strip(), bool(m.group(2))
        if not closed:
            errors.append(f"block {i + 1} is not closed with ```")
            continue
        try:
            d = json.loads(body)
        except json.JSONDecodeError as e:
            errors.append(f"block {i + 1} is not valid JSON ({e.msg})")
            continue
        if not isinstance(d, dict):
            errors.append(f"block {i + 1} is not a JSON object")
            continue
        name = d.get("name")
        args = d.get("args", d.get("arguments", {}))
        if args is None:
            args = {}
        if not isinstance(name, str) or not name.strip():
            errors.append(f"block {i + 1} has no tool name")
            continue
        if not isinstance(args, dict):
            errors.append(f"block {i + 1}: args must be an object")
            continue
        calls.append(ToolCall(id=f"txt_{i}_{uuid.uuid4().hex[:6]}", name=name.strip(), arguments=args))
    return calls, errors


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


def provider_cost(p: Optional[AIProviderConfig], tokens_in: int, tokens_out: int, cache_read: int = 0,
                  cache_write: int = 0) -> float:
    """USD for one call. tokens_in is the whole prompt; the cached part is priced at the provider's cache rate."""
    if p is None:
        return 0.0
    rf, wf = CACHE_PRICE.get(p.kind, (1.0, 1.0))
    read, write = max(0, cache_read or 0), max(0, cache_write or 0)
    plain = max(0, (tokens_in or 0) - read - write)
    return ((plain + read * rf + write * wf) / 1e6 * p.price_in_per_mtok
            + (tokens_out or 0) / 1e6 * p.price_out_per_mtok)


def cache_saving(p: Optional[AIProviderConfig], cache_read: int, cache_write: int) -> float:
    """USD saved by the cache on one call: reads at the discount, minus the write premium."""
    if p is None:
        return 0.0
    rf, wf = CACHE_PRICE.get(p.kind, (1.0, 1.0))
    return ((cache_read or 0) * (1 - rf) - (cache_write or 0) * (wf - 1)) / 1e6 * p.price_in_per_mtok


def is_free(p: AIProviderConfig) -> bool:
    """No USD cost per token (Ollama, LM Studio, a CLI subscription): never blocked by a budget cap."""
    return not p.price_in_per_mtok and not p.price_out_per_mtok


def _spend_rows(store: Store, start_ms: int, by_route: bool = False) -> list[dict[str, Any]]:
    audit.ensure_columns(store)
    route = f", {mr.ROUTE_SQL} AS route" if by_route else ""
    return store.query(f"SELECT provider, model{route}, SUM(tokens_in) AS ti, SUM(tokens_out) AS tout, SUM(cache_read) AS cr, "
                       "SUM(cache_write) AS cw FROM ai_calls WHERE kind='model' AND time_ms>=? GROUP BY provider, model"
                       + (", route" if by_route else ""), (int(start_ms),))


def _row_cost(r: dict[str, Any], prices: dict[tuple[str, str], AIProviderConfig], by_id: dict[str, AIProviderConfig]) -> float:
    """A route's model override is priced at its own prices (when he gave them), the rest at the provider entry's."""
    p = mr.price_for(prices, by_id, r["provider"], r["model"])
    return provider_cost(p, r["ti"] or 0, r["tout"] or 0, r["cr"] or 0, r["cw"] or 0)


def spend_since(store: Store, cfg: AIConfig, start_ms: int) -> float:
    prices, by_id = mr.price_map(store, cfg), {p.id: p for p in cfg.providers}
    return round(sum(_row_cost(r, prices, by_id) for r in _spend_rows(store, start_ms)), 4)


def route_spend_since(store: Store, cfg: AIConfig, start_ms: int) -> dict[str, float]:
    """USD per route since start_ms (every route present)."""
    prices, by_id = mr.price_map(store, cfg), {p.id: p for p in cfg.providers}
    out = {r: 0.0 for r in mr.ROUTES}
    for r in _spend_rows(store, start_ms, by_route=True):
        out[r["route"]] = out.get(r["route"], 0.0) + _row_cost(r, prices, by_id)
    return {k: round(v, 4) for k, v in out.items()}


def cache_saved_since(store: Store, cfg: AIConfig, start_ms: int) -> dict[str, Any]:
    """Prompt-cache tokens and the USD they saved since start_ms (priced providers only)."""
    audit.ensure_columns(store)
    rows = store.query("SELECT provider, SUM(cache_read) AS cr, SUM(cache_write) AS cw, SUM(tokens_in) AS ti FROM ai_calls "
                       "WHERE kind='model' AND time_ms>=? GROUP BY provider", (int(start_ms),))
    prices = {p.id: p for p in cfg.providers}
    saved = sum(cache_saving(prices.get(r["provider"]), r["cr"] or 0, r["cw"] or 0) for r in rows
                if prices.get(r["provider"]) is not None and not is_free(prices[r["provider"]]))
    ti = sum(r["ti"] or 0 for r in rows)
    cr = sum(r["cr"] or 0 for r in rows)
    return {"cache_read_tokens": cr, "cache_write_tokens": sum(r["cw"] or 0 for r in rows),
            "cached_share": round(cr / ti, 3) if ti else None, "saved_usd": round(saved, 4)}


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
                 fallback: bool = True, fallback_providers: Optional[list[AIProviderConfig]] = None,
                 context_budget: Optional[int] = None, keep_turns: Optional[int] = None, route: str = "chat",
                 route_note: str = "", side_routes: bool = True):
        """route: the kind of work this agent does (chat, deep, brief, evals): its daily cap and spend line.
        route_note: why the route's own provider was not used (shown once in the usage event).
        side_routes: the news reader and compaction use their own routes (False: offline evals, which must never
        reach a real provider: compaction on this agent's model, the news reader is the rule parser)."""
        self.engine = engine
        self.store: Store = engine.store
        self.ai_cfg = ai_cfg
        self.primary_cfg = provider_cfg
        self.pcfg = provider_cfg
        self.factory = provider_factory or make_provider
        self.provider = provider or self.factory(provider_cfg)
        # keyed by provider id; "id::model" when a route uses another model of the same provider entry
        self._providers: dict[str, Provider] = {}
        self._providers[self._pkey(provider_cfg)] = self.provider
        self.route = route if route in mr.ROUTES else "chat"
        self.side_routes = side_routes
        self._route_notes: list[str] = [route_note] if route_note else []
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
        self._remote = False
        self._turn_starts: list[int] = []  # index of each of his questions in self.messages (compaction cuts there)
        self.compactions = 0
        self.context_budget = context_budget  # None: AI settings > Routing (evals pass a small one)
        self.keep_turns = keep_turns or cmp.KEEP_TURNS
        self._side_usage: list[tuple[AIProviderConfig, ChatResult, str]] = []
        self._tool_results: dict[str, Any] = {}  # tool_call_id -> full result (compaction copies exact values)
        self._fallbacks: list[dict[str, Any]] = []  # this turn's provider switches, for the usage event
        self.tools.news_reader = self._news_reader_call()
        self.messages: list[dict[str, Any]] = [self._system_message("")]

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
        if self._remote:
            system += "\n\n" + REMOTE_NOTE
        if not self.pcfg.native_tools:
            system += "\n\n" + TEXT_TOOL_PROTOCOL + json.dumps(self.tool_specs(), ensure_ascii=False, separators=(",", ":"))
        return system

    def _system_message(self, user_text: str) -> dict[str, Any]:
        """The system message, with the length of its stable prefix for prompt caching (never sent as a field)."""
        content = self.system_prompt(user_text)
        msg: dict[str, Any] = {"role": "system", "content": content}
        cut = self.prompt_stats.get("cache_prefix_chars")
        if isinstance(cut, int) and 0 < cut <= len(content):
            msg["_cache_prefix"] = cut
        return msg

    def _audit(self, kind: str, name: str = "", args: Any = None, result: Any = None, ti: int = 0, tout: int = 0,
               cache_read: int = 0, cache_write: int = 0, provider: Optional[AIProviderConfig] = None) -> int:
        p = provider or self.pcfg
        return audit.append(self.store, self.session_id, p.id, p.model, kind, name, args, result, ti, tout,
                            cache_read, cache_write)

    # ----- no-tools side calls: the news reader and the compaction summary ---------------------------
    def _pkey(self, p: AIProviderConfig) -> str:
        entry = next((x for x in self.ai_cfg.providers if x.id == p.id), None)
        return p.id if entry is None or entry.model == p.model else f"{p.id}::{p.model}"

    def _prov(self, p: AIProviderConfig) -> Provider:
        key = self._pkey(p)
        if key not in self._providers:
            self._providers[key] = self.factory(p)
        return self._providers[key]

    def _note(self, text: str) -> None:
        if text and text not in self._route_notes:
            self._route_notes.append(text)

    async def _side_call(self, p: AIProviderConfig, prov: Provider, messages: list[dict[str, Any]], name: str) -> str:
        """One call with NO tools (budget-checked and audited); its text is the only output. name is the route's
        audit name (news_reader, compaction), which is how spend per route is counted."""
        self._check_budget(p, mr.SIDE_NAMES.get(name, self.route))
        res = await prov.chat(messages, [])
        self._audit("model", name, None, {"text": res.text[:500], "calls": []}, res.tokens_in, res.tokens_out,
                    res.cache_read, res.cache_write, provider=p)
        self._side_usage.append((p, res, mr.SIDE_NAMES.get(name, self.route)))
        return res.text or ""

    def _side_route(self, route: str) -> mr.Resolved:
        """The provider for a side call: its route, "same as chat" = the model answering now."""
        if not self.side_routes:
            return mr.Resolved(route, None if route == "news" else self.pcfg, "rules" if route == "news" else "chat")
        try:
            return mr.resolve(self.store, self.ai_cfg, route, chat=self.pcfg)
        except Exception as e:  # noqa: BLE001 - a broken routing row must not stop the chat
            return mr.Resolved(route, None if route == "news" else self.pcfg, "chat",
                               f"{mr.ROUTE_LABELS[route]}: routing unreadable ({type(e).__name__})")

    def _news_reader_call(self):
        """The quarantined news reader: the news route's provider (no tools), or None (the rule parser, when the
        route is the rule parser as this chat starts). The provider itself is resolved at each call."""
        if self.side_routes and not get_routing(self.store)["routes"]["news"]["provider_id"]:
            return None

        async def call(messages: list[dict[str, Any]]) -> str:
            r = self._side_route("news")
            self._note(r.note)
            if r.cfg is None:
                raise ProviderError(r.note or "the news reader is the rule parser")  # newsreader falls back to rules
            prov = self.provider if (r.cfg.id, r.cfg.model) == (self.pcfg.id, self.pcfg.model) else self._prov(r.cfg)
            return await self._side_call(r.cfg, prov, messages, "news_reader")
        return call if self.side_routes else None

    async def _maybe_compact(self) -> Optional[dict[str, Any]]:
        try:
            budget = int(self.context_budget or get_routing(self.store)["context_budget_tokens"])
        except Exception:  # noqa: BLE001
            budget = cmp.DEFAULT_BUDGET
        if cmp.estimate_tokens(self.messages) <= budget:
            return None

        async def summarize(msgs: list[dict[str, Any]]) -> str:
            r = self._side_route("compaction")
            self._note(r.note)
            p = r.cfg or self.pcfg
            prov = self.provider if (p.id, p.model) == (self.pcfg.id, self.pcfg.model) else self._prov(p)
            return await self._side_call(p, prov, msgs, "compaction")
        out = await cmp.compact(self.messages, self._turn_starts, budget, summarize, self.keep_turns, self._tool_results)
        if out is None:
            return None
        self.messages, self._turn_starts = out["messages"], out["turn_starts"]
        live = {m.get("tool_call_id") for m in self.messages if m.get("role") == "tool"}
        self._tool_results = {k: v for k, v in self._tool_results.items() if k in live}
        self.compactions += 1
        self._audit("compaction", "context", None, out["event"])
        return out["event"]

    # ----- budget and fallback ---------------------------------------------------------------------
    def _check_budget(self, p: Optional[AIProviderConfig] = None, route: Optional[str] = None) -> None:
        p = p or self.pcfg
        if is_free(p):
            return
        cap = self.ai_cfg.monthly_budget_usd
        if cap and month_spend(self.store, self.ai_cfg) >= cap:
            raise BudgetExceeded(f"monthly AI budget ${cap:g} is used up")
        routing = get_routing(self.store)
        daily = routing["daily_budget_usd"]
        if daily and day_spend(self.store, self.ai_cfg) >= daily:
            raise BudgetExceeded(f"daily AI budget ${daily:g} is used up (resets at local midnight)")
        route = route or self.route
        rcap = routing["routes"].get(route, {}).get("daily_budget_usd") or 0
        if rcap and route_spend_since(self.store, self.ai_cfg, day_start_ms()).get(route, 0.0) >= rcap:
            raise BudgetExceeded(f"the daily budget for {mr.ROUTE_LABELS.get(route, route)} (${rcap:g}) is used up "
                                 "(resets at local midnight)")

    def _use(self, p: AIProviderConfig) -> None:
        self.pcfg, self.provider = p, self._prov(p)
        self.messages[0] = self._system_message(self._turn_text)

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
                ev = {"type": "fallback", "from": prev, "to": p.id, "label": p.label or p.id,
                      "reason": str(last)[:240] if last else "",
                      "code": getattr(last, "code", "budget" if isinstance(last, BudgetExceeded) else "")}
                events.append(ev)
                self._fallbacks.append({k: ev[k] for k in ("from", "to", "reason", "code")})
            try:
                self._check_budget(p)
                msgs = self.messages if p.native_tools else to_text_protocol(self.messages)
                res = await self.provider.chat(msgs, self.tool_specs() if p.native_tools else [])
                return res, events
            except (ProviderError, BudgetExceeded) as e:
                last = e
                errors.append(e)
                self._audit("error", p.model, None, {"error": str(e)[:500]}, provider=p)
        assert last is not None
        if len(errors) == 1:
            raise last
        msg = "; then ".join(str(e)[:300] for e in errors)
        if all(isinstance(e, BudgetExceeded) for e in errors):
            raise BudgetExceeded(msg)
        raise ProviderError(f"every provider in the fallback chain failed: {msg}")

    # ----- grounding -------------------------------------------------------------------------------
    def grounding_sources(self) -> gr.Sources:
        # the trusted part of the system prompt, plus the role prompt this agent was given (not AI-written); each
        # source carries a label so the answer's numbers can show where they came from
        texts = [(t, {"kind": "message"}) for t in self.tools.user_texts]
        texts += [(self.grounding_text, {"kind": "knowledge"}), (self.role_prompt, {"kind": "role"})]
        objs = gr.labeled_call_objects(self.tools.calls) + [(o, {"kind": "deep_pass"}) for o in self.extra_source_objects]
        return gr.build_labeled_sources(texts, objs)

    def check_numbers(self, text: str) -> gr.GroundingResult:
        return gr.check(text, self.grounding_sources())

    # ----- the loop --------------------------------------------------------------------------------
    async def ask(self, user_text: str, image_b64: Optional[str] = None,
                  context_blocks: Optional[list[str]] = None, remote: bool = False) -> AsyncIterator[dict[str, Any]]:
        """context_blocks: extra data blocks for this question (deep analysis reports); they are not his words.
        remote: the message came through the remote gateway (his phone): persistent actions only as cards."""
        self._remote = bool(remote)
        self.tools.remote = self._remote
        self._side_usage = []
        self._fallbacks = []
        tool_format_failures = 0
        if self.pcfg.id != self.primary_cfg.id:
            self._use(self.primary_cfg)  # each question starts at the provider he chose
        try:
            ev = await self._maybe_compact()
        except BudgetExceeded:
            ev = None  # over budget: the plain path below raises the readable error
        if ev:
            yield ev
        text_for_model = user_text
        if context_blocks:
            text_for_model = user_text + "\n\n" + "\n".join(context_blocks)
        content: Any = text_for_model
        if image_b64 and self.pcfg.vision:
            content = [{"type": "text", "text": text_for_model},
                       {"type": "image_url", "image_url": {"url": f"data:image/png;base64,{image_b64}"}}]
        self.tools.user_texts.append(user_text)
        self._turn_text = user_text
        self.messages[0] = self._system_message(user_text)
        self._turn_starts.append(len(self.messages))
        self.messages.append({"role": "user", "content": content})
        usage: dict[str, Any] = {"type": "usage", "tokens_in": 0, "tokens_out": 0, "cost_usd": 0.0, "model_calls": 0,
                                 "providers": [], "priced": False, "cache_read": 0, "cache_write": 0,
                                 "cache_saved_usd": 0.0, "route": self.route, "routes": {}}
        draft: Optional[str] = None
        draft_check: Optional[gr.GroundingResult] = None

        def finish_usage() -> dict[str, Any]:
            for sp, sr, sroute in self._side_usage:  # news reader and compaction calls of this turn
                add_usage(sp, sr, sroute)
            self._side_usage = []
            for v in usage["routes"].values():
                v["cost_usd"] = round(v["cost_usd"], 6)
            if self._route_notes:
                usage["route_notes"] = list(self._route_notes)
                self._route_notes = []  # each note is shown once
            if self._fallbacks:
                usage["fallbacks"] = list(self._fallbacks)  # which provider failed, why, and who answered instead
                self._fallbacks = []
            usage["cost_usd"] = round(usage["cost_usd"], 6)
            usage["cache_saved_usd"] = round(usage["cache_saved_usd"], 6)
            usage["provider"], usage["model"] = self.pcfg.id, self.pcfg.model
            try:
                usage["day_spend_usd"] = day_spend(self.store, self.ai_cfg)
                usage["month_spend_usd"] = month_spend(self.store, self.ai_cfg)
            except Exception:  # noqa: BLE001 - spend totals are informative only
                pass
            self.last_usage = dict(usage)
            return usage

        def add_usage(p: AIProviderConfig, res: ChatResult, route: Optional[str] = None) -> None:
            r = usage["routes"].setdefault(route or self.route, {"cost_usd": 0.0, "model_calls": 0, "tokens_in": 0,
                                                                  "tokens_out": 0, "provider": p.id, "model": p.model})
            r["cost_usd"] += provider_cost(p, res.tokens_in, res.tokens_out, res.cache_read, res.cache_write)
            r["model_calls"] += 1
            r["tokens_in"] += res.tokens_in
            r["tokens_out"] += res.tokens_out
            r["provider"], r["model"] = p.id, p.model
            via = getattr(res, "served_by", "") or ""
            if via:  # a router answered: which upstream model really wrote it
                r["served_by"] = via
                sb = usage.setdefault("served_by", [])
                rec = {"provider": p.id, "label": p.label or p.id, "via": via}
                if rec not in sb:
                    sb.append(rec)
            usage["tokens_in"] += res.tokens_in
            usage["tokens_out"] += res.tokens_out
            usage["cache_read"] += res.cache_read
            usage["cache_write"] += res.cache_write
            usage["cost_usd"] += provider_cost(p, res.tokens_in, res.tokens_out, res.cache_read, res.cache_write)
            if not is_free(p):
                usage["cache_saved_usd"] += cache_saving(p, res.cache_read, res.cache_write)
            usage["model_calls"] += 1
            usage["priced"] = usage["priced"] or not is_free(p)
            if p.id not in usage["providers"]:
                usage["providers"].append(p.id)

        for _ in range(self.max_rounds):
            try:
                res, evs = await self._model_call()
            except (ProviderError, BudgetExceeded):
                if draft is None:
                    raise
                break  # the revise round failed: send the draft with its warning marks
            for e in evs:
                yield e
            add_usage(self.pcfg, res)
            self._audit("model", self.pcfg.model, None,
                        {"text": res.text[:500], "calls": [c.name for c in res.tool_calls],
                         **({"served_by": res.served_by} if getattr(res, "served_by", "") else {})},
                        res.tokens_in, res.tokens_out, res.cache_read, res.cache_write)
            if self.pcfg.native_tools:
                calls = res.tool_calls
            else:
                calls, perr = parse_text_tool_calls_strict(res.text)
                if perr:
                    # a tool block the app can't read: never run part of it, never show it as the answer. One retry
                    # with a correction note, then a clear error.
                    tool_format_failures += 1
                    self._audit("tool_format", "unreadable", None, {"errors": perr[:5], "text": (res.text or "")[:300]})
                    if tool_format_failures > MAX_TOOL_FORMAT_RETRIES:
                        raise ProviderError(f"{self.pcfg.label or self.pcfg.id}: the model's tool call could not be read "
                                            f"after a correction ({perr[0]}). Try again, or pick a model with native tools.",
                                            code="bad_reply")
                    self.messages.append({"role": "assistant", "content": res.text or ""})
                    self.messages.append({"role": "user", "content": TOOL_FORMAT_NOTE.format(errors="; ".join(perr[:3]))})
                    yield {"type": "tool_format", "stage": "retry", "errors": perr[:3]}
                    continue
                tool_format_failures = 0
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
            self.tools.model_info = {"provider": self.pcfg.id, "model": self.pcfg.model}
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
                    news = out.pop("news_display", None)
                    if news:
                        yield {"type": "news", "items": news}  # headlines for his eyes; the model gets only fields
                aid = self._audit("tool", c.name, c.arguments, out)
                if self.tools.calls and self.tools.calls[-1].get("name") == c.name:
                    self.tools.calls[-1]["audit_id"] = aid
                yield {"type": "tool_result", "name": c.name, "result": _short(out)}
                self._tool_results[c.id] = out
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
