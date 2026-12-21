"""The engine: accounts, workers, risk, orders, journal sync and the event stream.

Every order takes one path: request -> risk.check_order -> account worker -> broker.
There is no other way to reach a broker from the API or from the AI.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import logging
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from . import backtest as bt, journal, market, risk
from .brokers.base import bars_from_ticks, sub_minute
from .crypto import CryptoDerivs
from .orderflow import OrderFlowService
from .orderflow.sources import make_source
from .alerts import AlertService
from .brokers.base import BrokerError, BrokerOrder
from .brokers.sim import SimBroker
from .brokers.worker import InProcessWorker, ProcessWorker
from .config import Settings
from .db import Store, now_ms
from .models import (
    AccountConfig,
    AccountInfo,
    Instrument,
    OrderRequest,
    OrderResult,
    OrderType,
    PendingOrder,
    Position,
    RiskDecision,
    Side,
    Tick,
)

log = logging.getLogger("tt.engine")


def day_key(cfg: AccountConfig, t_ms: int) -> str:
    d = dt.datetime.fromtimestamp(t_ms / 1000, dt.timezone.utc) - dt.timedelta(hours=cfg.day_reset_utc_hour)
    return d.date().isoformat()


@dataclass
class AccountRuntime:
    cfg: AccountConfig
    worker: Any
    state: risk.RiskState = field(default_factory=risk.RiskState)
    info: Optional[AccountInfo] = None
    positions: list[Position] = field(default_factory=list)
    pendings: list[PendingOrder] = field(default_factory=list)
    instruments: dict[str, Instrument] = field(default_factory=dict)
    instrument_at: dict[str, float] = field(default_factory=dict)
    status: str = "starting"  # starting | connected | down
    error: str = ""
    last_deal_sync_ms: int = 0
    latency_ms: list[float] = field(default_factory=list)

    def broker_symbol(self, canonical: str) -> str:
        return self.cfg.symbol_map.get(canonical, canonical)

    def canonical(self, broker_symbol: str) -> str:
        for k, v in self.cfg.symbol_map.items():
            if v == broker_symbol:
                return k
        return broker_symbol


WorkerFactory = Callable[[AccountConfig], Any]


def default_worker_factory(cfg: AccountConfig) -> Any:
    if cfg.platform == "sim":
        return InProcessWorker(SimBroker())
    if cfg.platform == "mt5":
        return ProcessWorker({
            "platform": "mt5",
            "options": {"terminal_path": cfg.terminal_path, "login": cfg.login, "server": cfg.server,
                        "credential_ref": cfg.credential_ref},
        })
    raise BrokerError(f"platform {cfg.platform} has no connector yet")


class Engine:
    def __init__(self, settings: Settings, store: Store, worker_factory: WorkerFactory = default_worker_factory) -> None:
        self.settings = settings
        self.store = store
        self.factory = worker_factory
        self.accounts: dict[str, AccountRuntime] = {}
        self._subscribers: set[asyncio.Queue] = set()
        self._tick_subs: dict[tuple[str, str], int] = {}
        self._tasks: list[asyncio.Task] = []
        self._order_locks: dict[str, asyncio.Lock] = {}
        self.news: list[risk.NewsEvent] = []
        self.alerts = AlertService(store, self._alert_bars, self.emit)
        self.market = market.MarketData()
        self.crypto = CryptoDerivs()
        self.orderflow = OrderFlowService(self.emit, lambda kind, sym: make_source(kind, sym, self.settings))

    # ----- lifecycle -------------------------------------------------------------
    async def start(self, poll: bool = True) -> None:
        for cfg in self.settings.accounts:
            if not cfg.enabled:
                continue
            rt = AccountRuntime(cfg=cfg, worker=self.factory(cfg))
            saved = self.store.one("SELECT state FROM risk_state WHERE account_id=?", (cfg.id,))
            if saved:
                rt.state = risk.RiskState.model_validate_json(saved["state"])
            self.accounts[cfg.id] = rt
            self._order_locks[cfg.id] = asyncio.Lock()
            await self._connect(rt)
        if poll:
            self._tasks.append(asyncio.create_task(self._poll_loop()))
            self._tasks.append(asyncio.create_task(self._tick_loop()))
            self._tasks.append(asyncio.create_task(self._journal_loop()))
            self._tasks.append(asyncio.create_task(self._alert_loop()))
            self._tasks.append(asyncio.create_task(self._calendar_loop()))

    async def stop(self) -> None:
        for t in self._tasks:
            t.cancel()
        await self.orderflow.close_all()
        for rt in self.accounts.values():
            await asyncio.to_thread(rt.worker.stop)

    async def _connect(self, rt: AccountRuntime) -> None:
        try:
            await asyncio.to_thread(rt.worker.start)
            rt.status, rt.error = "connected", ""
            await self.refresh(rt.cfg.id)
        except Exception as e:  # noqa: BLE001
            rt.status, rt.error = "down", str(e)
            log.warning("account %s failed to connect: %s", rt.cfg.id, e)
        self.emit({"type": "account_status", "account_id": rt.cfg.id, "status": rt.status, "error": rt.error})

    # ----- events ------------------------------------------------------------------
    def subscribe_events(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=2000)
        self._subscribers.add(q)
        return q

    def unsubscribe_events(self, q: asyncio.Queue) -> None:
        self._subscribers.discard(q)

    def emit(self, event: dict[str, Any]) -> None:
        for q in list(self._subscribers):
            try:
                q.put_nowait(event)
            except asyncio.QueueFull:
                pass  # a slow window drops ticks, never blocks the engine

    def watch_symbol(self, account_id: str, symbol: str, on: bool = True) -> None:
        key = (account_id, symbol)
        n = self._tick_subs.get(key, 0) + (1 if on else -1)
        if n <= 0:
            self._tick_subs.pop(key, None)
        else:
            self._tick_subs[key] = n

    # ----- reads -----------------------------------------------------------------------
    def rt(self, account_id: str) -> AccountRuntime:
        if account_id not in self.accounts:
            raise KeyError(f"no account {account_id}")
        return self.accounts[account_id]

    async def _call(self, rt: AccountRuntime, method: str, *args: Any, **kw: Any) -> Any:
        try:
            out = await rt.worker.acall(method, *args, **kw)
            if rt.status != "connected":
                rt.status, rt.error = "connected", ""
                self.emit({"type": "account_status", "account_id": rt.cfg.id, "status": "connected", "error": ""})
            return out
        except Exception as e:
            if not rt.worker.alive():
                rt.status, rt.error = "down", str(e)
                self.emit({"type": "account_status", "account_id": rt.cfg.id, "status": "down", "error": str(e)})
            raise

    INSTRUMENT_TTL_S = 30.0  # tick_value of crosses / non-USD accounts moves with price

    async def instrument(self, rt: AccountRuntime, broker_symbol: str) -> Instrument:
        hit = rt.instruments.get(broker_symbol)
        now = time.monotonic()
        if hit is None or now - rt.instrument_at.get(broker_symbol, 0.0) >= self.INSTRUMENT_TTL_S:
            inst: Instrument = await self._call(rt, "instrument", broker_symbol)
            inst = inst.model_copy(update={"canonical": rt.canonical(broker_symbol)})
            rt.instruments[broker_symbol] = inst
            rt.instrument_at[broker_symbol] = now
        return rt.instruments[broker_symbol]

    async def refresh(self, account_id: str) -> AccountRuntime:
        rt = self.rt(account_id)
        info: AccountInfo = await self._call(rt, "account_info")
        rt.positions = await self._call(rt, "positions")
        rt.pendings = await self._call(rt, "pending_orders")
        rt.info = info
        today = day_key(rt.cfg, now_ms())
        realized = 0.0
        if rt.state.day_key != today:
            realized = await self._realized_since_day_start(rt)
        new_state = risk.update_state(rt.state, info, today, realized)
        new_state, actions = risk.breach_actions(rt.cfg, info, new_state)
        if new_state != rt.state:
            rt.state = new_state
            self.store.execute(
                "INSERT INTO risk_state(account_id,state,updated_ms) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE "
                "SET state=excluded.state, updated_ms=excluded.updated_ms",
                (account_id, new_state.model_dump_json(), now_ms()),
            )
        await self._reconcile_unknown(rt)
        for a in actions:
            self._risk_event(account_id, rt.state.lock_reason, a)
            if a == "close_all":
                await self.close_all(account_id, reason="daily limit")
        return rt

    async def _realized_since_day_start(self, rt: AccountRuntime) -> float:
        now = now_ms()
        d = dt.datetime.fromtimestamp(now / 1000, dt.timezone.utc) - dt.timedelta(hours=rt.cfg.day_reset_utc_hour)
        start = dt.datetime(d.year, d.month, d.day, tzinfo=dt.timezone.utc) + dt.timedelta(hours=rt.cfg.day_reset_utc_hour)
        try:
            deals = await self._call(rt, "deals", int(start.timestamp() * 1000), now + 60_000)
        except Exception:  # noqa: BLE001 - fall back to "nothing realized yet"
            return 0.0
        return round(sum(x.profit + x.commission + x.swap for x in deals), 2)

    async def _reconcile_unknown(self, rt: AccountRuntime) -> None:
        """Resolve orders whose send result was lost, by the client id we put in the broker comment."""
        rows = self.store.query("SELECT client_order_id, type, created_ms FROM orders WHERE account_id=? AND status='unknown'",
                                (rt.cfg.id,))
        for r in rows:
            cid = r["client_order_id"]
            tag = cid[:31]
            pos = next((p for p in rt.positions if p.comment == tag), None)
            pend = next((o for o in rt.pendings if o.comment == tag), None)
            status, ticket = None, None
            if pos:
                status, ticket = "filled", pos.ticket
            elif pend:
                status, ticket = "placed", pend.ticket
            elif now_ms() - r["created_ms"] > 120_000:
                deals = await self._call(rt, "deals", r["created_ms"] - 60_000, now_ms() + 60_000)
                hit = next((x for x in deals if x.comment == tag and x.entry == "in"), None)
                status, ticket = ("filled", hit.position_id) if hit else ("not_executed", None)
            if status:
                self.store.execute("UPDATE orders SET status=?, position_ticket=COALESCE(?, position_ticket) "
                                   "WHERE client_order_id=?", (status, ticket, cid))
                self.emit({"type": "order", "account_id": rt.cfg.id, "client_order_id": cid, "status": status})

    def account_view(self, rt: AccountRuntime) -> dict[str, Any]:
        info = rt.info
        st = rt.state
        rp = rt.cfg.risk
        out: dict[str, Any] = {
            "id": rt.cfg.id, "name": rt.cfg.name, "color": rt.cfg.color, "kind": rt.cfg.kind,
            "platform": rt.cfg.platform, "broker": rt.cfg.broker, "status": rt.status, "error": rt.error,
            "locked": st.locked, "lock_reason": st.lock_reason, "kill_switch": st.kill_switch,
            "risk": rp.model_dump(), "prop": rt.cfg.prop.model_dump() if rt.cfg.prop else None,
            "latency_ms_p50": _pct(rt.latency_ms, 0.5), "latency_ms_p95": _pct(rt.latency_ms, 0.95),
        }
        if info:
            day_ref = max(st.day_start_balance, st.day_start_equity) or info.equity
            loss_today = max(0.0, day_ref - info.equity)
            peak = max(st.peak_equity, info.equity)
            out.update({
                "currency": info.currency, "balance": info.balance, "equity": info.equity,
                "margin_free": info.margin_free, "pnl_today": round(info.equity - day_ref, 2),
                "daily_loss_used_pct": round(loss_today / day_ref * 100, 3) if day_ref else 0,
                "daily_loss_limit_pct": rp.daily_loss_pct,
                "drawdown_pct": round((peak - info.equity) / peak * 100, 3) if peak else 0,
                "max_dd_pct": rp.max_dd_pct, "positions": len(rt.positions), "pendings": len(rt.pendings),
            })
        return out

    # ----- risk context --------------------------------------------------------------------
    async def _context(self, rt: AccountRuntime, broker_symbol: str) -> risk.MarketContext:
        inst = await self.instrument(rt, broker_symbol)
        tick: Tick = await self._call(rt, "tick", broker_symbol)
        others: dict[str, tuple[Instrument, float, float]] = {}
        for sym in {p.symbol for p in rt.positions} | {o.symbol for o in rt.pendings}:
            if sym == broker_symbol:
                continue
            oi = await self.instrument(rt, sym)
            ot: Tick = await self._call(rt, "tick", sym)
            others[sym] = (oi, ot.bid, ot.ask)
        return risk.MarketContext(tick=tick, instrument=inst, others=others)

    async def preview(self, req: OrderRequest) -> RiskDecision:
        rt = self.rt(req.account_id)
        if rt.status != "connected":
            return RiskDecision(allowed=False, reasons=[f"account is not connected: {rt.error or rt.status}"])
        await self.refresh(rt.cfg.id)
        assert rt.info is not None
        ctx = await self._context(rt, rt.broker_symbol(req.symbol))
        d = risk.check_order(req, rt.cfg, rt.info, rt.state, ctx, rt.positions, rt.pendings, now_ms(), self.news)
        unknown = self.store.one("SELECT client_order_id FROM orders WHERE account_id=? AND status='unknown' LIMIT 1",
                                 (rt.cfg.id,))
        if unknown:
            d.reasons.append("an earlier order's outcome is still unknown; check positions before sending another")
            d.allowed = False
        return d

    # ----- orders ---------------------------------------------------------------------------
    async def place(self, req: OrderRequest, group_id: Optional[str] = None) -> dict[str, Any]:
        """Idempotent on client_order_id: a repeated id returns the first result, never a second order."""
        prior = self.store.one("SELECT * FROM orders WHERE client_order_id=?", (req.client_order_id,))
        if prior:
            return {"duplicate": True, "order": prior}
        rt = self.rt(req.account_id)
        async with self._order_locks[rt.cfg.id]:
            prior = self.store.one("SELECT * FROM orders WHERE client_order_id=?", (req.client_order_id,))
            if prior:
                return {"duplicate": True, "order": prior}
            t_engine = now_ms()
            decision = await self.preview(req)
            if not decision.allowed:
                self._risk_event(rt.cfg.id, "; ".join(decision.reasons), "blocked")
                return {"ok": False, "decision": decision.model_dump()}
            bsym = rt.broker_symbol(req.symbol)
            border = BrokerOrder(
                client_order_id=req.client_order_id, symbol=bsym, side=req.side, type=req.type,
                volume=decision.volume, price=req.price, stop_limit_price=req.stop_limit_price, sl=req.sl, tp=req.tp,
                deviation_points=req.deviation_points, comment=req.client_order_id[:31],
            )
            self.store.execute(
                "INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,price,sl,tp,status,"
                "source,proposal_id,group_id,risk_money,risk_pct,t_ui,t_engine,created_ms) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (req.client_order_id, rt.cfg.id, req.symbol, bsym, req.side.value, req.type.value, decision.volume,
                 decision.entry_price, req.sl, req.tp, "sending", req.source.value, req.proposal_id, group_id,
                 decision.risk_money, decision.risk_pct, req.t_ui_ms, t_engine, now_ms()),
            )
            t0 = time.perf_counter()
            try:
                res: OrderResult = await self._call(rt, "send", border)
            except Exception as e:  # noqa: BLE001
                # Unknown outcome: never resend. Mark it and let the next refresh/deal sync tell the truth.
                self.store.execute("UPDATE orders SET status='unknown', message=? WHERE client_order_id=?",
                                   (str(e)[:500], req.client_order_id))
                self.emit({"type": "order", "account_id": rt.cfg.id, "client_order_id": req.client_order_id,
                           "status": "unknown", "message": str(e)})
                return {"ok": False, "status": "unknown", "message": str(e), "decision": decision.model_dump()}
            rt.latency_ms = (rt.latency_ms + [(time.perf_counter() - t0) * 1000])[-500:]
            status = ("filled" if req.type is OrderType.MARKET else "placed") if res.ok else "rejected"
            self.store.execute(
                "UPDATE orders SET status=?, broker_ticket=?, position_ticket=?, retcode=?, message=?, fill_price=?, "
                "t_broker_ack=? WHERE client_order_id=?",
                (status, res.order_ticket, res.position_ticket, res.retcode, res.message, res.fill_price,
                 res.t_broker_ack_ms, req.client_order_id),
            )
            await self.refresh(rt.cfg.id)
            ev = {"type": "order", "account_id": rt.cfg.id, "client_order_id": req.client_order_id, "status": status,
                  "result": res.model_dump(), "decision": decision.model_dump()}
            self.emit(ev)
            self._emit_account(rt)
            return {"ok": res.ok, "status": status, "result": res.model_dump(), "decision": decision.model_dump()}

    async def place_group(self, group: str, template: OrderRequest) -> list[dict[str, Any]]:
        members = self.settings.groups.get(group)
        if not members:
            raise KeyError(f"no account group {group}")
        if template.volume is not None:
            raise ValueError("group orders are sized per account by risk_pct, not a fixed volume")
        gid = f"grp-{uuid.uuid4().hex[:10]}"
        out = []
        for i, m in enumerate(members):
            try:
                rt = self.rt(m.account_id)
                if rt.cfg.kind == "prop" and not (rt.cfg.prop and rt.cfg.prop.allow_group_orders):
                    out.append({"account_id": m.account_id, "ok": False, "message": "this prop account does not allow group orders"})
                    continue
                pct = min((template.risk_pct or rt.cfg.risk.risk_per_trade_pct) * m.weight, rt.cfg.risk.risk_per_trade_pct)
                req = template.model_copy(update={"account_id": m.account_id, "risk_pct": pct, "max_volume": None,
                                                  "client_order_id": f"{template.client_order_id[:24]}-{i}"})
                r = await self.place(req, group_id=gid)
            except Exception as e:  # noqa: BLE001 - one account failing must not stop the others
                r = {"ok": False, "message": str(e)}
            out.append({"account_id": m.account_id, **r})
        return out

    async def modify(self, account_id: str, ticket: int, sl: Any = "keep", tp: Any = "keep") -> dict[str, Any]:
        """Change SL/TP of a position or pending order. "keep" leaves a value as it is.
        Any change that adds risk goes through the same risk.check_order as a new order."""
        rt = await self.refresh(account_id)
        pos = next((p for p in rt.positions if p.ticket == ticket), None)
        pend = next((o for o in rt.pendings if o.ticket == ticket), None)
        target = pos or pend
        if target is None:
            return {"ok": False, "message": "no such position or order"}
        new_sl = target.sl if sl == "keep" else sl
        new_tp = target.tp if tp == "keep" else tp
        if new_sl is None:
            return {"ok": False, "message": "removing the stop loss is not allowed"}
        assert rt.info is not None
        ctx = await self._context(rt, target.symbol)
        if pos is not None:
            exit_now = ctx.tick.bid if pos.side is Side.BUY else ctx.tick.ask
            if (exit_now - new_sl) * pos.side.sign <= 0:
                return {"ok": False, "message": "the new stop loss is already through the market"}
            if new_tp is not None and (new_tp - exit_now) * pos.side.sign <= 0:
                return {"ok": False, "message": "the new take profit is already through the market"}
            moved = pos.model_copy(update={"sl": new_sl})
            old_risk = risk.sizing.position_risk_from_now(ctx.instrument, pos, ctx.tick.bid, ctx.tick.ask)
            new_risk = risk.sizing.position_risk_from_now(ctx.instrument, moved, ctx.tick.bid, ctx.tick.ask) or 0.0
            if old_risk is None or new_risk > old_risk + 1e-9:
                # risk grows: check it like a new market order of the same size, without this position
                probe = OrderRequest(client_order_id=f"modify-{ticket}-x", account_id=account_id,
                                     symbol=rt.canonical(pos.symbol), side=pos.side, volume=pos.volume, sl=new_sl, tp=new_tp)
                others = [p for p in rt.positions if p.ticket != ticket]
                d = risk.check_order(probe, rt.cfg, rt.info, rt.state, ctx, others, rt.pendings, now_ms(), self.news)
                if not d.allowed:
                    return {"ok": False, "message": "; ".join(d.reasons)}
        else:
            assert pend is not None
            probe = OrderRequest(client_order_id=f"modify-{ticket}-x", account_id=account_id,
                                 symbol=rt.canonical(pend.symbol), side=pend.side, type=pend.type, volume=pend.volume,
                                 price=pend.price, stop_limit_price=pend.stop_limit_price, sl=new_sl, tp=new_tp)
            others = [o for o in rt.pendings if o.ticket != ticket]
            d = risk.check_order(probe, rt.cfg, rt.info, rt.state, ctx, rt.positions, others, now_ms(), self.news)
            if not d.allowed:
                return {"ok": False, "message": "; ".join(d.reasons)}
        res: OrderResult = await self._call(rt, "modify_position", ticket, new_sl, new_tp)
        await self.refresh(account_id)
        self._emit_account(rt)
        return res.model_dump()

    async def close(self, account_id: str, ticket: int, volume: Optional[float] = None) -> dict[str, Any]:
        rt = self.rt(account_id)
        res: OrderResult = await self._call(rt, "close_position", ticket, volume)
        await self.refresh(account_id)
        self._emit_account(rt)
        return res.model_dump()

    async def cancel(self, account_id: str, ticket: int) -> dict[str, Any]:
        rt = self.rt(account_id)
        res: OrderResult = await self._call(rt, "cancel_order", ticket)
        await self.refresh(account_id)
        self._emit_account(rt)
        return res.model_dump()

    async def close_all(self, account_id: str, reason: str = "manual") -> list[dict[str, Any]]:
        rt = await self.refresh(account_id)
        out = []
        for o in list(rt.pendings):
            out.append((await self._call(rt, "cancel_order", o.ticket)).model_dump())
        for p in list(rt.positions):
            out.append((await self._call(rt, "close_position", p.ticket, None)).model_dump())
        self._risk_event(account_id, reason, "close_all")
        await self.refresh(account_id)
        self._emit_account(rt)
        return out

    async def set_kill_switch(self, account_id: str, on: bool, close_positions: bool = False) -> dict[str, Any]:
        rt = self.rt(account_id)
        rt.state = rt.state.model_copy(update={"kill_switch": on})
        self.store.execute(
            "INSERT INTO risk_state(account_id,state,updated_ms) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE "
            "SET state=excluded.state, updated_ms=excluded.updated_ms", (account_id, rt.state.model_dump_json(), now_ms()))
        self._risk_event(account_id, "kill switch", "on" if on else "off")
        if on and close_positions:
            await self.close_all(account_id, reason="kill switch")
        self._emit_account(rt)
        return {"ok": True, "kill_switch": on}

    def _risk_event(self, account_id: str, rule: str, action: str, detail: str = "") -> None:
        self.store.execute("INSERT INTO risk_events(account_id,time_ms,rule,action,detail) VALUES(?,?,?,?,?)",
                           (account_id, now_ms(), rule, action, detail))
        self.emit({"type": "risk_event", "account_id": account_id, "rule": rule, "action": action})

    def _emit_account(self, rt: AccountRuntime) -> None:
        self.emit({"type": "account", "account": self.account_view(rt),
                   "positions": [p.model_dump() for p in rt.positions],
                   "pendings": [o.model_dump() for o in rt.pendings]})

    # ----- market data ------------------------------------------------------------------------
    async def bars(self, account_id: str, symbol: str, timeframe: str, from_ms: Optional[int], to_ms: Optional[int],
                   limit: int) -> list[dict[str, Any]]:
        rt = self.rt(account_id)
        sub = sub_minute(timeframe)
        if sub:
            return await self._tick_bars(rt, rt.broker_symbol(symbol), sub, from_ms, to_ms, limit)
        bars = await self._call(rt, "bars", rt.broker_symbol(symbol), timeframe, from_ms, to_ms, limit)
        return [b.model_dump() for b in bars]

    MAX_TICKS = 500_000

    async def _tick_bars(self, rt: AccountRuntime, bsym: str, sub: tuple[str, int], from_ms: Optional[int],
                         to_ms: Optional[int], limit: int) -> list[dict[str, Any]]:
        """Seconds and tick charts, aggregated here from the broker's tick history."""
        kind, n = sub
        limit = max(1, min(limit or 1500, 5000))
        end = to_ms if to_ms is not None else now_ms() + 1000
        if from_ms is not None:
            ticks = await self._call(rt, "ticks", bsym, from_ms, end, self.MAX_TICKS)
        elif kind == "S":
            ticks = await self._call(rt, "ticks", bsym, end - min(n * limit * 1000, 12 * 3_600_000), end, self.MAX_TICKS)
        else:  # tick bars: widen the window until there are enough ticks
            need = min(n * limit, self.MAX_TICKS)
            ticks = []
            for hours in (1, 6, 24, 72):
                ticks = await self._call(rt, "ticks", bsym, end - hours * 3_600_000, end, self.MAX_TICKS)
                if len(ticks) >= need:
                    break
            ticks = ticks[-need:]
        bars = bars_from_ticks(list(ticks), kind, n)
        return [b.model_dump() for b in bars[-limit:]]

    async def symbols(self, account_id: str) -> list[str]:
        rt = self.rt(account_id)
        return [rt.canonical(s) for s in await self._call(rt, "symbols")]

    # ----- journal ---------------------------------------------------------------------------
    async def sync_deals(self, account_id: str) -> int:
        rt = self.rt(account_id)
        now = now_ms()
        since = rt.last_deal_sync_ms - 86_400_000 if rt.last_deal_sync_ms else now - 90 * 86_400_000
        deals = await self._call(rt, "deals", since, now + 60_000)
        changed = journal.store_deals(self.store, account_id, deals)
        rt.last_deal_sync_ms = now
        for pid in changed:
            t = journal.rebuild_trade(self.store, account_id, pid)
            if t and t["status"] == "closed" and t["close_ms"] and t["open_ms"]:
                try:
                    inst = await self.instrument(rt, t["symbol"])
                    bars = await self._call(rt, "bars", t["symbol"], "1", t["open_ms"] - 60_000, t["close_ms"], 0)
                    inside = [b.model_dump() for b in bars if t["open_ms"] - 60_000 <= b.time <= t["close_ms"]]
                    mae, mfe = journal.excursions(inside, t["side"], t["avg_entry"], inst, t["volume"])
                    journal.set_excursions(self.store, account_id, pid, mae, mfe)
                except Exception as e:  # noqa: BLE001
                    log.info("MAE/MFE skipped for %s/%s: %s", account_id, pid, e)
                self.emit({"type": "trade_closed", "account_id": account_id, "position_id": pid, "trade": t})
        return len(changed)

    # ----- loops ----------------------------------------------------------------------------------
    async def _poll_loop(self) -> None:
        while True:
            for rt in list(self.accounts.values()):
                if rt.status == "down" and not rt.worker.alive():
                    await self._connect(rt)  # watchdog: restart the terminal worker
                    continue
                try:
                    await self.refresh(rt.cfg.id)
                    self._emit_account(rt)
                except Exception as e:  # noqa: BLE001
                    log.debug("refresh %s failed: %s", rt.cfg.id, e)
            await asyncio.sleep(0.5)

    async def _tick_loop(self) -> None:
        while True:
            for (acc, sym) in list(self._tick_subs):
                rt = self.accounts.get(acc)
                if not rt or rt.status != "connected":
                    continue
                try:
                    t: Tick = await self._call(rt, "tick", rt.broker_symbol(sym))
                    self.emit({"type": "tick", "account_id": acc, "symbol": sym, "bid": t.bid, "ask": t.ask,
                               "time_ms": t.time_ms})
                except Exception:  # noqa: BLE001
                    pass
            await asyncio.sleep(0.1)

    async def _alert_bars(self, account_id: str, symbol: str, timeframe: str, limit: int) -> list[dict[str, Any]]:
        return await self.bars(account_id, symbol, timeframe, None, None, limit)

    async def _alert_loop(self) -> None:
        while True:
            try:
                await self.alerts.check_all()
            except Exception as e:  # noqa: BLE001
                log.warning("alert pass failed: %s", e)
            await asyncio.sleep(2.0)

    async def _calendar_loop(self) -> None:
        """Keep the calendar fresh and the risk engine's news lock fed with high-impact events."""
        while True:
            try:
                cal = await self.market.calendar()
                syms = sorted({rt.canonical(s) for rt in self.accounts.values() for s in rt.instruments} | {s for (_, s) in self._tick_subs})
                self.news = market.news_events(cal, syms or ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY"])
            except Exception as e:  # noqa: BLE001
                log.warning("calendar loop: %s", e)
            await asyncio.sleep(600)

    # ----- research: backtests and screener ----------------------------------------------------
    async def history(self, account_id: str, symbol: str, timeframe: str, from_ms: int, to_ms: int, max_bars: int = 200_000) -> list[dict[str, Any]]:
        """Bars between two times, fetched backwards in pages of 5000."""
        out: list[dict[str, Any]] = []
        end = to_ms
        while len(out) < max_bars:
            raw = await self.bars(account_id, symbol, timeframe, from_ms, end, 5000)
            page = [b for b in raw if b["time"] < end] if out else raw
            if not page:
                break
            out = page + out
            if page[0]["time"] <= from_ms or len(raw) < 5000:
                break
            end = page[0]["time"]
        return [b for b in out if from_ms <= b["time"] <= to_ms]

    async def backtest(self, account_id: str, symbol: str, timeframe: str, spec: bt.StrategySpec, from_ms: int, to_ms: int) -> dict[str, Any]:
        rt = self.rt(account_id)
        inst = await self.instrument(rt, rt.broker_symbol(symbol))
        t0 = time.perf_counter()
        bars = await self.history(account_id, symbol, timeframe, from_ms, to_ms)
        minute = None
        if spec.magnifier and bt_minutes(timeframe) > 1:
            minute = await self.history(account_id, symbol, "1", from_ms, to_ms + bt_minutes(timeframe) * 60_000, max_bars=600_000)
        res = await asyncio.to_thread(bt.run, spec, bars, inst, minute, bt_minutes(timeframe) * 60_000)
        eq = res.equity
        step = max(1, len(eq) // 1500)  # keep the curve light for the UI
        return {
            "symbol": symbol, "timeframe": timeframe, "bars": len(bars), "minute_bars": len(minute or []),
            "metrics": res.metrics(), "trades": [t.as_dict() for t in res.trades][-2000:],
            "equity": [{"time": t, "equity": round(v, 2)} for t, v in eq[::step]] + ([{"time": eq[-1][0], "equity": round(eq[-1][1], 2)}] if eq else []),
            "elapsed_ms": round((time.perf_counter() - t0) * 1000),
        }

    async def screen(self, account_id: str, symbols: list[str], timeframe: str, condition: Optional[dict[str, Any]] = None) -> list[dict[str, Any]]:
        async def one(sym: str) -> dict[str, Any]:
            try:
                return market.screen_row(sym, await self.bars(account_id, sym, timeframe, None, None, 300), condition)
            except Exception as e:  # noqa: BLE001
                return {"symbol": sym, "error": str(e)}
        return list(await asyncio.gather(*(one(s) for s in symbols[:200])))

    async def strength(self, account_id: str, timeframe: str = "1D") -> dict[str, Any]:
        pairs = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "NZDUSD", "USDCAD", "USDCHF", "EURGBP", "EURJPY", "GBPJPY",
                 "AUDJPY", "EURAUD", "EURCHF", "GBPCHF", "CADJPY", "AUDNZD", "EURCAD", "GBPAUD", "NZDJPY", "CHFJPY"]
        rows = await self.screen(account_id, pairs, timeframe)
        changes = {r["symbol"]: r["change_pct"] for r in rows if "change_pct" in r}
        return {"pairs": changes, "currencies": market.currency_strength(changes)}

    async def _journal_loop(self) -> None:
        while True:
            for rt in list(self.accounts.values()):
                if rt.status == "connected":
                    try:
                        await self.sync_deals(rt.cfg.id)
                    except Exception as e:  # noqa: BLE001
                        log.debug("deal sync %s failed: %s", rt.cfg.id, e)
            await asyncio.sleep(10)


def _pct(xs: list[float], q: float) -> Optional[float]:
    if not xs:
        return None
    s = sorted(xs)
    return round(s[min(len(s) - 1, int(q * len(s)))], 2)


def new_client_order_id() -> str:
    return f"tt-{uuid.uuid4().hex[:20]}"


def dumps(obj: Any) -> str:
    return json.dumps(obj, default=str)


def bt_minutes(timeframe: str) -> int:
    from .brokers.base import TIMEFRAME_MINUTES, normalize_timeframe

    return TIMEFRAME_MINUTES.get(normalize_timeframe(timeframe), 1)
