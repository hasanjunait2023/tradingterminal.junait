"""AI providers in the app: the preset catalogue with what is found on this PC, add / edit / remove a provider,
save its API key (Windows Credential Manager, write-only) and test the connection.

Every change is PC-only (the remote gateway blocks these paths too, remote.py ALWAYS_BLOCKED): which models may
spend, where an API key is sent, and which program runs on the PC are the owner's decisions at the PC. A key is never
returned, logged or written to settings.json; an entry's key reference is fixed to ai:<id>, so no entry can point at
another stored secret. A CLI's command is built by the app from its preset, never typed in a request.
"""
from __future__ import annotations

import asyncio
import time
import uuid
from typing import Any, Optional

from fastapi import Header, HTTPException
from pydantic import BaseModel, Field

from .. import audit_events, secrets
from ..config import AIProviderConfig, save_settings
from . import audit
from . import model_routes as mr
from . import presets as ps
from .providers import ProviderError
from .services import get_routing, set_routing

TEST_MESSAGES = [{"role": "system", "content": "This is a connection test from a trading terminal. Reply with the single word OK."},
                 {"role": "user", "content": "Reply with OK."}]


class ProviderIn(BaseModel):
    preset_id: str = Field(min_length=1, max_length=40)
    label: str = Field("", max_length=80)
    model: Optional[str] = Field(None, max_length=128)
    base_url: str = Field("", max_length=300)
    azure_deployment: str = Field("", max_length=64)
    api_version: str = Field("", max_length=24)
    price_in_per_mtok: Optional[float] = Field(None, ge=0, le=1000)
    price_out_per_mtok: Optional[float] = Field(None, ge=0, le=1000)
    native_tools: Optional[bool] = None
    timeout_s: Optional[int] = Field(None, ge=10, le=1800)
    add_to_fallback: bool = False


class ProviderPatch(BaseModel):
    label: Optional[str] = Field(None, max_length=80)
    model: Optional[str] = Field(None, max_length=128)
    base_url: Optional[str] = Field(None, max_length=300)
    azure_deployment: Optional[str] = Field(None, max_length=64)
    api_version: Optional[str] = Field(None, max_length=24)
    price_in_per_mtok: Optional[float] = Field(None, ge=0, le=1000)
    price_out_per_mtok: Optional[float] = Field(None, ge=0, le=1000)
    native_tools: Optional[bool] = None
    timeout_s: Optional[int] = Field(None, ge=10, le=1800)


class KeyIn(BaseModel):
    value: str = Field(min_length=8, max_length=4096)


class FallbackIn(BaseModel):
    fallback: list[str] = Field(default_factory=list, max_length=8)


def _pc_only(x_tt_remote: str, what: str) -> None:
    if x_tt_remote == "1":
        raise HTTPException(403, f"{what} can only be changed on the PC")


def summary(c: AIProviderConfig) -> dict[str, Any]:
    p = ps.preset_of(c)
    return {"id": c.id, "label": c.label or c.id, "kind": c.kind, "preset": p.id if p else "", "group": p.group if p else "",
            "model": c.model, "base_url": c.base_url, "cli_kind": c.cli_kind, "command": c.command if c.kind == "cli" else "",
            "azure_deployment": c.azure_deployment, "api_version": c.api_version, "native_tools": c.native_tools,
            "vision": c.vision, "timeout_s": c.timeout_s, "price_in_per_mtok": c.price_in_per_mtok,
            "price_out_per_mtok": c.price_out_per_mtok, "needs_key": bool(c.key_ref),
            "has_key": secrets.has_secret(c.key_ref) if c.key_ref else None, "problem": mr.provider_problem(c),
            "free": not c.price_in_per_mtok and not c.price_out_per_mtok,
            # a keyed endpoint with no price: the budget can't count it, unless its preset is free (a free-tier router)
            "unpriced_api": bool(c.key_ref) and not c.price_in_per_mtok and not c.price_out_per_mtok
            and not (p is not None and p.extra.get("free")),
            "warning": bool(p is not None and p.extra.get("warning_en"))}


