"""Per-route models: which provider (and which of its models) does each kind of AI work.

Routes
  chat        the chat (and the model every other route uses when it is "same as chat")
  deep        deep analysis (bull / bear / risk passes and the judge)
  news        the quarantined news reader (a no-tools call that turns headlines into fixed fields)
  compaction  the summary of the older part of a long chat
  brief       the scheduled morning brief
  evals       live eval runs started without naming a provider

Every route is "same as chat" until he picks a provider in AI settings > Instructions > Model routing. The news
reader is the one exception: by default it is the rule parser (no model, free); "@chat" makes it use the chat model.

A route can name a model other than the provider entry's own (the same API, base URL and key). Give that model's prices
too, or its calls are priced at the provider entry's prices. A route whose provider is missing from settings.json, or
has no API key saved, falls back to the chat model (the news reader: to the rule parser) and the answer's usage event
says so.

Spend per route comes from the audit log, so nothing new is stored per call: the side calls are written under their
route's name (news_reader, compaction), everything else by the session prefix (ai-, deep-, brief-, eval-).
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Optional

from ..config import AIConfig, AIProviderConfig
from ..db import Store

ROUTES = ("chat", "deep", "news", "compaction", "brief", "evals")
ROUTE_LABELS = {"chat": "Chat", "deep": "Deep analysis", "news": "News reader", "compaction": "Chat summaries (compaction)",
                "brief": "Morning brief", "evals": "Evals"}
SAME_AS_CHAT = "@chat"  # the news route's explicit "same as chat"; "" there is the rule parser
PID_RE = re.compile(r"^[\w.-]{1,64}$")
MODEL_RE = re.compile(r"^[A-Za-z0-9_~][\w.:/@+~-]{0,127}$")  # never a leading "-" (a CLI would read it as an option)
MAX_PRICE = 1_000.0
MAX_ROUTE_BUDGET = 1_000.0
SIDE_NAMES = {"news_reader": "news", "compaction": "compaction"}
PREFIX_ROUTES = (("deep-", "deep"), ("brief-", "brief"), ("eval-", "evals"))


def default_route() -> dict[str, Any]:
    return {"provider_id": "", "model": "", "price_in_per_mtok": None, "price_out_per_mtok": None,
            "daily_budget_usd": 0.0}


def _num(v: Any) -> Optional[float]:
    if v is None or v == "":
        return None
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if 0 <= f <= MAX_PRICE else None


def clean_routes(raw: Any, legacy_news: str = "") -> dict[str, dict[str, Any]]:
    """The stored routes, every route present, bad values dropped (a hand-edited kv row never breaks the chat)."""
    raw = raw if isinstance(raw, dict) else {}
    out: dict[str, dict[str, Any]] = {}
    for r in ROUTES:
        v = raw.get(r) if isinstance(raw.get(r), dict) else {}
        rec = default_route()
        pid = v.get("provider_id") if isinstance(v.get("provider_id"), str) else ""
        if pid and (PID_RE.match(pid) or (pid == SAME_AS_CHAT and r == "news")):
            rec["provider_id"] = pid
        model = v.get("model") if isinstance(v.get("model"), str) else ""
        if model and MODEL_RE.match(model) and rec["provider_id"] and rec["provider_id"] != SAME_AS_CHAT:
            rec["model"] = model
            rec["price_in_per_mtok"] = _num(v.get("price_in_per_mtok"))
            rec["price_out_per_mtok"] = _num(v.get("price_out_per_mtok"))
        cap = _num(v.get("daily_budget_usd"))
        rec["daily_budget_usd"] = round(cap, 4) if cap else 0.0
        out[r] = rec
    if "news" not in raw and legacy_news and PID_RE.match(legacy_news):
        out["news"]["provider_id"] = legacy_news  # stored before per-route models: the old news_reader field
    return out


def validate_routes(routes: dict[str, Any], provider_ids: Optional[set[str]] = None,
                    providers: Optional[list[AIProviderConfig]] = None) -> dict[str, dict[str, Any]]:
    """Checks a routes object from the settings PUT. Unknown routes, bad ids, bad models or prices raise ValueError.
    Routes left out keep the default ("same as chat")."""
    if not isinstance(routes, dict):
        raise ValueError("routes must be an object")
    extra = [k for k in routes if k not in ROUTES]
    if extra:
        raise ValueError(f"unknown route {extra[0]} (routes: {', '.join(ROUTES)})")
    by_id = {p.id: p for p in providers or []}
    out: dict[str, dict[str, Any]] = {}
    for r in ROUTES:
        v = routes.get(r) or {}
        if not isinstance(v, dict):
            raise ValueError(f"route {r} must be an object")
        rec = default_route()
        pid = (v.get("provider_id") or "").strip()
        if pid == SAME_AS_CHAT:
            if r != "news":
                pid = ""  # "same as chat" is the empty choice on every other route
        elif pid:
            if not PID_RE.match(pid):
                raise ValueError("bad provider id")
            if provider_ids is not None and pid not in provider_ids:
                raise ValueError(f"no AI provider {pid}")
        rec["provider_id"] = pid
        model = (v.get("model") or "").strip()
        if model:
            if not pid or pid == SAME_AS_CHAT:
                raise ValueError(f"route {r}: pick a provider before naming a model")
            if not MODEL_RE.match(model):
                raise ValueError(f"route {r}: bad model name")
            p = by_id.get(pid)
            if p is not None and p.kind == "cli" and not p.cli_kind:
                raise ValueError(f"route {r}: a CLI provider's model is set by its command, not here")
            if p is None or model != p.model:
                rec["model"] = model
                for k in ("price_in_per_mtok", "price_out_per_mtok"):
                    x = v.get(k)
                    if x is None or x == "":
                        continue
                    f = _num(x)
                    if f is None:
                        raise ValueError(f"route {r}: prices must be 0-{MAX_PRICE:g} USD per 1M tokens")
                    rec[k] = f
        cap = v.get("daily_budget_usd") or 0
        try:
            cap = float(cap)
        except (TypeError, ValueError) as e:
            raise ValueError(f"route {r}: bad daily budget") from e
        if not (0 <= cap <= MAX_ROUTE_BUDGET):
            raise ValueError(f"route {r}: the daily budget must be 0-{MAX_ROUTE_BUDGET:g} USD (0 = no cap)")
        rec["daily_budget_usd"] = round(cap, 4)
        out[r] = rec
    return out


# ----- resolution -----------------------------------------------------------------------------------
@dataclass
class Resolved:
    route: str
    cfg: Optional[AIProviderConfig]  # None: the news reader's rule parser, or no chat provider at all
    source: str  # route | chat | legacy | rules | explicit | default
    note: str = ""  # set when the chosen provider could not be used
    wanted: str = ""  # the provider id the setting named (when it could not be used)

    def public(self) -> dict[str, Any]:
        c = self.cfg
        return {"route": self.route, "label": ROUTE_LABELS[self.route], "source": self.source, "note": self.note,
                "provider_id": c.id if c else "", "provider_label": (c.label or c.id) if c else "",
                "model": c.model if c else "", "rules": c is None and self.route == "news"}


def provider_problem(p: AIProviderConfig) -> str:
    """Why a provider entry can't be used now ("" when it can): a CLI without a command, or a key that is not saved."""
    if p.kind == "cli":
        return "" if p.command else f"{p.label or p.id} has no command set"
    if p.key_ref:
        try:
            from .. import secrets
            if not secrets.has_secret(p.key_ref):
                return f"no API key saved for {p.label or p.id}"
        except Exception:  # noqa: BLE001 - an unreadable credential store: treat as missing
            return f"the API key of {p.label or p.id} cannot be read"
    return ""


