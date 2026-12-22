"""HTTP routes for the trade side: exposure summary, prop presets / tracker / cost ledger, trade copier.

Every route that changes settings (copier config, ledger entries) is PC only: remote.py ALWAYS_BLOCKED lists them,
and they also refuse the remote gateway's X-TT-Remote header here, so the phone can read but never change them.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from typing import Any, Optional

from fastapi import FastAPI, Header, HTTPException

from . import audit_events, exposure
from .config import save_settings
from .copier import Copier, CopierConfig
from .models import PropRules
from .prop_presets import Ledger, LedgerEntry, apply_preset, presets, tracker


def _pc_only(x_tt_remote: str) -> None:
    if x_tt_remote == "1":
        raise HTTPException(403, "settings can only be changed on the PC")


def register(app: FastAPI, engine: Any, deps: list[Any], settings_file: Any = None) -> Copier:
    copier = Copier(engine)
    engine.copier = copier
    ledger = Ledger(engine.store)

    def rt_or_404(account_id: str) -> Any:
        try:
            return engine.rt(account_id)
        except KeyError:
            raise HTTPException(404, "no such account")

    # ----- exposure ----------------------------------------------------------------------------------------
    @app.get("/exposure/{account_id}", dependencies=deps)
    async def get_exposure(account_id: str):
        rt = rt_or_404(account_id)
        syms = [p.symbol for p in rt.positions] + [o.symbol for o in rt.pendings]
        out: dict[str, Any] = {"account_id": account_id, "currency": {}, "asset_class": {}, "groups": [],
                               "caps": {k: rt.cfg.risk.model_dump()[k] for k in (
                                   "max_currency_risk_pct", "asset_class_risk_pct", "max_correlated_risk_pct",
                                   "max_trades_per_day", "max_trades_per_symbol_per_day")}}
        if not syms or rt.info is None or rt.status != "connected":
            return out
        try:
            ctx = await engine._context(rt, syms[0])
        except Exception as e:  # noqa: BLE001
            return {**out, "error": str(e)}
        items, _ = exposure.collect_open(ctx, rt.positions, rt.pendings)
        return {**out, **exposure.summary(rt.cfg, rt.info, items)}

    # ----- prop presets and tracker ------------------------------------------------------------------------
    @app.get("/prop/presets", dependencies=deps)
    async def get_presets():
        return {"presets": presets(), "note": "Presets fill the form only. Open the source page and check the rules "
                                              "before you save: firms change them often."}

    @app.get("/prop/presets/{preset_id}/fill/{account_id}", dependencies=deps)
    async def fill_preset(preset_id: str, account_id: str):
        rt = rt_or_404(account_id)
        try:
            return {"prop": apply_preset(rt.cfg.prop, preset_id).model_dump(), "saved": False}
        except KeyError as e:
            raise HTTPException(404, str(e))

    @app.put("/settings/accounts/{account_id}/prop", dependencies=deps)
    async def put_prop(account_id: str, prop: Optional[PropRules] = None, confirm: str = "",
                       x_tt_remote: str = Header(default="")):
        """Save one account's prop-firm rules (a preset, or typed), live. An empty body removes them.
        Turning the live equity guard off (or removing the rules, which removes the guard) needs
        ?confirm=GUARD-OFF, typed in the app (SEC-06)."""
        _pc_only(x_tt_remote)
        rt = rt_or_404(account_id)
        old_guard = bool(rt.cfg.prop and rt.cfg.prop.live_guard)
        new_guard = bool(prop and prop.live_guard)
        if old_guard and not new_guard and not audit_events.confirm_ok(confirm, ["GUARD-OFF"]):
            audit_events.record(engine.store, audit_events.actor_of(x_tt_remote),
                                "settings_prop_denied", account_id, None, {"reason": "guard off without confirm"})
            raise HTTPException(400, "turning the live equity guard off needs a typed confirmation: "
                                     "type GUARD-OFF to confirm")
        rt.cfg = rt.cfg.model_copy(update={"prop": prop})
        engine.settings.accounts = [a.model_copy(update={"prop": prop}) if a.id == account_id else a
                                    for a in engine.settings.accounts]
        if settings_file is not None:
            save_settings(engine.settings, settings_file)
        engine._emit_account(rt)
        audit_events.record(engine.store, audit_events.actor_of(x_tt_remote), "settings_prop", account_id, None,
                            {"removed": prop is None, "live_guard": new_guard, "firm": prop.firm if prop else ""})
        return {"ok": True, "prop": prop.model_dump() if prop else None}

    @app.get("/prop/{account_id}/tracker", dependencies=deps)
    async def get_tracker(account_id: str, since: Optional[str] = None):
        rt_or_404(account_id)
        if since is not None and not (len(since) == 10 and since[4] == "-" and since[7] == "-"):
            raise HTTPException(400, "since is a date, YYYY-MM-DD")
        return tracker(engine, account_id, since)

    # ----- ledger ------------------------------------------------------------------------------------------
    @app.get("/prop/ledger", dependencies=deps)
    async def get_ledger(account_id: Optional[str] = None):
        return {"entries": ledger.list(account_id), "summary": ledger.summary(account_id)}

    @app.post("/prop/ledger", dependencies=deps)
    async def add_ledger(e: LedgerEntry, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        return ledger.add(e)

    @app.put("/prop/ledger/{entry_id}", dependencies=deps)
    async def put_ledger(entry_id: int, e: LedgerEntry, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        row = ledger.update(entry_id, e)
        if row is None:
            raise HTTPException(404, "no such entry")
        return row

    @app.delete("/prop/ledger/{entry_id}", dependencies=deps)
    async def del_ledger(entry_id: int, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        if not ledger.delete(entry_id):
            raise HTTPException(404, "no such entry")
        return {"ok": True}

    # ----- copier ------------------------------------------------------------------------------------------
    @app.get("/copier", dependencies=deps)
    async def get_copier():
        cfg = copier.config()
        return {"config": cfg.model_dump(), "status": copier.status(), "warnings": copier.warnings(cfg)}

    @app.put("/copier", dependencies=deps)
    async def put_copier(cfg: CopierConfig, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        try:
            return await copier.set_config(cfg)
        except (ValueError, KeyError) as e:
            raise HTTPException(400, str(e))

    @app.get("/copier/links", dependencies=deps)
    async def get_links(status: Optional[str] = None, limit: int = 200):
        return {"links": copier.links(status, limit)}

    @app.get("/copier/log", dependencies=deps)
    async def get_log(limit: int = 100):
        return {"log": copier.log_rows(limit)}

    # the copier pass runs beside the engine for as long as the app runs (a no-op while it is off)
    inner = app.router.lifespan_context

    @asynccontextmanager
    async def lifespan(a: Any):
        async with inner(a) as state:
            task = asyncio.create_task(copier.loop())
            try:
                yield state
            finally:
                task.cancel()

    app.router.lifespan_context = lifespan
    return copier