async def run_test(engine: Any, c: AIProviderConfig) -> dict[str, Any]:
    """One tiny prompt. Counts toward spend (audited as a model call); refused when a budget cap is used up."""
    from . import agent as agent_mod  # looked up at call time (tests replace make_provider)

    p = ps.preset_of(c)
    label = c.label or c.id
    if c.key_ref and not secrets.has_secret(c.key_ref):
        return {"ok": False, **ps.explain("no_key", p, label)}
    cfg = engine.settings.ai
    store = engine.store
    if not agent_mod.is_free(c):
        try:
            cap = cfg.monthly_budget_usd
            if cap and agent_mod.month_spend(store, cfg) >= cap:
                raise agent_mod.BudgetExceeded("monthly")
            daily = get_routing(store)["daily_budget_usd"]
            if daily and agent_mod.day_spend(store, cfg) >= daily:
                raise agent_mod.BudgetExceeded("daily")
        except agent_mod.BudgetExceeded:
            return {"ok": False, **ps.explain("budget", p, label)}
    limit = 180 if c.kind == "cli" else 45
    tcfg = c.model_copy(update={"max_output_tokens": 256, "timeout_s": min(c.timeout_s or limit, limit)})
    sid = f"test-{uuid.uuid4().hex[:8]}"
    t0 = time.monotonic()
    try:
        prov = agent_mod.make_provider(tcfg)
        res = await prov.chat([dict(m) for m in TEST_MESSAGES], [])
    except ProviderError as e:
        audit.append(store, sid, c.id, c.model, "error", "connection_test", None, {"error": str(e)[:500], "code": e.code})
        return {"ok": False, "ms": int((time.monotonic() - t0) * 1000), **ps.explain(e.code, p, label, str(e))}
    except Exception as e:  # noqa: BLE001 - e.g. the credential store can't be read
        audit.append(store, sid, c.id, c.model, "error", "connection_test", None, {"error": type(e).__name__})
        return {"ok": False, **ps.explain("unknown", p, label, f"{type(e).__name__}: {str(e)[:200]}")}
    ms = int((time.monotonic() - t0) * 1000)
    audit.append(store, sid, c.id, c.model, "model", "connection_test", None,
                 {"text": (res.text or "")[:200], **({"served_by": res.served_by} if res.served_by else {})},
                 res.tokens_in, res.tokens_out, res.cache_read, res.cache_write)
    cost = agent_mod.provider_cost(c, res.tokens_in, res.tokens_out, res.cache_read, res.cache_write)
    reply = (res.text or "").strip()
    via = getattr(res, "served_by", "") or ""
    took = f"{ms} ms" if ms < 1000 else f"{ms / 1000:.1f} s"
    took_bn = f"{ms} মিলিসেকেন্ডে" if ms < 1000 else f"{ms / 1000:.1f} সেকেন্ডে"
    return {"ok": True, "code": "ok", "ms": ms, "reply": reply[:200], "tokens_in": res.tokens_in, "tokens_out": res.tokens_out,
            "cost_usd": round(cost, 6), "served_by": via,
            "en": f"{label} answered in {took}." + (f" Served by {via}." if via else "")
            + ("" if reply else " (The reply was empty, but the connection works.)"),
            "bn": f"{label} {took_bn} উত্তর দিয়েছে।" + (f" যে model উত্তর লিখেছে: {via}।" if via else "")
            + ("" if reply else " (উত্তর খালি, তবে connection কাজ করছে।)")}


