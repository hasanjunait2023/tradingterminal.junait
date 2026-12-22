"""One set of AI stores per database (knowledge base, skills, memory, analyses, pending actions), created on first
use, plus the small AI settings kept in the kv table (instructions, routing/budget, MT5 safety check)."""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Optional

from ..db import Store, now_ms
from .knowledge import KnowledgeBase
from .memory import AnalysisStore, MemoryStore
from .outcomes import ProposalOutcomes
from .pending import PendingActions
from .skills import SkillStore

INSTR_KEY = "ai.instructions"
MAX_INSTRUCTIONS = 8_000


@dataclass
class AIServices:
    kb: KnowledgeBase
    skills: SkillStore
    memory: MemoryStore
    analyses: AnalysisStore
    pending: PendingActions
    outcomes: ProposalOutcomes


def services(store: Store) -> AIServices:
    svc = getattr(store, "_tt_ai_services", None)
    if svc is None:
        svc = AIServices(KnowledgeBase(store), SkillStore(store), MemoryStore(store), AnalysisStore(store),
                         PendingActions(store), ProposalOutcomes(store))
        store._tt_ai_services = svc  # type: ignore[attr-defined]
    return svc


def get_instructions(store: Store) -> dict[str, Any]:
    v = store.kv_get(INSTR_KEY, None) or {}
    return {"text": v.get("text", ""), "default_provider": v.get("default_provider", ""),
            "analysis_provider": v.get("analysis_provider", ""), "updated_ms": v.get("updated_ms")}


def set_instructions(store: Store, text: str, default_provider: str = "", analysis_provider: str = "") -> dict[str, Any]:
    if len(text or "") > MAX_INSTRUCTIONS:
        raise ValueError("custom instructions are limited to 8,000 characters")
    for p in (default_provider, analysis_provider):
        if p and not re.match(r"^[\w.-]{1,64}$", p):
            raise ValueError("bad provider id")
    store.kv_set(INSTR_KEY, {"text": text or "", "default_provider": default_provider or "",
                             "analysis_provider": analysis_provider or "", "updated_ms": now_ms()})
    return get_instructions(store)


# ----- model routing, fallback chain and daily budget ----------------------------------------------------
ROUTING_KEY = "ai.routing"
MAX_DAILY_BUDGET = 1_000.0


CONTEXT_DEFAULT = 24_000  # tokens: a chat above this is compacted (compaction.py)
CONTEXT_MIN, CONTEXT_MAX = 4_000, 400_000


def get_routing(store: Store) -> dict[str, Any]:
    v = store.kv_get(ROUTING_KEY, None) or {}
    fb = [p for p in v.get("fallback", []) if isinstance(p, str)]
    try:
        daily = float(v.get("daily_budget_usd") or 0.0)
    except (TypeError, ValueError):
        daily = 0.0
    try:
        ctx = int(v.get("context_budget_tokens") or CONTEXT_DEFAULT)
    except (TypeError, ValueError):
        ctx = CONTEXT_DEFAULT
    from .model_routes import clean_routes

    legacy_reader = v.get("news_reader") if isinstance(v.get("news_reader"), str) else ""
    routes = clean_routes(v.get("routes"), legacy_reader)
    reader = routes["news"]["provider_id"]  # the news route; news_reader is kept as its old name
    return {"fallback": fb, "auto_ollama": bool(v.get("auto_ollama", True)), "daily_budget_usd": daily,
            "context_budget_tokens": min(CONTEXT_MAX, max(CONTEXT_MIN, ctx)), "news_reader": reader,
            "routes": routes, "updated_ms": v.get("updated_ms")}


def set_routing(store: Store, fallback: list[str], auto_ollama: bool = True, daily_budget_usd: float = 0.0,
                context_budget_tokens: Optional[int] = None, news_reader: Optional[str] = None,
                routes: Optional[dict[str, Any]] = None) -> dict[str, Any]:
    """context_budget_tokens / news_reader / routes None keep the stored value. news_reader "" = the rule parser,
    "@chat" = the chat model. routes: per-route models (model_routes.py), already checked against the providers;
    a routes object that names the news route wins over news_reader."""
    from .model_routes import PID_RE, SAME_AS_CHAT, validate_routes

    seen: list[str] = []
    for p in fallback or []:
        if not re.match(r"^[\w.-]{1,64}$", p or ""):
            raise ValueError("bad provider id")
        if p not in seen:
            seen.append(p)
    if len(seen) > 8:
        raise ValueError("at most 8 fallback providers")
    if not (0 <= daily_budget_usd <= MAX_DAILY_BUDGET):
        raise ValueError("daily budget must be between 0 and 1000 USD (0 = no daily cap)")
    cur = get_routing(store)
    ctx = cur["context_budget_tokens"] if context_budget_tokens is None else int(context_budget_tokens)
    if not (CONTEXT_MIN <= ctx <= CONTEXT_MAX):
        raise ValueError(f"the context budget must be {CONTEXT_MIN:,}-{CONTEXT_MAX:,} tokens")
    new_routes = cur["routes"] if routes is None else validate_routes({**cur["routes"], **routes})
    if news_reader is not None and not (routes and "news" in routes):
        if news_reader and news_reader != SAME_AS_CHAT and not PID_RE.match(news_reader):
            raise ValueError("bad provider id")
        new_routes = {**new_routes, "news": {**new_routes["news"], "provider_id": news_reader, "model": "",
                                             "price_in_per_mtok": None, "price_out_per_mtok": None}}
    reader = new_routes["news"]["provider_id"]
    store.kv_set(ROUTING_KEY, {"fallback": seen, "auto_ollama": bool(auto_ollama),
                               "daily_budget_usd": round(float(daily_budget_usd), 4), "context_budget_tokens": ctx,
                               "news_reader": reader, "routes": new_routes, "updated_ms": now_ms()})
    return get_routing(store)


# ----- MT5's own AI Assistant / MCP: a manual check Junait does himself ----------------------------------
MT5_SAFETY_KEY = "ai.mt5_safety"
MT5_SAFETY_STEPS = [
    "In every MT5 terminal you use (each account's portable terminal too): Tools > Options > MCP tab: untick "
    "\"Enable internal server\", then OK.",
    "Tools > Options > AI Assistant tab: set Trading to the option that does not trade at all (no trading), then OK.",
    "On the same tab: leave \"Dangerous shell operations: PowerShell, Python, etc.\" unticked, and set Web to the "
    "smallest setting you need.",
    "MetaEditor shares these settings; check them once more after an MT5 update.",
    "Do not connect this app's assistant, Claude Code or any other agent to MT5's terminal MCP server: it has order tools.",
]


def get_mt5_safety(store: Store) -> dict[str, Any]:
    v = store.kv_get(MT5_SAFETY_KEY, None) or {}
    return {"done": bool(v.get("done")), "done_ms": v.get("done_ms"), "steps": MT5_SAFETY_STEPS}


def set_mt5_safety(store: Store, done: bool) -> dict[str, Any]:
    store.kv_set(MT5_SAFETY_KEY, {"done": bool(done), "done_ms": now_ms() if done else None})
    return get_mt5_safety(store)
