"""Local API for the desktop UI: REST + one WebSocket event stream.

Binds to 127.0.0.1 only, and every call needs the random token created at start-up (the
Electron app reads it from the engine's first stdout line). Without the token nothing can
place an order, even from this PC.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import functools
import math
import json
import logging
import re
import secrets as pysecrets
import uuid
from contextlib import asynccontextmanager
from typing import Annotated, Any, Literal, Optional

from fastapi import Body, Depends, FastAPI, Header, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from . import audit_events, conditions as cnd, crypto, diskguard, journal, planner, secrets
from . import conditions as cnd, crypto, journal, planner, secrets
from .build_info import public_build_info
from .alerts import AlertRule, NotifySettings
from .backtest import StrategySpec
from . import montecarlo, optimize as opt_mod, statement
from .ai.agent import Agent, BudgetExceeded
from .ai.providers import ProviderError
from .config import RemoteConfig, RithmicConfig, Settings, save_settings
from . import remote as rmt
from .db import now_ms
from .brokers.base import BrokerError
from .engine import Engine, UnknownAccount
from .trade_manager import ManageRules, OcoBody
from .contract import (CONTRACT_VERSION, AccountView, GroupOrderResult, HealthResponse,
                       InstrumentInfoResponse, KillResponse, LevelPriceResponse, OkResponse,
                       PlaceOrderResponse, PositionsResponse)
from .models import AccountConfig, OrderRequest, OrderResult, OrderSource, RiskDecision, RiskProfile, Side


def jsonable_errors(exc: RequestValidationError) -> list[dict[str, Any]]:
    out = []
    for e in exc.errors():
        e = dict(e)
        e.pop("ctx", None)  # may hold exception objects
        if "input" in e and not isinstance(e["input"], (str, int, float, bool, type(None), list, dict)):
            e["input"] = str(e["input"])
        out.append(e)
    return out


def finite_json(x: Any) -> Any:
    """NaN and infinity are not JSON: send them as null so one odd number never turns a
    response (positions, journal, a 422 echoing the bad input) into a 500."""
    if isinstance(x, float):
        return x if math.isfinite(x) else None
    if isinstance(x, dict):
        return {k: finite_json(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [finite_json(v) for v in x]
    return x


class SafeJSONResponse(JSONResponse):
    def render(self, content: Any) -> bytes:
        return json.dumps(finite_json(content), ensure_ascii=False, allow_nan=False, separators=(",", ":"),
                          default=str).encode("utf-8")


# Heavy research jobs (optimize, Monte Carlo, statement import) run one at a time in their own
# worker threads, so they can never starve order sending; a second one gets 429 while one runs.
HEAVY_JOBS: Optional[asyncio.Semaphore] = None
_HEAVY_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="tt-heavy")


@contextlib.asynccontextmanager
async def heavy_slot() -> Any:
    global HEAVY_JOBS
    if HEAVY_JOBS is None:
        HEAVY_JOBS = asyncio.Semaphore(1)
    sem = HEAVY_JOBS
    if sem.locked():
        raise HTTPException(429, "another optimization, Monte Carlo or import is still running; try again when it ends")
    async with sem:
        yield


async def heavy(fn: Any, *args: Any) -> Any:
    async with heavy_slot():
        return await asyncio.get_running_loop().run_in_executor(_HEAVY_POOL, functools.partial(fn, *args))


class ModifyBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    sl: Optional[float] = Field(None, gt=0)  # a price: never 0 or negative (0 would read as "no level")
    tp: Optional[float] = Field(None, gt=0)


class CloseBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    volume: Optional[float] = Field(None, gt=0)


class KillBody(BaseModel):
    on: bool
    close_positions: bool = False


class WatchBody(BaseModel):
    account_id: str
    symbol: str
    on: bool = True
    chart: bool = False  # visible-chart symbol: tick priority over watchlist


class GroupBody(BaseModel):
    group: str
    order: OrderRequest


class SecretBody(BaseModel):
    ref: str
    value: str
    # replacing a secret that already exists needs confirm == ref, typed by the trader in
    # Settings (SEC-06): a blind call cannot silently overwrite another account's password
    confirm: str = ""


class AccountPutBody(AccountConfig):
    # typed confirmation for dangerous flips (LIVE / PROP / GUARD-OFF, audit_events.py);
    # never saved into settings.json - put_account strips it back to a plain AccountConfig
    confirm: str = ""


class BacktestBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    account_id: str
    symbol: str
    timeframe: str = "15"
    from_ms: int
    to_ms: int
    strategy: StrategySpec


class ImportBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    label: str = Field(min_length=1, max_length=60)  # becomes the journal source "import:<label>"
    content_b64: str = Field(max_length=21_000_000)
    server_utc_offset_h: float = Field(0.0, ge=-12, le=14)


class Playbook(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    rules: list[str] = Field(default_factory=list, max_length=20)
    notes: str = Field("", max_length=2000)


class OptimizeBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    account_id: str
    symbol: str
    timeframe: str = "15"
    from_ms: int
    to_ms: int
    strategy: dict[str, Any]  # the base strategy; each variant is validated as a StrategySpec
    optimize: opt_mod.OptimizeSpec


class OrderFlowBody(BaseModel):
    source: str = Field("binance-futures", pattern=r"^(binance-futures|binance-spot|bybit-linear|bybit-spot|okx-swap|okx-spot|rithmic|replay|sim)$")
    symbol: str = Field(..., pattern=r"^[A-Za-z0-9/_.-]{1,64}$")
    bar_ms: int = Field(60_000, ge=1000, le=86_400_000)
    step: Optional[float] = Field(None, gt=0)
    backfill_min: int = Field(30, ge=0, le=240)


class CloseAllBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    which: Literal["all", "profitable", "losing", "buys", "sells", "symbol", "pendings"] = "all"
    symbol: Optional[str] = None


class PlanBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra="allow")
    account_id: str
    symbol: str


class LevelBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    account_id: str
    symbol: str
    side: Side
    entry: float = Field(gt=0)
    kind: Literal["price", "pips", "money", "equity_pct"]
    value: float = Field(gt=0)
    volume: float = Field(0.0, ge=0)
    role: Literal["sl", "tp"]


class ScreenBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    account_id: str
    symbols: list[str]
    timeframe: str = "60"
    condition: Optional[dict[str, Any]] = None


class ChatBody(BaseModel):
    text: str
    provider_id: Optional[str] = None
    account_id: Optional[str] = None
    session_id: Optional[str] = None
    image_b64: Optional[str] = None
    chart: dict[str, Any] = {}


# Electron loads file:// (Origin "null"); the Vite dev server runs on 5173. Any other web page is refused.
ALLOWED_ORIGINS = ["app://local", "null", "file://", "http://localhost:5173", "http://127.0.0.1:5173"]


class CatchAllErrors:
    """Pure ASGI: an exception no route handled is written to engine.log (uvicorn alone prints it to
    stderr, which the app keeps only 4 kB of) and answered as JSON 500 from inside the CORS layer, so the
    app sees "internal error" instead of a blocked response ("Failed to fetch"). The exception text is
    not sent (it may hold a URL with a key); engine.log has it, redacted."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        started = False

        async def send2(msg: Any) -> None:
            nonlocal started
            if msg.get("type") == "http.response.start":
                started = True
            await send(msg)

        try:
            await self.app(scope, receive, send2)
        except Exception as e:  # noqa: BLE001
            logging.getLogger("tt_engine.server").exception("unhandled error in %s %s", scope.get("method"), scope.get("path"))
            if started:
                raise
            resp = SafeJSONResponse(status_code=500, content={"detail": f"internal error ({type(e).__name__}); see engine.log"})
            await resp(scope, receive, send)


