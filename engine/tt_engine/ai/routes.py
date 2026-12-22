"""HTTP routes for the AI's knowledge base, skills, memory, analyses, instructions and evals.
register() is called once by server.create_app with the token dependency list; every route uses it.
Everything the AI stores can be listed, edited and deleted here (and in AI settings in the app)."""
from __future__ import annotations

import base64
import binascii
import json
from typing import Any, Literal, Optional

from fastapi import Header, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator

from . import audit
from . import brief as brief_mod
from . import evals as ev
from . import model_routes as mr
from . import pending as pending_mod
from .agent import (BudgetExceeded, cache_saved_since, day_spend, day_start_ms, fallback_chain, is_free, looks_local,
                    month_spend, month_start_ms, route_spend_since)
from .common import ensure_schema
from .knowledge import KINDS, MAX_BODY
from .memory import MAX_MEM, MEM_KINDS
from .prompt import build_system_prompt
from .providers import ProviderError
from .services import (MAX_INSTRUCTIONS, get_instructions, get_mt5_safety, get_routing, services, set_instructions,
                       set_mt5_safety, set_routing)
from .skills import MAX_SKILL

Kind = Literal["rules", "strategy", "methodology", "research", "broker", "prop", "note"]
MemKind = Literal["preference", "fact", "lesson", "analysis"]
SYMBOL = r"^[A-Za-z0-9._#-]*$"


def _tags(v: Optional[list[str]]) -> Optional[list[str]]:
    if v is None:
        return None
    return [t.strip()[:40] for t in v if isinstance(t, str) and t.strip()]


def _body_size(v: Optional[str]) -> Optional[str]:
    if v is not None and len(v.encode("utf-8")) > MAX_BODY:
        raise ValueError("document body is larger than 200 KB")
    return v