def caution(route: str, p: AIProviderConfig) -> str:
    """A note when "same as chat" puts a route on a provider whose preset is not recommended for it (a free-tier
    router for deep analysis or the morning brief). The provider is still used: he picks another one in Model
    routing. A provider he picked for the route himself gets no note."""
    from .presets import preset_of

    pre = preset_of(p)
    if pre is None or route not in (pre.extra.get("not_for_routes") or ()):
        return ""
    return (f"{ROUTE_LABELS[route]}: {p.label or p.id} is not recommended for this (the model it picks changes, and "
            f"tool calls may be weak); pick a provider for it in Model routing")


def derive(p: AIProviderConfig, rec: dict[str, Any]) -> AIProviderConfig:
    """The provider entry with the route's model (and that model's prices) when the route names another model."""
    model = rec.get("model") or ""
    if not model or model == p.model:
        return p
    upd: dict[str, Any] = {"model": model}
    for k in ("price_in_per_mtok", "price_out_per_mtok"):
        if rec.get(k) is not None:
            upd[k] = float(rec[k])
    return p.model_copy(update=upd)


def _routes(store: Store) -> dict[str, dict[str, Any]]:
    from .services import get_routing
    return get_routing(store)["routes"]


def resolve_chat(store: Store, ai_cfg: AIConfig) -> Resolved:
    """The chat model: the chat route, else "Default provider for new chats" (Instructions), else settings.json."""
    from .services import get_instructions

    by_id = {p.id: p for p in ai_cfg.providers}
    rec = _routes(store)["chat"]
    note = ""
    if rec["provider_id"]:
        p = by_id.get(rec["provider_id"])
        why = "not in settings.json" if p is None else provider_problem(p)
        if not why:
            return Resolved("chat", derive(p, rec), "route")  # type: ignore[arg-type]
        note = f"Chat route: {rec['provider_id']} can't be used ({why}); used the default provider"
    for src, pid in (("legacy", get_instructions(store)["default_provider"]), ("default", ai_cfg.default_provider)):
        p = by_id.get(pid) if pid else None
        if p is not None:
            return Resolved("chat", p, src, note, rec["provider_id"] if note else "")
    return Resolved("chat", None, "default", note or "no AI provider is set up in settings.json")