def create_app(engine: Engine, token: str, settings_file: Any = None, start_engine: bool = True) -> FastAPI:
    ui_waiters: dict[str, asyncio.Future] = {}
    agents: dict[str, Agent] = {}

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        if start_engine:
            await engine.start()
        yield
        if start_engine:
            await engine.stop()

    global HEAVY_JOBS
    HEAVY_JOBS = asyncio.Semaphore(1)
    app = FastAPI(title="Trading Terminal engine", lifespan=lifespan, default_response_class=SafeJSONResponse)

    @app.exception_handler(RequestValidationError)
    async def _bad_request(_request: Any, exc: RequestValidationError) -> SafeJSONResponse:
        return SafeJSONResponse(status_code=422, content={"detail": finite_json(jsonable_errors(exc))})

    # an unknown account or a broker refusal (unknown symbol, unsupported timeframe, terminal down) is an
    # answer with its reason, not a bare 500 the app can only show as "HTTP 500"
    @app.exception_handler(UnknownAccount)
    async def _unknown_account(_request: Any, exc: UnknownAccount) -> SafeJSONResponse:
        return SafeJSONResponse(status_code=404, content={"detail": str(exc)})

    @app.exception_handler(BrokerError)
    async def _broker_error(_request: Any, exc: BrokerError) -> SafeJSONResponse:
        return SafeJSONResponse(status_code=502, content={"detail": f"broker: {str(exc)[:300]}"})

    app.add_middleware(CatchAllErrors)  # inside CORS, so even a 500 reaches the app with its reason
    app.add_middleware(CORSMiddleware, allow_origins=ALLOWED_ORIGINS,
                       allow_methods=["*"], allow_headers=["*"])

    def auth(x_tt_token: str = Header(default="")) -> None:
        if not pysecrets.compare_digest(x_tt_token, token):
            raise HTTPException(401, "bad token")

    A = [Depends(auth)]

    def audit(x_tt_remote: str, action: str, account_id: str = "", ticket: Optional[int] = None,
              detail: Optional[dict[str, Any]] = None) -> None:
        audit_events.record(engine.store, audit_events.actor_of(x_tt_remote), action, account_id, ticket, detail)

    async def ui_call(method: str, params: dict[str, Any], timeout: float) -> Any:
        rid = uuid.uuid4().hex
        fut: asyncio.Future = asyncio.get_running_loop().create_future()
        ui_waiters[rid] = fut
        engine.emit({"type": "ui_request", "id": rid, "method": method, "params": params})
        try:
            return await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            return {"error": f"the chart window did not answer {method} in {timeout:g}s"}
        finally:
            ui_waiters.pop(rid, None)

    @app.get("/health", response_model=HealthResponse)
    async def health():
        # build = which commit this engine is (stamp from the installer bundle, or the
        # dev checkout's HEAD) + stale flag when the repo HEAD is known (audit F5/A-5)
        return {"ok": True, "time_ms": now_ms(), "contract_version": CONTRACT_VERSION, "build": public_build_info()}

    @app.get("/disk", dependencies=A)
    async def disk():
        """F4 disk guard for the status bar: free space where the data folder lives."""
        from pathlib import Path
        base = Path(str(getattr(engine.store, "path", ":memory:")))
        return diskguard.disk_status(base.parent if str(base) != ":memory:" else ".")

    @app.get("/accounts", dependencies=A, response_model=list[AccountView])
    async def accounts():
        return [engine.account_view(rt) for rt in engine.accounts.values()]

    @app.get("/mcp-guard", dependencies=A)
    async def mcp_guard_status():
        # SEC-01: MT5 internal MCP/AI server probe state; the desktop shows a red banner and new
        # warning only while detected (Boss 2026-12-22). Status only — nothing here can connect.
        return engine.mcp_guard.status()
    @app.get("/accounts/{account_id}/latency", dependencies=A)
    async def account_latency(account_id: str):
        # click-to-ack p50/p95/p99 + per-segment percentiles + last order (tt_engine/latency.py);
        # the same summary rides in every account view, this route is for tools/bench checks
        if account_id not in engine.accounts:
            raise HTTPException(404, f"no account {account_id}")
        return engine.latency_summary(account_id)

    @app.get("/accounts/{account_id}/positions", dependencies=A, response_model=PositionsResponse)
    async def positions(account_id: str):
        rt = await engine.refresh(account_id)
        return {"positions": [p.model_dump() for p in rt.positions], "pendings": [o.model_dump() for o in rt.pendings]}

    @app.post("/orders/preview", dependencies=A, response_model=RiskDecision)
    async def preview(req: OrderRequest):
        return (await engine.preview(req)).model_dump()

    @app.post("/orders", dependencies=A, response_model=PlaceOrderResponse)
    async def place(req: OrderRequest):
        if req.source is OrderSource.AI_PROPOSAL:
            raise HTTPException(400, "AI orders go through /proposals/{id}/accept")
        return await engine.place(req)

    @app.post("/orders/group", dependencies=A, response_model=list[GroupOrderResult])
    async def place_group(body: GroupBody):
        if body.order.source is OrderSource.AI_PROPOSAL:
            raise HTTPException(400, "AI orders go through /proposals/{id}/accept")
        try:
            return await engine.place_group(body.group, body.order)
        except (KeyError, ValueError) as e:
            raise HTTPException(400, str(e))

    @app.post("/positions/{account_id}/{ticket}/modify", dependencies=A, response_model=OrderResult)
    async def modify(account_id: str, ticket: int, body: ModifyBody, x_tt_remote: str = Header(default="")):
        # a field left out of the body keeps its current value; an explicit null removes it
        sl = body.sl if "sl" in body.model_fields_set else "keep"
        tp = body.tp if "tp" in body.model_fields_set else "keep"
        res = await engine.modify(account_id, ticket, sl, tp)
        audit(x_tt_remote, "position_modify", account_id, ticket,
              {"sl": sl, "tp": tp, "ok": res.get("ok"), "retcode": res.get("retcode"), "message": res.get("message", "")})
        return res

    @app.post("/positions/{account_id}/{ticket}/close", dependencies=A, response_model=OrderResult)
    async def close(account_id: str, ticket: int, body: CloseBody = Body(default=CloseBody()),
                    x_tt_remote: str = Header(default="")):
        res = await engine.close(account_id, ticket, body.volume)
        audit(x_tt_remote, "position_close", account_id, ticket,
              {"volume": body.volume, "ok": res.get("ok"), "retcode": res.get("retcode"),
               "message": res.get("message", "")})
        return res

    @app.post("/orders/{account_id}/{ticket}/cancel", dependencies=A, response_model=OrderResult)
    async def cancel(account_id: str, ticket: int, x_tt_remote: str = Header(default="")):
        res = await engine.cancel(account_id, ticket)
        audit(x_tt_remote, "order_cancel", account_id, ticket,
              {"ok": res.get("ok"), "retcode": res.get("retcode"), "message": res.get("message", "")})
        return res

    @app.post("/accounts/{account_id}/close_all", dependencies=A, response_model=list[OrderResult])
    async def close_all(account_id: str, body: CloseAllBody = Body(default=CloseAllBody()),
                        x_tt_remote: str = Header(default="")):
        try:
            res = await engine.close_all(account_id, which=body.which, symbol=body.symbol)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e
        audit(x_tt_remote, "close_all", account_id, None,
              {"which": body.which, "symbol": body.symbol, "results": len(res),
               "ok": sum(1 for r in res if r.get("ok"))})
        return res

    @app.post("/accounts/{account_id}/kill", dependencies=A, response_model=KillResponse)
    async def kill(account_id: str, body: KillBody, x_tt_remote: str = Header(default="")):
        res = await engine.set_kill_switch(account_id, body.on, body.close_positions)
        audit(x_tt_remote, "kill_switch", account_id, None,
              {"on": body.on, "close_positions": body.close_positions})
        return res

    @app.get("/symbols/{account_id}", dependencies=A, response_model=list[str])
    async def symbols(account_id: str):
        return await engine.symbols(account_id)

    @app.get("/bars", dependencies=A)
    async def bars(account_id: str, symbol: str, timeframe: str = "60", from_ms: Optional[int] = Query(None, alias="from"),
                   to_ms: Optional[int] = Query(None, alias="to"), limit: int = 1000):
        return await engine.bars(account_id, symbol, timeframe, from_ms, to_ms, max(1, min(limit, 5000)))

    @app.post("/watch", dependencies=A, response_model=OkResponse)
    async def watch(body: WatchBody):
        engine.watch_symbol(body.account_id, body.symbol, body.on, chart=body.chart)
        return {"ok": True}

    # ----- journal ---------------------------------------------------------------------
    @app.get("/journal/trades", dependencies=A)
    async def trades(account_id: Optional[str] = None, limit: int = 500):
        rows = journal.list_trades(engine.store, account_id, limit)
        return {"trades": rows, "stats": journal.stats(rows)}

    @app.put("/journal/{account_id}/{position_id}", dependencies=A)
    async def journal_entry(account_id: str, position_id: int, fields: dict[str, Any]):
        # the screenshot list belongs to /journal/media (journal_media.py): set here, it could point a trade at
        # another trade's files (then deleted through it) or wipe a picture taken while the editor was open
        fields = {k: v for k, v in fields.items() if k != "screenshots"}
        journal.upsert_entry(engine.store, account_id, position_id, fields)
        return {"ok": True}

    @app.get("/journal/sources", dependencies=A)
    async def journal_sources():
        rows = engine.store.query("SELECT account_id, COUNT(*) AS n FROM trades GROUP BY account_id ORDER BY account_id")
        return [{"id": r["account_id"], "trades": r["n"], "imported": r["account_id"].startswith("import:")} for r in rows]

    @app.get("/journal/calendar", dependencies=A)
    async def journal_calendar(from_ms: int, to_ms: int, account_id: Optional[str] = None, tz_min: int = 0):
        trades = journal.closed_between(engine.store, account_id, from_ms, to_ms)
        return journal.calendar(trades, max(-840, min(840, tz_min)))

    @app.get("/journal/breakdown", dependencies=A)
    async def journal_breakdown(from_ms: int, to_ms: int, account_id: Optional[str] = None, tz_min: int = 0):
        trades = journal.closed_between(engine.store, account_id, from_ms, to_ms)
        return journal.breakdown(trades, max(-840, min(840, tz_min)))

    @app.post("/journal/import", dependencies=A)
    async def journal_import(body: ImportBody):
        try:
            return await heavy(statement.import_report, engine.store, statement.source_id(body.label),
                                           body.content_b64, body.server_utc_offset_h)
        except (ValueError, UnicodeError, OverflowError) as e:
            raise HTTPException(400, str(e)[:300]) from e

    @app.get("/journal/playbooks", dependencies=A)
    async def get_playbooks():
        return engine.store.kv_get("journal.playbooks", [])

    @app.put("/journal/playbooks", dependencies=A)
    async def put_playbooks(books: Annotated[list[Playbook], Field(max_length=50)]):
        engine.store.kv_set("journal.playbooks", [b.model_dump() for b in books])
        return {"ok": True}

    @app.post("/journal/sync", dependencies=A)
    async def journal_sync():
        return {aid: await engine.sync_deals(aid) for aid, rt in engine.accounts.items() if rt.status == "connected"}

    # ----- AI proposals: the only way an AI idea becomes an order is this click ------------
    @app.get("/proposals", dependencies=A)
    async def proposals(status: str = "shown"):
        return [dict(r, body=json.loads(r["body"])) for r in
                engine.store.query("SELECT * FROM proposals WHERE status=? ORDER BY created_ms DESC LIMIT 50", (status,))]

    @app.post("/proposals/{pid}/accept", dependencies=A)
    async def accept(pid: str):
        row = engine.store.one("SELECT * FROM proposals WHERE id=?", (pid,))
        if not row:
            raise HTTPException(404, "no such proposal")
        if row["status"] not in ("shown",):
            raise HTTPException(409, f"proposal is {row['status']}")
        if now_ms() - row["created_ms"] > 30 * 60_000:
            engine.store.execute("UPDATE proposals SET status='expired' WHERE id=?", (pid,))
            raise HTTPException(409, "proposal is older than 30 minutes; ask for a fresh one")
        b = json.loads(row["body"])
        req = OrderRequest(client_order_id=f"ai-{pid}", account_id=b["account_id"], symbol=b["symbol"], side=b["side"],
                           type=b["order_type"], price=b.get("entry") if b["order_type"] != "market" else None,
                           sl=b.get("sl"), tp=b.get("tp"), risk_pct=b.get("risk_pct"), source="ai_proposal",
                           proposal_id=pid, comment="ai proposal")
        res = await engine.place(req)
        status = "accepted" if (res.get("ok") or res.get("duplicate")) else "failed"
        engine.store.execute("UPDATE proposals SET status=?, decided_ms=?, client_order_id=? WHERE id=?",
                             (status, now_ms(), req.client_order_id, pid))
        return res

    @app.post("/proposals/{pid}/reject", dependencies=A)
    async def reject(pid: str):
        engine.store.execute("UPDATE proposals SET status='rejected', decided_ms=? WHERE id=? AND status='shown'",
                             (now_ms(), pid))
        return {"ok": True}

    # ----- AI chat (NDJSON stream) ----------------------------------------------------------
    @app.post("/ai/chat", dependencies=A)
    async def ai_chat(body: ChatBody, x_tt_remote: str = Header(default="")):
        # the remote gateway sets X-TT-Remote: 1 on every call it forwards (remote.py): from the phone, alerts, notes and
        # memories the AI asks for only ever become cards, confirmed later on the PC
        remote = x_tt_remote == "1"
        cfg = engine.settings.ai
        agent = agents.get(body.session_id or "")
        if agent is None:
            note = ""
            if body.provider_id:  # the provider he picked in the chat; none: the chat route (ai/model_routes.py)
                pcfg = next((p for p in cfg.providers if p.id == body.provider_id), None)
            else:
                from .ai.model_routes import resolve_chat
                r = resolve_chat(engine.store, cfg)
                pcfg, note = r.cfg, r.note
            if pcfg is None:
                raise HTTPException(400, f"no AI provider {body.provider_id or note or '(chat route)'}")
            agent = Agent(engine, cfg, pcfg, ui_call=ui_call, account_id=body.account_id or "", chart=body.chart,
                          route_note=note)
            agents[agent.session_id] = agent
        else:
            agent.tools.chart.update(body.chart)

        async def stream():
            try:
                async for ev in agent.ask(body.text, body.image_b64, remote=remote):
                    yield json.dumps({**ev, "session_id": agent.session_id}, default=str) + "\n"
            except (ProviderError, BudgetExceeded) as e:
                yield json.dumps({"type": "error", "message": str(e), "session_id": agent.session_id}) + "\n"

        return StreamingResponse(stream(), media_type="application/x-ndjson")

    @app.post("/ui/response/{rid}", dependencies=A)
    async def ui_response(rid: str, result: Any = Body(default=None)):
        fut = ui_waiters.get(rid)
        if fut and not fut.done():
            fut.set_result(result)
        return {"ok": True}

    # ----- settings & secrets (secrets are write-only) ------------------------------------------
    @app.get("/settings", dependencies=A)
    async def get_settings():
        s = engine.settings.model_dump()
        for p in s["ai"]["providers"]:
            p["has_key"] = secrets.has_secret(p["key_ref"]) if p["key_ref"] else None
        for a in s["accounts"]:
            a["has_password"] = secrets.has_secret(a["credential_ref"]) if a["credential_ref"] else None
        s["rithmic"]["has_password"] = secrets.has_secret(s["rithmic"]["password_ref"])
        s["signals"]["has_token"] = secrets.has_secret(s["signals"]["token_ref"])
        s["trade_signals"]["has_token"] = secrets.has_secret(s["trade_signals"]["token_ref"])
        s["sara"]["has_token"] = secrets.has_secret(s["sara"]["token_ref"])
        return s

    @app.put("/settings/accounts", dependencies=A)
    async def put_account(body: AccountPutBody, x_tt_remote: str = Header(default="")):
        acc = AccountConfig.model_validate(body.model_dump(exclude={"confirm"}))
        want_ref = f"exness_api:{acc.id}" if acc.platform == "exness_api" else f"mt5:{acc.id}"
        if acc.credential_ref and acc.credential_ref != want_ref:
            raise HTTPException(400, f"credential_ref must be {want_ref}")
        ceiling: RiskProfile = engine.settings.risk_ceiling
        if not acc.risk.is_not_looser_than(ceiling):
            raise HTTPException(400, "risk settings above the ceiling in settings.json can only be changed in that file")
        old = next((a for a in engine.settings.accounts if a.id == acc.id), None)
        # SEC-06: kind -> live/prop, live_guard off, allow_live_trading / live environment on
        # need the typed confirm word(s); without them nothing is saved
        need = audit_events.dangerous_account_changes(old, acc)
        if need and not audit_events.confirm_ok(body.confirm, need):
            audit(x_tt_remote, "settings_account_denied", acc.id, None,
                  {"need": need, "kind": acc.kind, "reason": "confirm missing"})
            raise HTTPException(400, f"this change needs a typed confirmation: type {' '.join(need)} to confirm")
        changed = sorted(k for k in acc.model_dump()
                         if old is None or acc.model_dump()[k] != old.model_dump()[k])
        accs = [a for a in engine.settings.accounts if a.id != acc.id] + [acc]
        engine.settings.accounts = accs
        if settings_file is not None:
            save_settings(engine.settings, settings_file)
        audit(x_tt_remote, "settings_account", acc.id, None,
              {"new": old is None, "changed": changed, "kind": acc.kind, "platform": acc.platform,
               "live_guard": bool(acc.prop and acc.prop.live_guard),
               "allow_live_trading": acc.allow_live_trading, "api_environment": acc.api_environment,
               "confirmed": need})
        return {"ok": True, "note": "restart the engine to connect a new or changed account"}

    @app.put("/settings/accounts/{account_id}/risk", dependencies=A)
    async def put_account_risk(account_id: str, prof: RiskProfile, x_tt_remote: str = Header(default="")):
        """Change one account's risk rules live (no restart). Only tighter than the ceiling."""
        if not prof.is_not_looser_than(engine.settings.risk_ceiling):
            raise HTTPException(400, "risk settings above the ceiling in settings.json can only be changed in that file")
        try:
            rt = engine.rt(account_id)
        except KeyError:
            raise HTTPException(404, "no such account")
        rt.cfg = rt.cfg.model_copy(update={"risk": prof})
        # change only the risk of the saved entry, so an edit saved for the next restart is kept
        engine.settings.accounts = [a.model_copy(update={"risk": prof}) if a.id == account_id else a
                                    for a in engine.settings.accounts]
        if settings_file is not None:
            save_settings(engine.settings, settings_file)
        engine._emit_account(rt)
        audit(x_tt_remote, "settings_account_risk", account_id, None, {"risk": prof.model_dump()})
        return {"ok": True, "risk": prof.model_dump()}

    @app.put("/settings/rithmic", dependencies=A)
    async def put_rithmic(cfg: RithmicConfig, x_tt_remote: str = Header(default="")):
        # the password reference is fixed and the gateway must be Rithmic's, so this route can never
        # be used to send another stored secret somewhere else
        host = cfg.url.split(":")[0].lower()
        if not (host == "rithmic.com" or host.endswith(".rithmic.com")):
            raise HTTPException(400, "the gateway URL must be a rithmic.com host")
        cfg = cfg.model_copy(update={"password_ref": "rithmic:password"})
        engine.settings.rithmic = cfg
        if settings_file is not None:
            save_settings(engine.settings, settings_file)
        audit(x_tt_remote, "settings_rithmic", "", None,
              {"enabled": cfg.enabled, "url": cfg.url, "system_name": cfg.system_name})
        return {"ok": True}

    # ----- remote access (devices are managed here; the gateway itself lives in remote.py) ------------
    devices = rmt.Devices(engine.store)
    app.state.devices = devices

    @app.get("/remote/status", dependencies=A)
    async def remote_status():
        cfg = engine.settings.remote
        return {**cfg.model_dump(), "totp_set": secrets.has_secret(rmt.TOTP_REF), "devices": devices.list()}

    @app.put("/settings/remote", dependencies=A)
    async def put_remote(cfg: RemoteConfig, x_tt_remote: str = Header(default="")):
        engine.settings.remote = cfg
        if settings_file is not None:
            save_settings(engine.settings, settings_file)
        audit(x_tt_remote, "settings_remote", "", None,
              {"enabled": cfg.enabled, "allow_trading": cfg.allow_trading, "session_days": cfg.session_days})
        return {"ok": True, "note": "restart the app to start or stop the gateway"}

    @app.post("/remote/setup", dependencies=A)
    async def remote_setup(rotate: bool = False, x_tt_remote: str = Header(default="")):
        """Creates (or replaces) the authenticator secret and returns it once, for Junait to scan on the PC."""
        if secrets.has_secret(rmt.TOTP_REF) and not rotate:
            raise HTTPException(409, "already set up; rotate to replace it (signs every device out)")
        sec = rmt.new_totp_secret()
        secrets.set_secret(rmt.TOTP_REF, sec)
        if rotate:
            for d in devices.list():
                devices.revoke(d["id"])
        audit(x_tt_remote, "secret_write", "", None, {"ref": rmt.TOTP_REF, "rotate": rotate, "via": "remote_setup"})
        return {"secret": sec, "otpauth": rmt.otpauth_uri(sec)}

    @app.post("/remote/devices/{did}/approve", dependencies=A)
    async def remote_approve(did: str, x_tt_remote: str = Header(default="")):
        if not devices.approve(did):
            raise HTTPException(404, "no pending device with that id, or its sign-in is older than 10 minutes")
        engine.emit({"type": "remote_device_approved", "id": did})
        audit(x_tt_remote, "remote_device_approve", "", None, {"device": did})
        return {"ok": True}

    @app.post("/remote/devices/{did}/revoke", dependencies=A)
    async def remote_revoke(did: str, x_tt_remote: str = Header(default="")):
        if not devices.revoke(did):
            raise HTTPException(404, "no such device")
        engine.emit({"type": "remote_device_removed", "id": did})
        audit(x_tt_remote, "remote_device_revoke", "", None, {"device": did})
        return {"ok": True}

    @app.post("/secrets", dependencies=A)
    async def put_secret(body: SecretBody, x_tt_remote: str = Header(default="")):
        # SEC-06: only refs that belong to a configured account/provider (or the two fixed
        # singletons) may be written here; remote:totp only via /remote/setup. Replacing an
        # existing secret additionally needs confirm == ref, typed in Settings.
        problem = audit_events.secret_ref_problem(body.ref, engine.settings)
        if problem:
            audit(x_tt_remote, "secret_write_denied", "", None, {"ref": body.ref[:128], "reason": problem})
            raise HTTPException(403, problem)
        exists = secrets.has_secret(body.ref)
        if exists and body.confirm != body.ref:
            audit(x_tt_remote, "secret_write_denied", "", None,
                  {"ref": body.ref, "reason": "overwrite without confirm"})
            raise HTTPException(400, f"a secret is already saved for {body.ref}: "
                                     f"type {body.ref} to confirm replacing it")
        secrets.set_secret(body.ref, body.value)
        audit(x_tt_remote, "secret_write", "", None, {"ref": body.ref, "overwritten": exists})
        return {"ok": True}

    @app.get("/secrets/{ref}", dependencies=A)
    async def has_secret(ref: str):
        if audit_events.secret_ref_problem(ref, engine.settings):
            raise HTTPException(403, "secret ref is not allowed here")
        return {"exists": secrets.has_secret(ref)}

    @app.get("/audit/events", dependencies=A)
    async def audit_list(limit: int = 100, x_tt_remote: str = Header(default="")):
        if x_tt_remote == "1":
            raise HTTPException(403, "the audit trail can only be read on the PC")
        return {"events": audit_events.list_events(engine.store, limit),
                "verify": audit_events.verify(engine.store)}

    # ----- alerts ------------------------------------------------------------------------------
    @app.get("/alerts", dependencies=A)
    async def list_alerts():
        return engine.alerts.list()

    @app.post("/alerts", dependencies=A)
    async def save_alert(rule: AlertRule):
        engine.rt(rule.account_id)  # 404 on an unknown account
        try:
            return engine.alerts.save(rule).model_dump()
        except cnd.ConditionError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/alerts/{alert_id}/active", dependencies=A)
    async def alert_active(alert_id: str, active: bool = Body(..., embed=True)):
        engine.alerts.set_active(alert_id, active)
        return {"ok": True}

    @app.delete("/alerts/{alert_id}", dependencies=A)
    async def delete_alert(alert_id: str):
        engine.alerts.delete(alert_id)
        return {"ok": True}

    @app.get("/alerts/log", dependencies=A)
    async def alert_log(limit: int = 100):
        return engine.alerts.log(min(limit, 500))

    # ----- account notifications and trade management ----------------------------------------------------
    def _known(account_id: str) -> None:
        if account_id not in engine.accounts:
            raise HTTPException(404, f"no account {account_id}")

    @app.get("/settings/notify", dependencies=A)
    async def get_notify():
        return engine.notifier.settings().model_dump()

    @app.put("/settings/notify", dependencies=A)
    async def put_notify(body: NotifySettings, x_tt_remote: str = Header(default="")):
        out = engine.notifier.save_settings(body).model_dump()
        audit(x_tt_remote, "settings_notify", "", None, {"changed": sorted(body.model_dump())})
        return out

    @app.get("/manage", dependencies=A)
    async def manage_all():
        return {"positions": engine.manager.list_active(), "oco": engine.manager.list_oco()}

    @app.get("/positions/{account_id}/{ticket}/manage", dependencies=A)
    async def manage_get(account_id: str, ticket: int):
        _known(account_id)
        return engine.manager.get(account_id, ticket) or {"account_id": account_id, "ticket": ticket, "active": False,
                                                          "rules": None}

    @app.put("/positions/{account_id}/{ticket}/manage", dependencies=A)
    async def manage_put(account_id: str, ticket: int, rules: ManageRules):
        _known(account_id)
        try:
            return await engine.manager.set_rules(account_id, ticket, rules)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.delete("/positions/{account_id}/{ticket}/manage", dependencies=A)
    async def manage_delete(account_id: str, ticket: int):
        _known(account_id)
        return {"ok": await engine.manager.remove(account_id, ticket)}

    @app.get("/manage/defaults/{account_id}", dependencies=A)
    async def manage_defaults_get(account_id: str):
        _known(account_id)
        return engine.manager.get_defaults(account_id)

    @app.put("/manage/defaults/{account_id}", dependencies=A)
    async def manage_defaults_put(account_id: str, rules: ManageRules):
        _known(account_id)
        return engine.manager.set_defaults(account_id, rules)

    @app.delete("/manage/defaults/{account_id}", dependencies=A)
    async def manage_defaults_delete(account_id: str):
        _known(account_id)
        engine.manager.set_defaults(account_id, None)
        return {"ok": True}

    @app.post("/orders/oco", dependencies=A)
    async def oco_add(body: OcoBody):
        _known(body.account)
        try:
            return await engine.manager.add_oco(body.account, body.ticket_a, body.ticket_b)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.get("/orders/oco", dependencies=A)
    async def oco_list(all: bool = False):
        return engine.manager.list_oco(active_only=not all)

    @app.delete("/orders/oco/{oco_id}", dependencies=A)
    async def oco_delete(oco_id: str):
        return {"ok": engine.manager.remove_oco(oco_id)}

    # ----- research ----------------------------------------------------------------------------
    @app.post("/backtest", dependencies=A)
    async def run_backtest(body: BacktestBody):
        if body.to_ms <= body.from_ms:
            raise HTTPException(400, "to must be after from")
        try:
            return await engine.backtest(body.account_id, body.symbol, body.timeframe, body.strategy, body.from_ms, body.to_ms)
        except cnd.ConditionError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/backtest/optimize", dependencies=A)
    async def run_optimize(body: OptimizeBody):
        if body.to_ms <= body.from_ms:
            raise HTTPException(400, "to must be after from")
        try:
            async with heavy_slot():
                return await engine.optimize(body.account_id, body.symbol, body.timeframe, body.strategy, body.optimize,
                                         body.from_ms, body.to_ms)
        except (cnd.ConditionError, ValueError) as e:
            raise HTTPException(400, str(e)[:400]) from e

    @app.post("/backtest/montecarlo", dependencies=A)
    async def run_montecarlo(body: montecarlo.MonteCarloRequest):
        return await heavy(montecarlo.simulate, body)

    @app.post("/screener", dependencies=A)
    async def screener(body: ScreenBody):
        try:
            return await engine.screen(body.account_id, body.symbols, body.timeframe, body.condition)
        except cnd.ConditionError as e:
            raise HTTPException(400, str(e)) from e

    @app.get("/strength/{account_id}", dependencies=A)
    async def strength(account_id: str, timeframe: str = "1D"):
        return await engine.strength(account_id, timeframe)

    @app.get("/technicals", dependencies=A)
    async def get_technicals(account_id: str, symbol: str, timeframe: str = "60"):
        return await engine.technicals(account_id, symbol, timeframe)

    @app.get("/technicals/mtf", dependencies=A)
    async def get_technicals_mtf(account_id: str, symbol: str):
        return await engine.technicals_mtf(account_id, symbol)

    @app.get("/dashboard/fx_strength", dependencies=A)
    async def get_fx_strength(account_id: str, timeframe: str = "60", length: int = Query(200, ge=5, le=500)):
        return await engine.fx_strength(account_id, timeframe, length)

    @app.get("/dashboard/mtf_trend", dependencies=A)
    async def get_mtf_trend(account_id: str, symbol: str, length: int = Query(200, ge=5, le=500)):
        return await engine.mtf_trend(account_id, symbol, length=length)

    @app.get("/instrument/{account_id}/{symbol}", dependencies=A, response_model=InstrumentInfoResponse)
    async def get_instrument(account_id: str, symbol: str):
        return await engine.instrument_info(account_id, symbol)

    @app.post("/plan", dependencies=A)
    async def post_plan(body: PlanBody):
        try:
            req = planner.PlanRequest.model_validate(body.model_dump(exclude={"account_id", "symbol"}))
            return await engine.plan(body.account_id, body.symbol, req)
        except ValidationError as e:
            raise HTTPException(400, "; ".join(err["msg"].removeprefix("Value error, ") for err in e.errors())) from e
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.post("/level_price", dependencies=A, response_model=LevelPriceResponse)
    async def post_level_price(body: LevelBody):
        try:
            price = await engine.level_price(body.account_id, body.symbol, body.side, body.entry, body.kind,
                                             body.value, body.volume, body.role)
            return {"price": price}
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.get("/calendar", dependencies=A)
    async def calendar(force: bool = False):
        return await engine.market.calendar(force)

    @app.get("/news", dependencies=A)
    async def news(force: bool = False):
        return await engine.market.news(force)

    # ----- order flow (read-only market data) ----------------------------------------------------
    @app.get("/crypto/derivs", dependencies=A)
    async def crypto_derivs(symbols: str = "", period: str = Query("1h", pattern=r"^(5m|15m|30m|1h|2h|4h|6h|12h|1d)$")):
        syms = [s.strip().upper() for s in symbols.split(",") if re.fullmatch(r"[A-Za-z0-9]{3,20}", s.strip())][:20]
        return await engine.crypto.snapshot(syms or crypto.DEFAULT_SYMBOLS, period)

    @app.get("/crypto/onchain", dependencies=A)
    async def crypto_onchain(force: bool = False):
        return await engine.onchain.snapshot(force)

    @app.get("/orderflow/sources", dependencies=A)
    async def of_sources():
        return engine.orderflow.sources()

    @app.post("/orderflow/open", dependencies=A)
    async def of_open(body: OrderFlowBody):
        try:
            return await engine.orderflow.open(body.source, body.symbol, body.bar_ms, body.step, body.backfill_min)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.get("/orderflow/state", dependencies=A)
    async def of_state(key: str):
        try:
            return engine.orderflow.state(key)
        except KeyError as e:
            raise HTTPException(404, "stream not open") from e

    # ----- event stream ------------------------------------------------------------------------
    @app.websocket("/ws")
    async def ws(socket: WebSocket, token_q: str = Query("", alias="token")):
        origin = socket.headers.get("origin", "null")
        if not pysecrets.compare_digest(token_q, token) or origin not in ALLOWED_ORIGINS:
            await socket.close(code=4401)
            return
        await socket.accept()
        q = engine.subscribe_events()
        watched: list[tuple[str, str, bool]] = []
        of_watched: list[str] = []

        async def reader():
            while True:
                msg = json.loads(await socket.receive_text())
                if msg.get("type") == "watch":
                    engine.watch_symbol(msg["account_id"], msg["symbol"], msg.get("on", True),
                                        chart=bool(msg.get("chart", False)))
                    key = (msg["account_id"], msg["symbol"], bool(msg.get("chart", False)))
                    watched.append(key) if msg.get("on", True) else (watched.remove(key) if key in watched else None)
                elif msg.get("type") == "of_watch" and isinstance(msg.get("key"), str):
                    on = bool(msg.get("on", True))
                    if on:
                        of_watched.append(msg["key"])
                    elif msg["key"] in of_watched:
                        of_watched.remove(msg["key"])
                    else:
                        continue
                    engine.orderflow.watch(msg["key"], on)

        rtask = asyncio.create_task(reader())
        try:
            for rt in engine.accounts.values():
                engine._emit_account(rt)
            while True:
                ev = await q.get()
                await socket.send_text(json.dumps(ev, default=str))
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            rtask.cancel()
            engine.unsubscribe_events(q)
            for acc, sym, chart in watched:
                engine.watch_symbol(acc, sym, False, chart=chart)
            for k in of_watched:
                engine.orderflow.watch(k, False)

    from .ai import routes as ai_routes  # knowledge base, skills, memory, evals
    ai_routes.register(app, engine, A, start_engine)
    from .ai import provider_routes  # AI provider presets: add, key, test, remove (PC only)
    provider_routes.register(app, engine, A, settings_file)
    from . import reliability  # backups, restore, start-up reconciliation, no-SL watch
    reliability.register(app, engine, A, settings_file, start_engine)
    from . import order_resolve  # resolve an order whose send result is unknown, by hand
    order_resolve.register(app, engine, A)
    from . import journal_routes  # screenshots, tilt, missed trades, replay, weekly reviews
    journal_routes.register(app, engine, A)
    from .orderflow import routes as of_routes  # recorder, replay, backfill, footprint analytics, multi-venue
    of_routes.register(app, engine, A)
    from . import research2  # local market-data store, repaint checker, paper forward tests
    research2.register(app, engine, A, start_engine)
    from . import trade_side_routes  # exposure, prop presets / tracker / ledger, trade copier
    trade_side_routes.register(app, engine, A, settings_file)
    from . import signals as signals_mod  # Seating Time results from n8n (top-bar strip)
    signals_mod.register(app, engine, A, settings_file)
    from . import trade_signals as trade_signals_mod  # HVN+absorption signals (expiry-gated prefill)
    trade_signals_mod.register(app, engine, A, settings_file)
    from . import sara_bridge as sara_mod  # Sara panel chat via HTTPS relay (propose-only)
    sara_mod.register(app, engine, A, settings_file)
    from . import mcp_server  # terminal's own MCP for Boss's Claude/ChatGPT/Codex (propose-only)
    mcp_server.register(app, engine, A, ui_call)
    return app