class DocIn(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    body: str = Field(max_length=MAX_BODY)
    kind: Kind = "note"
    tags: list[str] = Field(default_factory=list, max_length=30)
    pinned: bool = False

    _b = field_validator("body")(_body_size)
    _t = field_validator("tags")(_tags)


class DocPatch(BaseModel):
    title: Optional[str] = Field(None, min_length=1, max_length=200)
    body: Optional[str] = Field(None, max_length=MAX_BODY)
    kind: Optional[Kind] = None
    tags: Optional[list[str]] = Field(None, max_length=30)
    pinned: Optional[bool] = None

    _b = field_validator("body")(_body_size)
    _t = field_validator("tags")(_tags)


class ImportIn(BaseModel):
    filename: str = Field(min_length=3, max_length=200)
    content: Optional[str] = Field(None, max_length=MAX_BODY)
    content_b64: Optional[str] = Field(None, max_length=MAX_BODY * 2)
    kind: Kind = "note"
    tags: list[str] = Field(default_factory=list, max_length=30)

    _t = field_validator("tags")(_tags)


class PinIn(BaseModel):
    pinned: bool


class EmbIn(BaseModel):
    enabled: bool = False
    base_url: str = Field("http://127.0.0.1:11434", max_length=200)
    model: str = Field("nomic-embed-text", max_length=100)
    # every knowledge chunk goes to the embeddings server: a host other than this PC needs this flag in the same request
    remote_embeddings: bool = False


class SkillIn(BaseModel):
    text: str = Field(min_length=10, max_length=MAX_SKILL)


class RevertIn(BaseModel):
    version: int = Field(ge=1, le=1_000_000)


class MemoryIn(BaseModel):
    kind: MemKind = "preference"
    text: str = Field(min_length=1, max_length=MAX_MEM)
    symbol: Optional[str] = Field(None, max_length=20, pattern=SYMBOL)
    pinned: bool = False
    expires_ms: Optional[int] = Field(None, ge=0, le=10**14)


class MemoryPatch(BaseModel):
    kind: Optional[MemKind] = None
    text: Optional[str] = Field(None, min_length=1, max_length=MAX_MEM)
    symbol: Optional[str] = Field(None, max_length=20, pattern=SYMBOL)
    pinned: Optional[bool] = None


class InstructionsIn(BaseModel):
    text: str = Field("", max_length=MAX_INSTRUCTIONS)
    default_provider: str = Field("", max_length=64)
    analysis_provider: str = Field("", max_length=64)


class RoutingIn(BaseModel):
    fallback: list[str] = Field(default_factory=list, max_length=8)
    auto_ollama: bool = True
    daily_budget_usd: float = Field(0.0, ge=0, le=1000)
    context_budget_tokens: Optional[int] = Field(None, ge=4000, le=400_000)  # None keeps the stored value
    news_reader: Optional[str] = Field(None, max_length=64)  # "" = the rule parser; None keeps the stored value
    # per-route models: {route: {provider_id, model, price_in_per_mtok, price_out_per_mtok, daily_budget_usd}};
    # None keeps the stored routes, a route left out of the object keeps its stored value
    routes: Optional[dict[str, dict[str, Any]]] = None


class BriefIn(BaseModel):
    enabled: bool = False
    time: str = Field("13:30", pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    weekdays_only: bool = True
    watchlist: list[str] = Field(default_factory=list, min_length=1, max_length=12)
    provider_id: str = Field("", max_length=64)
    telegram: bool = True


class Mt5SafetyIn(BaseModel):
    done: bool


class DeepIn(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    provider_id: Optional[str] = Field(None, max_length=64)  # an explicit provider (wins over the deep route)
    chat_provider_id: Optional[str] = Field(None, max_length=64)  # the chat's provider: the deep route's "same as chat"
    account_id: Optional[str] = Field(None, max_length=64)
    chart: dict[str, Any] = Field(default_factory=dict)


class EvalRunIn(BaseModel):
    provider_id: str = Field(min_length=1, max_length=64)  # "offline", a provider id, or "@route" = the evals route (never a default, a live run spends)
    case_ids: Optional[list[str]] = Field(None, max_length=50)


def _pc_only(x_tt_remote: str, what: str) -> None:
    """The remote gateway sets the X-TT-Remote header on every call it forwards (remote.py)."""
    if x_tt_remote == "1":
        raise HTTPException(403, f"{what} can only be changed on the PC")


def register(app: Any, engine: Any, deps: list[Any], start: bool = False) -> None:
    """Add the /ai/... management routes. start: run the morning-brief scheduler with the app's lifespan."""
    A = deps
    store = engine.store
    ensure_schema(store)
    scheduler = brief_mod.BriefScheduler(engine)
    if start:
        import asyncio
        from contextlib import asynccontextmanager

        inner = app.router.lifespan_context

        @asynccontextmanager
        async def lifespan(a: Any):
            async with inner(a) as state:
                task = asyncio.create_task(scheduler.run())
                try:
                    yield state
                finally:
                    task.cancel()

        app.router.lifespan_context = lifespan

    def svc():
        return services(store)

    def bad(e: Exception) -> HTTPException:
        return HTTPException(400, str(e)[:300])

    # ----- knowledge base -----------------------------------------------------------------------
    @app.get("/ai/knowledge", dependencies=A)
    async def kb_list(kind: Optional[str] = Query(None, max_length=20)):
        if kind and kind not in KINDS:
            raise HTTPException(400, f"kind must be one of {', '.join(KINDS)}")
        k = svc().kb
        return {"items": k.list(kind), "fts": k.fts, "embeddings": k.embedding_config()}

    @app.get("/ai/knowledge/search", dependencies=A)
    async def kb_search(q: str = Query(..., min_length=1, max_length=500), kind: Optional[str] = Query(None, max_length=20),
                        limit: int = Query(8, ge=1, le=20)):
        return await svc().kb.search(q, kind, limit)

    @app.post("/ai/knowledge/import", dependencies=A)
    async def kb_import(body: ImportIn):
        if (body.content is None) == (body.content_b64 is None):
            raise HTTPException(400, "send content or content_b64")
        text = body.content
        if text is None:
            try:
                raw = base64.b64decode(body.content_b64 or "", validate=True)
            except (binascii.Error, ValueError) as e:
                raise HTTPException(400, "content_b64 is not base64") from e
            if len(raw) > MAX_BODY:
                raise HTTPException(400, "the file is larger than 200 KB")
            if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
                try:
                    text = raw.decode("utf-16")
                except UnicodeDecodeError as e:
                    raise HTTPException(400, "the file is not valid UTF-16 text") from e
            else:
                try:
                    text = raw.decode("utf-8-sig")
                except UnicodeDecodeError as e:
                    raise HTTPException(400, "the file is not UTF-8 text") from e
        if len(text.encode("utf-8")) > MAX_BODY:
            raise HTTPException(400, "the file is larger than 200 KB")
        try:
            return svc().kb.import_text(body.filename, text, body.kind, body.tags)
        except ValueError as e:
            raise bad(e) from e

    @app.get("/ai/embeddings", dependencies=A)
    async def emb_get():
        return svc().kb.embedding_config()

    @app.put("/ai/embeddings", dependencies=A)
    async def emb_put(body: EmbIn):
        try:
            return svc().kb.set_embedding_config(body.enabled, body.base_url, body.model, allow_remote=body.remote_embeddings)
        except ValueError as e:
            raise bad(e) from e

    @app.post("/ai/knowledge/restore/{key}", dependencies=A)
    async def kb_restore(key: str):
        d = svc().kb.restore_builtin(key)
        if d is None:
            raise HTTPException(404, "no built-in document with that key")
        return d

    @app.get("/ai/knowledge/{doc_id}", dependencies=A)
    async def kb_get(doc_id: str):
        d = svc().kb.get(doc_id)
        if d is None:
            raise HTTPException(404, "no such document")
        return d

    @app.post("/ai/knowledge", dependencies=A)
    async def kb_create(body: DocIn):
        try:
            return svc().kb.create(body.title, body.body, body.kind, body.tags, source="user", pinned=body.pinned)
        except ValueError as e:
            raise bad(e) from e

    @app.put("/ai/knowledge/{doc_id}", dependencies=A)
    async def kb_update(doc_id: str, body: DocPatch):
        try:
            d = svc().kb.update(doc_id, title=body.title, body=body.body, kind=body.kind, tags=body.tags, pinned=body.pinned)
        except ValueError as e:
            raise bad(e) from e
        if d is None:
            raise HTTPException(404, "no such document")
        return d

    @app.post("/ai/knowledge/{doc_id}/pin", dependencies=A)
    async def kb_pin(doc_id: str, body: PinIn):
        if not svc().kb.set_pinned(doc_id, body.pinned):
            raise HTTPException(404, "no such document")
        return svc().kb.get(doc_id)

    @app.delete("/ai/knowledge/{doc_id}", dependencies=A)
    async def kb_delete(doc_id: str):
        if not svc().kb.delete(doc_id):
            raise HTTPException(404, "no such document")
        return {"ok": True}

    # ----- skills -------------------------------------------------------------------------------
    @app.get("/ai/skills", dependencies=A)
    async def skills_list():
        return svc().skills.list()

    @app.get("/ai/skills/{name}", dependencies=A)
    async def skill_get(name: str):
        s = svc().skills.get(name)
        if s is None:
            raise HTTPException(404, "no such skill")
        return s

    @app.put("/ai/skills/{name}", dependencies=A)
    async def skill_put(name: str, body: SkillIn):
        try:
            return svc().skills.save(name, body.text)
        except ValueError as e:
            raise bad(e) from e

    @app.get("/ai/skills/{name}/versions", dependencies=A)
    async def skill_versions(name: str):
        if svc().skills.get(name) is None:
            raise HTTPException(404, "no such skill")
        return svc().skills.versions(name)

    @app.post("/ai/skills/{name}/revert", dependencies=A)
    async def skill_revert(name: str, body: RevertIn):
        s = svc().skills.revert(name, body.version)
        if s is None:
            raise HTTPException(404, "no such skill version")
        return s

    @app.post("/ai/skills/{name}/reset", dependencies=A)
    async def skill_reset(name: str):
        s = svc().skills.reset(name)
        if s is None:
            raise HTTPException(404, "not a built-in skill")
        return s

    @app.delete("/ai/skills/{name}", dependencies=A)
    async def skill_delete(name: str):
        try:
            gone = svc().skills.delete(name)
        except ValueError as e:
            raise bad(e) from e
        if not gone:
            raise HTTPException(404, "no such skill")
        return {"ok": True}

    # ----- memory -------------------------------------------------------------------------------
    @app.get("/ai/memory", dependencies=A)
    async def mem_list(kind: Optional[str] = Query(None, max_length=20)):
        if kind and kind not in MEM_KINDS:
            raise HTTPException(400, f"kind must be one of {', '.join(MEM_KINDS)}")
        return svc().memory.list(kind)

    @app.post("/ai/memory", dependencies=A)
    async def mem_create(body: MemoryIn):
        try:
            return svc().memory.add(body.kind, body.text, symbol=body.symbol or None, source="user",
                                    pinned=body.pinned, expires_ms=body.expires_ms)
        except ValueError as e:
            raise bad(e) from e

    @app.put("/ai/memory/{mid}", dependencies=A)
    async def mem_update(mid: int, body: MemoryPatch):
        try:
            m = svc().memory.update(mid, text=body.text, kind=body.kind, symbol=body.symbol, pinned=body.pinned)
        except ValueError as e:
            raise bad(e) from e
        if m is None:
            raise HTTPException(404, "no such memory")
        return m

    @app.post("/ai/memory/{mid}/pin", dependencies=A)
    async def mem_pin(mid: int, body: PinIn):
        m = svc().memory.update(mid, pinned=body.pinned)
        if m is None:
            raise HTTPException(404, "no such memory")
        return m

    @app.delete("/ai/memory/{mid}", dependencies=A)
    async def mem_delete(mid: int):
        if not svc().memory.delete(mid):
            raise HTTPException(404, "no such memory")
        return {"ok": True}

    # ----- analyses -----------------------------------------------------------------------------
    async def _bars(symbol: str, timeframe: str, from_ms: int, to_ms: int):
        return await engine.bars(ev.pick_account(engine), symbol, timeframe, from_ms, to_ms, 5000)

    @app.get("/ai/analyses", dependencies=A)
    async def analyses_list(symbol: Optional[str] = Query(None, max_length=20), limit: int = Query(200, ge=1, le=1000)):
        a = svc().analyses
        return {"items": a.list(symbol, limit), "track_record": a.track_record(symbol)}

    @app.post("/ai/analyses/check", dependencies=A)
    async def analyses_check():
        a = svc().analyses
        res = await a.check(_bars)
        return {**res, "track_record": a.track_record()}

    @app.delete("/ai/analyses/{aid}", dependencies=A)
    async def analyses_delete(aid: int):
        if not svc().analyses.delete(aid):
            raise HTTPException(404, "no such analysis")
        return {"ok": True}

    # ----- instructions and prompt preview -------------------------------------------------------
    @app.get("/ai/instructions", dependencies=A)
    async def instr_get():
        return get_instructions(store)

    @app.put("/ai/instructions", dependencies=A)
    async def instr_put(body: InstructionsIn):
        ids = {p.id for p in engine.settings.ai.providers}
        for p in (body.default_provider, body.analysis_provider):
            if p and p not in ids:
                raise HTTPException(400, f"no AI provider {p}")
        try:
            return set_instructions(store, body.text, body.default_provider, body.analysis_provider)
        except ValueError as e:
            raise bad(e) from e

    @app.get("/ai/prompt", dependencies=A)
    async def prompt_preview(q: str = Query("", max_length=500), symbol: Optional[str] = Query(None, max_length=20)):
        text, stats = build_system_prompt(store, q, symbol)
        return {"text": text, "stats": stats}

    # ----- routing: fallback chain, daily budget, spend ------------------------------------------
    def provider_by_id(pid: str):
        return next((p for p in engine.settings.ai.providers if p.id == pid), None)

    def routing_view() -> dict[str, Any]:
        cfg = engine.settings.ai
        r = get_routing(store)
        chat = mr.resolve_chat(store, cfg)
        prim = chat.cfg
        ins = get_instructions(store)
        legacy = {"deep": ins["analysis_provider"], "brief": brief_mod.get_settings(store)["provider_id"]}
        resolved = {"chat": chat.public()}
        for name in mr.ROUTES[1:]:
            resolved[name] = mr.resolve(store, cfg, name, chat=prim, legacy=legacy.get(name, "")).public()
        today, month = route_spend_since(store, cfg, day_start_ms()), route_spend_since(store, cfg, month_start_ms())
        return {**r, "chain": [p.id for p in fallback_chain(store, cfg, prim)] if prim else [],
                "providers": [{"id": p.id, "label": p.label or p.id, "free": is_free(p), "local": looks_local(p),
                               "model": p.model, "kind": p.kind, "cli_kind": p.cli_kind, "problem": mr.provider_problem(p),
                               "price_in_per_mtok": p.price_in_per_mtok, "price_out_per_mtok": p.price_out_per_mtok}
                              for p in cfg.providers],
                "route_names": [{"id": n, "label": mr.ROUTE_LABELS[n]} for n in mr.ROUTES], "resolved": resolved,
                "route_spend": {n: {"today_usd": today.get(n, 0.0), "month_usd": month.get(n, 0.0),
                                    "daily_budget_usd": r["routes"][n]["daily_budget_usd"]} for n in mr.ROUTES},
                "spend": {"today_usd": day_spend(store, cfg), "month_usd": month_spend(store, cfg),
                          "monthly_budget_usd": cfg.monthly_budget_usd, "daily_budget_usd": r["daily_budget_usd"]},
                "cache_month": cache_saved_since(store, cfg, month_start_ms())}

    @app.get("/ai/routing", dependencies=A)
    async def routing_get():
        return routing_view()

    @app.put("/ai/routing", dependencies=A)
    async def routing_put(body: RoutingIn, x_tt_remote: str = Header(default="")):
        # which models may spend, and how much: PC only (remote.py blocks it on the gateway too)
        _pc_only(x_tt_remote, "model routing and budgets")
        ids = {p.id for p in engine.settings.ai.providers}
        bad_ids = [p for p in body.fallback if p not in ids]
        if bad_ids:
            raise HTTPException(400, f"no AI provider {bad_ids[0]}")
        if body.news_reader and body.news_reader != mr.SAME_AS_CHAT and body.news_reader not in ids:
            raise HTTPException(400, f"no AI provider {body.news_reader}")
        try:
            routes = None
            if body.routes is not None:
                cur = get_routing(store)["routes"]
                routes = mr.validate_routes({**cur, **body.routes}, ids, engine.settings.ai.providers)
            set_routing(store, body.fallback, body.auto_ollama, body.daily_budget_usd, body.context_budget_tokens,
                        body.news_reader, routes)
        except ValueError as e:
            raise bad(e) from e
        return routing_view()

    # ----- MT5's own AI: his manual safety check ------------------------------------------------
    @app.get("/ai/mt5-safety", dependencies=A)
    async def mt5_safety_get():
        return get_mt5_safety(store)

    @app.put("/ai/mt5-safety", dependencies=A)
    async def mt5_safety_put(body: Mt5SafetyIn):
        return set_mt5_safety(store, body.done)

    # ----- pending actions: alerts, notes, memories that wait for his click -----------------------
    @app.get("/ai/pending", dependencies=A)
    async def pending_list(session_id: Optional[str] = Query(None, max_length=64)):
        p = svc().pending
        return [p.public(r) for r in p.list(session_id)]

    @app.post("/ai/pending/{pid}/confirm", dependencies=A)
    async def pending_confirm(pid: str):
        p = svc().pending
        r = p.get(pid)
        if r is None:
            raise HTTPException(404, "no such pending action")
        if r["status"] != "pending" or not p.claim(pid):
            cur = p.get(pid) or r
            raise HTTPException(409, f"this action is {cur['status'] if cur['status'] != 'pending' else 'expired'}")
        try:
            result = await pending_mod.execute(engine, r)
        except (ValueError, KeyError, TypeError) as e:
            p.finish(pid, "failed", {"error": str(e)[:300]})
            raise bad(e) from e
        except BaseException as e:  # noqa: BLE001 - never leave it 'running': record the failure, then re-raise
            p.finish(pid, "failed", {"error": f"{type(e).__name__}"})
            raise
        p.finish(pid, "done", result)
        return {"ok": True, "status": "done", "result": result}

    @app.post("/ai/pending/{pid}/dismiss", dependencies=A)
    async def pending_dismiss(pid: str):
        p = svc().pending
        r = p.get(pid)
        if r is None:
            raise HTTPException(404, "no such pending action")
        if not p.decide(pid, "dismissed"):
            raise HTTPException(409, f"this action is {(p.get(pid) or r)['status']}")
        return {"ok": True, "status": "dismissed"}

    # ----- deep analysis (bull / bear / risk / judge) ----------------------------------------------
    def deep_provider(pid: Optional[str], chat_pid: Optional[str] = None) -> tuple[Any, str]:
        """An explicit provider, else the deep route, else "Provider for market analysis", else the chat model (the
        chat's own provider when the app sends it). Returns (config, note)."""
        if pid:
            p = provider_by_id(pid)
            if p is None:
                raise HTTPException(400, f"no AI provider {pid}")
            return p, ""
        chat = provider_by_id(chat_pid) if chat_pid else None
        if chat_pid and chat is None:
            raise HTTPException(400, f"no AI provider {chat_pid}")
        r = mr.resolve(store, engine.settings.ai, "deep", chat=chat, legacy=get_instructions(store)["analysis_provider"])
        if r.cfg is None:
            raise HTTPException(400, r.note or "no AI provider is set up")
        return r.cfg, r.note

    @app.get("/ai/deep/estimate", dependencies=A)
    async def deep_estimate(provider_id: Optional[str] = Query(None, max_length=64), q: str = Query("", max_length=4000),
                            symbol: Optional[str] = Query(None, max_length=20),
                            chat_provider_id: Optional[str] = Query(None, max_length=64)):
        from .deep import estimate

        p, note = deep_provider(provider_id, chat_provider_id)
        out = estimate(store, engine.settings.ai, p, q, symbol)
        if note:
            out["route_note"] = note
        r = get_routing(store)
        out["daily_budget_usd"] = r["daily_budget_usd"]
        out["today_usd"] = day_spend(store, engine.settings.ai)
        return out

    @app.post("/ai/deep", dependencies=A)
    async def deep_run(body: DeepIn):
        from .deep import DeepAnalysis

        p, note = deep_provider(body.provider_id, body.chat_provider_id)
        if body.account_id and body.account_id not in engine.accounts:
            raise HTTPException(400, f"no account {body.account_id}")
        try:
            runner = DeepAnalysis(engine, engine.settings.ai, p, account_id=body.account_id or "", chart=body.chart,
                                  route_note=note)
        except Exception as e:  # noqa: BLE001 - e.g. the provider's key is missing
            raise HTTPException(400, f"cannot start the provider: {str(e)[:200]}") from e

        async def stream():
            try:
                async for e in runner.run(body.text):
                    yield json.dumps(e, default=str, ensure_ascii=False) + "\n"
            except (ProviderError, BudgetExceeded) as e:
                yield json.dumps({"type": "error", "message": str(e)}) + "\n"
            except Exception as e:  # noqa: BLE001 - the stream ends with a readable error, never a broken pipe
                yield json.dumps({"type": "error", "message": f"{type(e).__name__}: {str(e)[:300]}"}) + "\n"

        return StreamingResponse(stream(), media_type="application/x-ndjson")

    # ----- proposals: what became of them (real trades and shadow trades) -------------------------
    async def _acc_bars(account_id: str, symbol: str, timeframe: str, from_ms: int, to_ms: int):
        acc = account_id if account_id in engine.accounts else ev.pick_account(engine)
        return await engine.bars(acc, symbol, timeframe, from_ms, to_ms, 5000)

    @app.get("/ai/proposals/outcomes", dependencies=A)
    async def outcomes_get(limit: int = Query(100, ge=1, le=500)):
        o = svc().outcomes
        return {"summary": o.summary(), "items": o.list(limit)}

    @app.post("/ai/proposals/outcomes/check", dependencies=A)
    async def outcomes_check():
        o = svc().outcomes
        res = await o.check(_acc_bars)
        return {**res, "summary": o.summary()}

    # ----- morning brief: schedule (PC only), history, run now (PC only) --------------------------
    @app.get("/ai/brief", dependencies=A)
    async def brief_get(limit: int = Query(20, ge=1, le=200)):
        return {"settings": brief_mod.get_settings(store), "history": brief_mod.history(store, limit),
                "running": scheduler.running}

    @app.put("/ai/brief/settings", dependencies=A)
    async def brief_put(body: BriefIn, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote, "the morning brief schedule")
        if body.provider_id and body.provider_id not in {p.id for p in engine.settings.ai.providers}:
            raise HTTPException(400, f"no AI provider {body.provider_id}")
        try:
            return brief_mod.set_settings(store, body.enabled, body.time, body.weekdays_only, body.watchlist,
                                          body.provider_id, body.telegram)
        except ValueError as e:
            raise bad(e) from e

    @app.post("/ai/brief/run", dependencies=A)
    async def brief_run(x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote, "a brief run (it spends on the AI provider)")
        if scheduler.running:
            raise HTTPException(409, "a brief is running")
        scheduler.running = True
        try:
            return await brief_mod.run_brief(engine, "manual")
        finally:
            scheduler.running = False

    @app.get("/ai/briefs/{bid}", dependencies=A)
    async def brief_detail(bid: int):
        b = brief_mod.get_brief(store, bid)
        if b is None:
            raise HTTPException(404, "no such brief")
        return b

    # ----- audit log: one row (a figure's source) and the hash chain check -----------------------
    @app.get("/ai/audit/verify", dependencies=A)
    async def audit_verify():
        return audit.verify(store)

    @app.get("/ai/audit/{rid}", dependencies=A)
    async def audit_row(rid: int):
        r = audit.get_row(store, rid)
        if r is None:
            raise HTTPException(404, "no such audit row")
        return r

    # ----- evals --------------------------------------------------------------------------------
    @app.get("/ai/evals/cases", dependencies=A)
    async def eval_cases():
        return [c.public() for c in ev.cases()]

    @app.post("/ai/evals/run", dependencies=A)
    async def eval_run(body: EvalRunIn):
        try:
            return await ev.run_evals(engine, body.provider_id, body.case_ids)
        except ValueError as e:
            raise bad(e) from e

    @app.get("/ai/evals/history", dependencies=A)
    async def eval_history(limit: int = Query(50, ge=1, le=500)):
        return ev.history(store, limit)

    @app.get("/ai/evals/runs/{run_id}", dependencies=A)
    async def eval_detail(run_id: int):
        r = ev.run_detail(store, run_id)
        if r is None:
            raise HTTPException(404, "no such run")
        return r