def register(app: Any, engine: Any, deps: list[Any], settings_file: Any = None) -> None:
    A = deps
    lock = asyncio.Lock()

    def providers() -> list[AIProviderConfig]:
        return engine.settings.ai.providers

    def find(pid: str) -> AIProviderConfig:
        c = next((x for x in providers() if x.id == pid), None)
        if c is None:
            raise HTTPException(404, f"no AI provider {pid}")
        return c

    def save() -> None:
        if settings_file is not None:
            save_settings(engine.settings, settings_file)

    def set_fallback(ids: list[str]) -> None:
        r = get_routing(engine.store)
        set_routing(engine.store, ids, r["auto_ollama"], r["daily_budget_usd"])

    def view(remote: bool) -> dict[str, Any]:
        r = get_routing(engine.store)
        return {"providers": [summary(c) for c in providers()], "fallback": r["fallback"], "auto_ollama": r["auto_ollama"],
                "default_provider": engine.settings.ai.default_provider, "remote": remote}

    @app.get("/ai/presets", dependencies=A)
    async def presets_get(x_tt_remote: str = Header(default="")):
        remote = x_tt_remote == "1"
        items = await ps.detect(providers(), secrets.has_secret, get_secret=secrets.get_secret)
        if remote:  # paths on the PC are not needed on the phone
            for d in items:
                d["detected"].pop("path", None)
        return {"groups": [{"id": g, "label": ps.GROUP_LABELS[g]} for g in ps.GROUPS], "presets": items,
                "price_checked_on": ps.PRICE_CHECKED_ON, **view(remote)}

    @app.get("/ai/providers", dependencies=A)
    async def providers_get(x_tt_remote: str = Header(default="")):
        return view(x_tt_remote == "1")

    @app.post("/ai/providers", dependencies=A)
    async def provider_add(body: ProviderIn, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote, "AI providers")
        try:
            p = ps.get(body.preset_id)
        except KeyError as e:
            raise HTTPException(400, str(e)) from e
        async with lock:
            pid = ps.new_provider_id(p.id, {c.id for c in providers()})
            try:
                c = ps.build_config(p, pid, body.label, body.model, body.base_url, body.price_in_per_mtok,
                                    body.price_out_per_mtok, body.azure_deployment, body.api_version, body.native_tools,
                                    body.timeout_s)
            except ValueError as e:
                raise HTTPException(400, str(e)[:300]) from e
            engine.settings.ai.providers = providers() + [c]
            if not engine.settings.ai.default_provider:
                engine.settings.ai.default_provider = c.id
            save()
            if body.add_to_fallback:
                fb = [x for x in get_routing(engine.store)["fallback"] if x != c.id] + [c.id]
                set_fallback(fb[:8])
        return {"provider": summary(c), **view(False)}

    @app.put("/ai/providers/{pid}", dependencies=A)
    async def provider_edit(pid: str, body: ProviderPatch, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote, "AI providers")
        async with lock:
            c = find(pid)
            p = ps.preset_of(c)
            upd = body.model_dump(exclude_none=True)
            try:
                # an entry made from a preset, or an older CLI entry (settings.json from before the presets), which
                # becomes the preset's entry so the app builds its command
                if p is not None and (c.preset == p.id or (p.kind == "cli" and c.kind == "cli" and not c.cli_kind)):
                    new = ps.build_config(
                        p, c.id, upd.get("label", c.label), upd.get("model", c.model), upd.get("base_url", c.base_url),
                        upd.get("price_in_per_mtok", c.price_in_per_mtok), upd.get("price_out_per_mtok", c.price_out_per_mtok),
                        upd.get("azure_deployment", c.azure_deployment), upd.get("api_version", c.api_version),
                        upd.get("native_tools", c.native_tools), upd.get("timeout_s", c.timeout_s))
                    # a model picked from the list without prices typed: that model's preset prices
                    if "model" in upd and "price_in_per_mtok" not in upd and "price_out_per_mtok" not in upd:
                        choice = next((m for m in p.models if m.id == new.model), None)
                        if choice and p.kind != "cli":
                            new = new.model_copy(update={"price_in_per_mtok": choice.price_in, "price_out_per_mtok": choice.price_out})
                    new = new.model_copy(update={"key_ref": c.key_ref, "max_output_tokens": c.max_output_tokens})
                else:
                    # an entry written by hand in settings.json: only the safe fields change here
                    if "base_url" in upd or "azure_deployment" in upd or "api_version" in upd:
                        raise ValueError("this provider was written in settings.json: change its URL there")
                    if upd.get("model") and not ps.MODEL_RE.match(upd["model"]):
                        raise ValueError("bad model name")
                    if c.kind == "cli" and "model" in upd and not c.cli_kind:
                        raise ValueError("this CLI's model is set by its command in settings.json")
                    keep = {k: v for k, v in upd.items() if k in ("label", "model", "price_in_per_mtok", "price_out_per_mtok",
                                                                  "native_tools", "timeout_s")}
                    new = c.model_copy(update=keep)
            except ValueError as e:
                raise HTTPException(400, str(e)[:300]) from e
            engine.settings.ai.providers = [new if x.id == pid else x for x in providers()]
            save()
        return {"provider": summary(new), **view(False)}

    @app.delete("/ai/providers/{pid}", dependencies=A)
    async def provider_remove(pid: str, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote, "AI providers")
        async with lock:
            c = find(pid)
            rest = [x for x in providers() if x.id != pid]
            engine.settings.ai.providers = rest
            if engine.settings.ai.default_provider == pid:
                engine.settings.ai.default_provider = rest[0].id if rest else ""
            save()
            if c.key_ref and not any(x.key_ref == c.key_ref for x in rest):
                secrets.delete_secret(c.key_ref)
            fb = get_routing(engine.store)["fallback"]
            if pid in fb:
                set_fallback([x for x in fb if x != pid])
        return {"ok": True, **view(False)}

    @app.post("/ai/providers/{pid}/key", dependencies=A)
    async def provider_key(pid: str, body: KeyIn, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote, "API keys")
        c = find(pid)
        if not c.key_ref:
            raise HTTPException(400, f"{c.label or c.id} uses no API key")
        value = body.value.strip()
        if len(value) < 8 or any(ch.isspace() for ch in value):
            raise HTTPException(400, "that does not look like an API key (it has spaces or line breaks, or is too short)")
        existed = secrets.has_secret(c.key_ref)
        try:
            secrets.set_secret(c.key_ref, value)
        except Exception as e:  # noqa: BLE001 - no credential store backend
            raise HTTPException(500, f"the key could not be saved in the credential store ({type(e).__name__})") from e
        audit_events.record(engine.store, audit_events.actor_of(x_tt_remote), "secret_write", "", None,
                            {"ref": c.key_ref, "overwritten": existed, "via": "ai_provider_key"})
        return {"ok": True, "has_key": True}

    @app.delete("/ai/providers/{pid}/key", dependencies=A)
    async def provider_key_delete(pid: str, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote, "API keys")
        c = find(pid)
        if c.key_ref:
            secrets.delete_secret(c.key_ref)
            audit_events.record(engine.store, audit_events.actor_of(x_tt_remote), "secret_delete", "", None,
                                {"ref": c.key_ref, "via": "ai_provider_key"})
        return {"ok": True, "has_key": False}

    @app.post("/ai/providers/{pid}/test", dependencies=A)
    async def provider_test(pid: str, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote, "a provider test (it runs a program or spends on the API)")
        return await run_test(engine, find(pid))

    @app.put("/ai/providers-fallback", dependencies=A)
    async def provider_fallback(body: FallbackIn, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote, "the fallback order")
        ids = {c.id for c in providers()}
        bad = [x for x in body.fallback if x not in ids]
        if bad:
            raise HTTPException(400, f"no AI provider {bad[0]}")
        try:
            set_fallback(body.fallback)
        except ValueError as e:
            raise HTTPException(400, str(e)[:300]) from e
        return view(False)
