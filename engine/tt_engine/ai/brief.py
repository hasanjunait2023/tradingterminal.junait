"""Morning brief on a schedule (runs inside the engine process, on the PC).

At the time set in AI settings (the PC's local time, Dhaka on Junait's PC), on weekdays unless he turned weekends
on, the engine runs the morning-brief skill for his watchlist with READ-ONLY tools only: no proposals, alerts,
memory, notes, analyses, chart drawings or orders can come out of an unattended run, whatever the model or a
headline says. The brief is stored (history in AI settings and the chat's bell), announced in the app, and sent to
Telegram when his account notifications have a Telegram chat id (the same bot as price alerts; nothing in the
notification settings is changed). Each run is budget-checked first: over the daily or monthly cap it is skipped
and the skip is recorded.

The settings (on/off, time, weekdays, watchlist, provider, Telegram) can only be changed on the PC.
A run that the PC missed (switched off at that time) still happens when the engine starts within CATCH_UP_H hours.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import logging
import re
from typing import Any, Optional

from ..db import Store, now_ms
from .common import clip

log = logging.getLogger(__name__)

KEY = "ai.brief"
CATCH_UP_H = 3
TICK_S = 30
MAX_WATCHLIST = 12
TELEGRAM_MAX = 3500
SCHEMA = """
CREATE TABLE IF NOT EXISTS ai_briefs (
    id INTEGER PRIMARY KEY,
    created_ms INTEGER NOT NULL,
    trigger TEXT NOT NULL,
    provider TEXT, model TEXT,
    status TEXT NOT NULL,
    watchlist TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    error TEXT,
    unverified TEXT,
    delivered TEXT NOT NULL DEFAULT '',
    cost_usd REAL NOT NULL DEFAULT 0,
    session_id TEXT
);
"""
DEFAULTS: dict[str, Any] = {"enabled": False, "time": "13:30", "weekdays_only": True,
                            "watchlist": ["XAUUSD", "EURUSD", "GBPUSD"], "provider_id": "", "telegram": True}
SYMBOL_RX = re.compile(r"^[A-Z0-9._#-]{2,20}$")


def ensure(store: Store) -> None:
    if not getattr(store, "_tt_brief_schema", False):
        store.executescript(SCHEMA)
        store._tt_brief_schema = True  # type: ignore[attr-defined]


def get_settings(store: Store) -> dict[str, Any]:
    v = store.kv_get(KEY, None) or {}
    out = {**DEFAULTS, **{k: v[k] for k in DEFAULTS if k in v}}
    out["last_run_date"] = v.get("last_run_date")
    out["updated_ms"] = v.get("updated_ms")
    return out


def set_settings(store: Store, enabled: bool, time: str, weekdays_only: bool, watchlist: list[str], provider_id: str = "",
                 telegram: bool = True) -> dict[str, Any]:
    if not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", time or ""):
        raise ValueError("time must be HH:MM (24-hour, the PC's local time)")
    wl: list[str] = []
    for s in watchlist or []:
        s = str(s).strip().upper()
        if not SYMBOL_RX.match(s):
            raise ValueError(f"bad symbol {s[:20]}")
        if s not in wl:
            wl.append(s)
    if not wl:
        raise ValueError("the watchlist needs at least one symbol")
    if len(wl) > MAX_WATCHLIST:
        raise ValueError(f"at most {MAX_WATCHLIST} symbols")
    if provider_id and not re.fullmatch(r"[\w.-]{1,64}", provider_id):
        raise ValueError("bad provider id")
    cur = store.kv_get(KEY, None) or {}
    store.kv_set(KEY, {"enabled": bool(enabled), "time": time, "weekdays_only": bool(weekdays_only), "watchlist": wl,
                       "provider_id": provider_id or "", "telegram": bool(telegram),
                       "last_run_date": cur.get("last_run_date"), "updated_ms": now_ms()})
    return get_settings(store)


def due(settings: dict[str, Any], now: dt.datetime) -> bool:
    """now is the PC's local time (aware). True when today's brief should run now."""
    if not settings.get("enabled"):
        return False
    if settings.get("weekdays_only", True) and now.weekday() >= 5:
        return False
    if settings.get("last_run_date") == now.date().isoformat():
        return False
    h, m = (int(x) for x in str(settings.get("time") or "13:30").split(":"))
    at = now.replace(hour=h, minute=m, second=0, microsecond=0)
    return at <= now < at + dt.timedelta(hours=CATCH_UP_H)


def brief_prompt(watchlist: list[str]) -> str:
    return ("Scheduled morning brief (an unattended run on the PC: nobody is reading live). Load the morning-brief skill "
            "and follow it. Watchlist for this brief: " + ", ".join(watchlist) + ". You have read-only tools only: do "
            "not propose trades, alerts, memories or notes, and do not ask questions; end with the plan for today.")


def history(store: Store, limit: int = 20) -> list[dict[str, Any]]:
    ensure(store)
    return store.query("SELECT id, created_ms, trigger, provider, model, status, watchlist, substr(text,1,400) AS preview, "
                       "error, delivered, cost_usd FROM ai_briefs ORDER BY created_ms DESC, id DESC LIMIT ?",
                       (max(1, min(limit, 200)),))


def get_brief(store: Store, bid: int) -> Optional[dict[str, Any]]:
    ensure(store)
    return store.one("SELECT * FROM ai_briefs WHERE id=?", (int(bid),))


def _record(store: Store, trigger: str, status: str, watchlist: list[str], text: str = "", error: str = "",
            provider: str = "", model: str = "", unverified: Optional[list[str]] = None, cost: float = 0.0,
            session_id: str = "", delivered: str = "") -> int:
    import json

    ensure(store)
    cur = store.execute("INSERT INTO ai_briefs(created_ms,trigger,provider,model,status,watchlist,text,error,unverified,"
                        "delivered,cost_usd,session_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                        (now_ms(), trigger, provider, model, status, ",".join(watchlist), text, error or None,
                         json.dumps(unverified or []), delivered, float(cost or 0), session_id))
    return int(cur.lastrowid)


async def run_brief(engine: Any, trigger: str = "scheduled", provider=None, provider_factory=None) -> dict[str, Any]:
    """Runs one brief now and records it. provider/provider_factory: tests and evals (a scripted model)."""
    from .agent import Agent, BudgetExceeded
    from .evals import pick_account
    from .model_routes import resolve
    from .providers import ProviderError
    from .tools import READ_ONLY_TOOLS

    store = engine.store
    ensure(store)
    s = get_settings(store)
    cfg = engine.settings.ai
    # the brief route (AI settings > Model routing), else the brief's own provider, else the chat model
    r = resolve(store, cfg, "brief", legacy=s["provider_id"])
    pcfg = r.cfg
    wl = list(s["watchlist"])
    if pcfg is None:
        why = r.note or "no AI provider is set up"
        rid = _record(store, trigger, "error", wl, error=why)
        return {"id": rid, "status": "error", "error": why}
    kw: dict[str, Any] = {}
    if provider_factory is not None:
        kw["provider_factory"] = provider_factory
    try:
        agent = Agent(engine, cfg, pcfg, provider=provider, account_id=pick_account(engine), session_prefix="brief",
                      allowed_tools=READ_ONLY_TOOLS, max_rounds=14, route="brief", route_note=r.note, **kw)
        agent._check_budget()  # noqa: SLF001 - skip before any model call when the cap is used up
    except BudgetExceeded as e:
        rid = _record(store, trigger, "skipped", wl, error=str(e)[:300], provider=pcfg.id, model=pcfg.model)
        return {"id": rid, "status": "skipped", "error": str(e)}
    except Exception as e:  # noqa: BLE001 - e.g. the provider's key is missing
        rid = _record(store, trigger, "error", wl, error=f"{type(e).__name__}: {str(e)[:250]}", provider=pcfg.id,
                      model=pcfg.model)
        return {"id": rid, "status": "error", "error": str(e)[:300]}
    texts: list[str] = []
    unverified: list[str] = []
    cost = 0.0
    try:
        async for ev in agent.ask(brief_prompt(wl)):
            if ev.get("type") == "text" and ev.get("text"):
                texts.append(ev["text"])
            elif ev.get("type") == "grounding" and ev.get("stage") == "final":
                unverified = list(ev.get("unverified") or [])
            elif ev.get("type") == "usage":
                cost = float(ev.get("cost_usd") or 0)
    except (ProviderError, BudgetExceeded) as e:
        rid = _record(store, trigger, "error" if isinstance(e, ProviderError) else "skipped", wl, error=str(e)[:300],
                      provider=agent.pcfg.id, model=agent.pcfg.model, session_id=agent.session_id)
        return {"id": rid, "status": "error", "error": str(e)[:300]}
    text = texts[-1] if texts else ""
    delivered = await deliver(engine, s, text, unverified)
    rid = _record(store, trigger, "ok", wl, text=text, provider=agent.pcfg.id, model=agent.pcfg.model,
                  unverified=unverified, cost=cost, session_id=agent.session_id, delivered=",".join(delivered))
    engine.emit({"type": "ai_brief", "brief": {"id": rid, "created_ms": now_ms(), "preview": clip(text, 300),
                                               "unverified": len(unverified), "watchlist": wl}})
    return {"id": rid, "status": "ok", "text": text, "unverified": unverified, "delivered": delivered, "cost_usd": cost}


async def deliver(engine: Any, s: dict[str, Any], text: str, unverified: list[str]) -> list[str]:
    """The app event always; Telegram when his notification settings have a chat id and the bot token is set.
    Reads the notification settings, never changes them."""
    out = ["app"]
    if not s.get("telegram") or not text:
        return out
    try:
        from .. import secrets as _sec
        from ..alerts import TELEGRAM_REF, NotifySettings

        ns = NotifySettings.model_validate(engine.store.kv_get("notify.settings", {}) or {})
        if not (ns.enabled and ns.telegram and ns.telegram_chat_id):
            return out
        token = _sec.get_secret(TELEGRAM_REF)
        if not token:
            return out
        body = "Morning brief\n\n" + clip(text, TELEGRAM_MAX)
        if unverified:
            body += f"\n\n(unverified numbers: {', '.join(unverified[:10])})"
        post = getattr(getattr(engine, "alerts", None), "_post", None)
        if post is not None and await post(f"https://api.telegram.org/bot{token}/sendMessage",
                                           {"chat_id": ns.telegram_chat_id, "text": body}):
            out.append("telegram")
    except Exception as e:  # noqa: BLE001 - a failed Telegram send never fails the brief
        log.warning("morning brief Telegram delivery failed: %s", type(e).__name__)
    return out


class BriefScheduler:
    def __init__(self, engine: Any):
        self.engine = engine
        self.running = False

    async def tick(self, now: Optional[dt.datetime] = None) -> Optional[dict[str, Any]]:
        store = self.engine.store
        now = now or dt.datetime.now().astimezone()
        s = get_settings(store)
        if self.running or not due(s, now):
            return None
        # mark today first: a crash or a slow model never makes it run twice
        cur = store.kv_get(KEY, None) or {}
        store.kv_set(KEY, {**cur, "last_run_date": now.date().isoformat()})
        self.running = True
        try:
            return await run_brief(self.engine, "scheduled")
        finally:
            self.running = False

    async def run(self) -> None:
        while True:
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001 - the scheduler keeps going
                log.error("morning brief scheduler: %s", e)
            await asyncio.sleep(TICK_S)