def resolve(store: Store, ai_cfg: AIConfig, route: str, chat: Optional[AIProviderConfig] = None,
            legacy: str = "") -> Resolved:
    """The provider config for one route. chat: the model this chat or run uses (default: the chat route).
    legacy: an older setting for the same route (deep: "Provider for market analysis"; brief: the brief's own
    provider), used when the route itself is "same as chat"."""
    if route not in ROUTES:
        raise ValueError(f"unknown route {route}")
    if route == "chat":
        return resolve_chat(store, ai_cfg)
    by_id = {p.id: p for p in ai_cfg.providers}
    rec = _routes(store)[route]
    pid = rec["provider_id"]
    label = ROUTE_LABELS[route]

    def chat_model(note: str = "", wanted: str = "") -> Resolved:
        base = chat if chat is not None else resolve_chat(store, ai_cfg).cfg
        if not note and base is not None:
            note = caution(route, base)
        return Resolved(route, base, "chat", note, wanted)

    if route == "news":
        if not pid:
            return Resolved(route, None, "rules")
        if pid == SAME_AS_CHAT:
            return chat_model()
        p = by_id.get(pid)
        why = "not in settings.json" if p is None else provider_problem(p)
        if why:  # headlines never go to a model he did not pick: the free rule parser reads them
            return Resolved(route, None, "rules", f"{label}: {pid} can't be used ({why}); the rule parser read the news", pid)
        return Resolved(route, derive(p, rec), "route")  # type: ignore[arg-type]
    if not pid:
        if legacy:
            p = by_id.get(legacy)
            why = "not in settings.json" if p is None else provider_problem(p)
            if not why:
                return Resolved(route, p, "legacy")
            return chat_model(f"{label}: {legacy} can't be used ({why}); used the chat model", legacy)
        return chat_model()
    p = by_id.get(pid)
    why = "not in settings.json" if p is None else provider_problem(p)
    if why:
        return chat_model(f"{label} route: {pid} can't be used ({why}); used the chat model", pid)
    return Resolved(route, derive(p, rec), "route")  # type: ignore[arg-type]


# ----- spend per route --------------------------------------------------------------------------------
ROUTE_SQL = ("CASE WHEN name='news_reader' THEN 'news' WHEN name='compaction' THEN 'compaction' "
             "WHEN session_id LIKE 'deep-%' THEN 'deep' WHEN session_id LIKE 'brief-%' THEN 'brief' "
             "WHEN session_id LIKE 'eval-%' THEN 'evals' ELSE 'chat' END")


def route_of(session_id: str, name: str) -> str:
    if name in SIDE_NAMES:
        return SIDE_NAMES[name]
    for pre, r in PREFIX_ROUTES:
        if (session_id or "").startswith(pre):
            return r
    return "chat"


def price_map(store: Store, ai_cfg: AIConfig) -> dict[tuple[str, str], AIProviderConfig]:
    """(provider id, model) -> the config whose prices count for it: the provider entry, or a route's model override."""
    out: dict[tuple[str, str], AIProviderConfig] = {(p.id, p.model): p for p in ai_cfg.providers}
    by_id = {p.id: p for p in ai_cfg.providers}
    try:
        routes = _routes(store)
    except Exception:  # noqa: BLE001
        routes = {}
    for rec in routes.values():
        p = by_id.get(rec.get("provider_id") or "")
        if p is not None and rec.get("model"):
            d = derive(p, rec)
            out.setdefault((d.id, d.model), d)
    return out


def price_for(prices: dict[tuple[str, str], AIProviderConfig], by_id: dict[str, AIProviderConfig], provider: str,
              model: str) -> Optional[AIProviderConfig]:
    return prices.get((provider, model)) or by_id.get(provider)
