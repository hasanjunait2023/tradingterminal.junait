"""The engine: accounts, workers, risk, orders, journal sync and the event stream.

Every order takes one path: request -> risk.check_order -> account worker -> broker.
There is no other way to reach a broker from the API or from the AI.
"""
from __future__ import annotations

import asyncio
import collections
import concurrent.futures
import contextlib
import functools
import math
import datetime as dt
import json
import logging
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Callable, Optional

from . import backtest as bt, journal, latency, market, optimize, planner, risk, technicals
from .brokers.base import bars_from_ticks, sub_minute
from .crypto import CryptoDerivs
from . import keepawake, mcp_guard
from . import news_lock
from .orderflow import OrderFlowService
from .orderflow.sources import make_source
from .alerts import AccountNotifier, AlertService
from .brokers.base import BrokerError, BrokerOrder
from .brokers.sim import SimBroker
from .brokers.worker import InProcessWorker, ProcessWorker, WorkerQueueFull, WorkerQueueTimeout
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


def day_start_ms(cfg: AccountConfig, t_ms: int) -> int:
    d = dt.datetime.fromtimestamp(t_ms / 1000, dt.timezone.utc) - dt.timedelta(hours=cfg.day_reset_utc_hour)
    start = dt.datetime(d.year, d.month, d.day, tzinfo=dt.timezone.utc) + dt.timedelta(hours=cfg.day_reset_utc_hour)
    return int(start.timestamp() * 1000)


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
    latency_ms: list[float] = field(default_factory=list)  # legacy broker-send segment only
    latency_tracker: latency.LatencyTracker = field(default_factory=latency.LatencyTracker)
    down_since_ms: int = 0  # when the broker connection was last seen going down (0 = up)
    fail_since_ms: int = 0  # first of a run of failed refreshes (terminal up but its broker link down)
    # day-start figures computed while the broker clock could not be confirmed (weekend start, no fresh
    # tick): {"own"|"prop": (day start ms, realized used, when)}; corrected once a fresh tick confirms the clock
    provisional: dict[str, tuple[int, float, int]] = field(default_factory=dict)
    clock_checked_ms: int = 0
    clock_ok: Optional[bool] = None
    instruments_refreshed_at: float = 0.0
    guard: list[dict[str, Any]] = field(default_factory=list)  # live guard levels, for the UI

    def broker_symbol(self, canonical: str) -> str:
        return self.cfg.symbol_map.get(canonical, canonical)

    def canonical(self, broker_symbol: str) -> str:
        for k, v in self.cfg.symbol_map.items():
            if v == broker_symbol:
                return k
        return broker_symbol


WorkerFactory = Callable[[AccountConfig], Any]

# brokers/exness_api.RUN_DEADLINE_S (35 s) + margin for the pipe and the snapshot read after it; kept in step
# by tests/test_security_review.py::test_h2_worker_call_timeout_is_above_the_adapter_deadline
EXNESS_WORKER_CALL_TIMEOUT_S = 50.0


def default_worker_factory(cfg: AccountConfig) -> Any:
    if cfg.platform == "sim":
        return InProcessWorker(SimBroker())
    if cfg.platform == "mt5":
        return ProcessWorker({
            "platform": "mt5",
            "options": {"terminal_path": cfg.terminal_path, "login": cfg.login, "server": cfg.server,
                        "credential_ref": cfg.credential_ref, "account_kind": cfg.kind},
        })
    if cfg.platform == "exness_api":
        # child process like MT5: its own HTTP client and WebSocket threads, a stuck call never blocks the
        # engine; calls may wait for Exness's async order result, so the pipe timeout is longer. The adapter
        # ends every trading call by EXNESS_RUN_DEADLINE_S ("outcome unknown"), so this pipe timeout, which
        # kills the worker, can never cut an order off mid-flight.
        return ProcessWorker({
            "platform": "exness_api",
            "options": {"account_id": str(cfg.login), "gateway_url": cfg.api_host, "environment": cfg.api_environment,
                        "account_kind": cfg.kind, "allow_live_trading": cfg.allow_live_trading,
                        "allowed_symbols": list(cfg.allowed_symbols), "credential_ref": cfg.credential_ref,
                        "terminal_account_id": cfg.id},
        }, call_timeout_s=EXNESS_WORKER_CALL_TIMEOUT_S)
    raise BrokerError(f"platform {cfg.platform} has no connector yet")



class UnknownAccount(KeyError):
    """No account with that id (a KeyError, so existing `except KeyError` callers still work). The API
    answers it with 404 and the message instead of a bare 500."""

    def __str__(self) -> str:  # KeyError would quote the message
        return str(self.args[0]) if self.args else "no such account"

class Engine:
    def __init__(self, settings: Settings, store: Store, worker_factory: WorkerFactory = default_worker_factory) -> None:
        self.settings = settings
        self.store = store
        self.factory = worker_factory
        self.accounts: dict[str, AccountRuntime] = {}
        self._subscribers: set[asyncio.Queue] = set()
        self._tick_subs: dict[tuple[str, str], int] = {}
        self._chart_subs: dict[tuple[str, str], int] = {}  # visible-chart symbols: tick priority
        self._tick_rr = 0  # watchlist round-robin cursor
        self._screen_cache: dict[tuple, tuple[float, list]] = {}
        self._tasks: list[asyncio.Task] = []
        self._order_locks: dict[str, asyncio.Lock] = {}
        self._order_lock_owner: dict[str, Optional[asyncio.Task]] = {}  # the task sending an order right now
        # read-compute-assign of rt.state (refresh, closed-trade feed, kill switch): one at a time per account,
        # so a concurrent writer can never lose a guard firing, a pause or the kill switch. Never held while
        # waiting for an order lock or a flatten (no lock-order cycle).
        self._state_locks: collections.defaultdict[str, asyncio.Lock] = collections.defaultdict(asyncio.Lock)
        self._poll_tasks: dict[str, asyncio.Task] = {}
        # backtests and optimizations run here, never in the default pool that broker calls share
        self._heavy_pool = concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="tt-research")
        self._deal_locks: collections.defaultdict[str, asyncio.Lock] = collections.defaultdict(asyncio.Lock)
        # calendar events for the news locks; None = calendar not available (yet): the own news lock fails open
        # with a warning (tt_engine/news_lock.py), the prop lock has nothing to lock on
        self.news: Optional[list[risk.NewsEvent]] = None
        self.alerts = AlertService(store, self._alert_bars, self.emit)
        self.notifier = AccountNotifier(store, self.emit, self.alerts._post)
        from .trade_manager import TradeManager
        self.manager = TradeManager(self)
        self._manage_task: Optional[asyncio.Task] = None
        self.market = market.MarketData()
        self.crypto = CryptoDerivs()
        self.orderflow = OrderFlowService(self.emit, lambda kind, sym: make_source(kind, sym, self.settings))
        # SEC-01: MT5's internal MCP/AI server can trade around the risk engine; probe at start-up
        # and periodically, lock new MT5 orders while it looks ON (tt_engine/mcp_guard.py).
        self.mcp_guard = mcp_guard.McpGuard(
            terminal_paths=lambda: [c.terminal_path for c in self.settings.accounts if c.platform == "mt5"])
        from .signals import SignalService  # Seating Time results from n8n (display + trigger only)
        self.signals = SignalService(store, settings, self.emit)

    # ----- lifecycle -------------------------------------------------------------
    async def start(self, poll: bool = True) -> None:
        await asyncio.to_thread(self.mcp_guard.check)
        for cfg in self.settings.accounts:
            if not cfg.enabled:
                continue
            rt = AccountRuntime(cfg=cfg, worker=self.factory(cfg))
            saved = self.store.one("SELECT state FROM risk_state WHERE account_id=?", (cfg.id,))
            if saved:
                rt.state = risk.RiskState.model_validate_json(saved["state"])
            self.accounts[cfg.id] = rt
            self._order_locks[cfg.id] = asyncio.Lock()
            self._seed_latency(rt)
            await self._connect(rt)
        if poll:
            self._tasks.append(asyncio.create_task(self._poll_loop()))
            self._tasks.append(asyncio.create_task(self._tick_loop()))
            self._tasks.append(asyncio.create_task(self._journal_loop()))
            self._tasks.append(asyncio.create_task(self._alert_loop()))
            self._tasks.append(asyncio.create_task(self._calendar_loop()))
            self._tasks.append(asyncio.create_task(self.mcp_guard.run(self.emit)))
            self.signals.start()  # relay poller; idle while no relay URL is set

    def _seed_latency(self, rt: AccountRuntime) -> None:
        """Reload the last acked orders' persisted stamps (latency.py) into the tracker."""
        rows = self.store.query(
            "SELECT status,t_ui,t_engine,t_preview,t_risk,t_send,t_broker_ack,t_refresh FROM orders "
            "WHERE account_id=? AND t_broker_ack IS NOT NULL ORDER BY id DESC LIMIT 500", (rt.cfg.id,))
        for r in reversed(rows):
            rt.latency_tracker.record(
                {"t_click_ms": r["t_ui"], "t_engine_ms": r["t_engine"], "t_preview_ms": r["t_preview"],
                 "t_risk_ms": r["t_risk"], "t_send_ms": r["t_send"], "t_ack_ms": r["t_broker_ack"],
                 "t_refresh_ms": r["t_refresh"]}, status=r["status"])

    def latency_summary(self, account_id: str) -> dict[str, Any]:
        return {"account_id": account_id, **self.rt(account_id).latency_tracker.summary()}

    async def stop(self) -> None:
        self.signals.stop()
        for t in self._tasks:
            t.cancel()
        for t in self._poll_tasks.values():
            t.cancel()
        if self._manage_task is not None:
            self._manage_task.cancel()
        await self.orderflow.close_all()
        for rt in self.accounts.values():
            await asyncio.to_thread(rt.worker.stop)

    async def _connect(self, rt: AccountRuntime) -> None:
        try:
            await asyncio.to_thread(rt.worker.start)
            rt.status, rt.error = "connected", ""
            self._back_online(rt)
            await self.refresh(rt.cfg.id)
        except Exception as e:  # noqa: BLE001
            rt.status, rt.error = "down", str(e)
            rt.down_since_ms = rt.down_since_ms or now_ms()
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

    def watch_symbol(self, account_id: str, symbol: str, on: bool = True, chart: bool = False) -> None:
        key = (account_id, symbol)
        n = self._tick_subs.get(key, 0) + (1 if on else -1)
        if n <= 0:
            self._tick_subs.pop(key, None)
        else:
            self._tick_subs[key] = n
        if chart:
            c = self._chart_subs.get(key, 0) + (1 if on else -1)
            if c <= 0:
                self._chart_subs.pop(key, None)
            else:
                self._chart_subs[key] = c

    # ----- reads -----------------------------------------------------------------------
    def rt(self, account_id: str) -> AccountRuntime:
        if account_id not in self.accounts:
            raise UnknownAccount(f"no account {account_id}")
        return self.accounts[account_id]

    async def _call(self, rt: AccountRuntime, method: str, *args: Any, **kw: Any) -> Any:
        try:
            out = await rt.worker.acall(method, *args, **kw)
            if rt.status != "connected":
                rt.status, rt.error = "connected", ""
                self._back_online(rt)
                self.emit({"type": "account_status", "account_id": rt.cfg.id, "status": "connected", "error": ""})
            return out
        except Exception as e:
            if not rt.worker.alive():
                rt.status, rt.error = "down", str(e)
                rt.down_since_ms = rt.down_since_ms or now_ms()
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
        before = {p.ticket for p in rt.positions}
        rt.positions = await self._call(rt, "positions")
        gone = before - {p.ticket for p in rt.positions}
        rt.pendings = await self._call(rt, "pending_orders")
        rt.info = info
        async with self._state_locks[account_id]:
            actions, guard_actions, was_locked = await self._update_risk_state(rt, info)
        await self._reconcile_unknown(rt)
        if gone:  # a position closed: read the deal now so the loss-streak rules see it before the next order
            await self._sync_quietly(rt)
        for a in actions:
            # flattening on a breach (own daily limit with close_positions_on_daily_limit, prop-firm limits)
            # is done by the live guard below: once, with bounded retries, never a close storm
            if a != "close_all":
                self._risk_event(account_id, rt.state.lock_reason, a)
        for g in guard_actions:
            await self._guard_action(rt, g)
        try:  # own news lock: alert, and the pre-news flatten when it is switched on
            await news_lock.on_refresh(self, rt)
        except Exception as e:  # noqa: BLE001 - never break the refresh (and the guard above) over it
            log.warning("news lock on %s: %s", account_id, e)
        if rt.state.locked and not was_locked and not any(g["kind"] == "breach" for g in guard_actions):
            self.notifier.notify("lock", f"{account_id}:lock:{rt.state.lock_reason}",
                                 f"account locked: {rt.state.lock_reason}", account_id, "critical")
        self._notify_checks(rt)
        return rt

    async def _update_risk_state(self, rt: AccountRuntime, info: AccountInfo) -> tuple[list[str], list[dict[str, Any]], bool]:
        """Day roll, breach and live-guard state from rt.state, assigned back. Caller holds the state lock;
        nothing here takes it again, waits for an order lock or flattens (the guard acts after release)."""
        now = now_ms()
        today, own_start = day_key(rt.cfg, now), day_start_ms(rt.cfg, now)
        realized = 0.0
        rolled = rt.state.day_key != today
        if rolled:
            realized = await self._realized_since(rt, own_start)
            if not await self._clock_confirmed(rt, force=True):
                rt.provisional["own"] = (own_start, realized, now)
        new_state = risk.update_state(rt.state, info, today, realized)
        if rt.cfg.prop is not None:
            pkey, p_start = risk.firm_day(rt.cfg, now)
            if new_state.prop_day_key != pkey:
                p_realized = realized if (rolled and p_start == own_start) else await self._realized_since(rt, p_start)
                new_state = risk.update_prop_day(new_state, info, pkey, p_realized)
                if not await self._clock_confirmed(rt, force=not rolled):
                    rt.provisional["prop"] = (p_start, p_realized, now)
        if rt.provisional and await self._clock_confirmed(rt):
            new_state = await self._correct_day_start(rt, new_state)
        new_state, actions = risk.breach_actions(rt.cfg, info, new_state)
        new_state, guard_actions = risk.live_guard(rt.cfg, info, new_state, now, len(rt.positions) + len(rt.pendings))
        was_locked = rt.state.locked
        if new_state != rt.state:
            rt.state = new_state
            self._save_state(rt)
        rt.guard = [lv.model_dump() for lv in risk.guard_levels(rt.cfg, info, rt.state)]
        return actions, guard_actions, was_locked

    def _save_state(self, rt: AccountRuntime) -> None:
        self.store.execute(
            "INSERT INTO risk_state(account_id,state,updated_ms) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE "
            "SET state=excluded.state, updated_ms=excluded.updated_ms",
            (rt.cfg.id, rt.state.model_dump_json(), now_ms()),
        )

    # ----- live equity guard and account notifications ----------------------------------------------------
    async def _guard_action(self, rt: AccountRuntime, g: dict[str, Any]) -> None:
        acc, kind, msg = rt.cfg.id, g["kind"], g["message"]
        if kind == "warn":
            self._risk_event(acc, g["label"], "warn", msg)
            self.notifier.notify("drawdown", f"{acc}:warn:{g['key']}", msg, acc, "warning")
            return
        if kind == "gave_up":
            self._risk_event(acc, g["label"], "guard_gave_up", msg)
            self.notifier.notify("guard", f"{acc}:guard_gave_up:{g['key']}", msg, acc, "critical", force=True)
            return
        self._risk_event(acc, g["label"], "guard_flatten" if kind == "breach" else "guard_retry", msg)
        if kind == "breach":
            self.notifier.notify("guard", f"{acc}:guard:{g['key']}", msg, acc, "critical", force=True)
        await self._flatten(rt, f"guard: {g['label']}")

    FLATTEN_LOCK_WAIT_S = 10.0  # how long a flatten waits for an order in flight before it goes ahead anyway

    @contextlib.asynccontextmanager
    async def _hold_order_lock(self, account_id: str) -> Any:
        """The account's order lock, remembering which task holds it (so a flatten started from inside that
        task, e.g. a guard breach seen by place()'s own refresh, never waits on itself)."""
        async with self._order_locks[account_id]:
            self._order_lock_owner[account_id] = asyncio.current_task()
            try:
                yield
            finally:
                self._order_lock_owner.pop(account_id, None)

    async def _acquire_within(self, lock: asyncio.Lock, timeout_s: float) -> bool:
        """lock.acquire() bounded by a timeout, without ever leaking the lock if the wait is given up."""
        task = asyncio.ensure_future(lock.acquire())
        done, _ = await asyncio.wait({task}, timeout=timeout_s)
        if task in done and not task.cancelled() and task.exception() is None:
            return True

        def undo(t: asyncio.Future) -> None:
            if not t.cancelled() and t.exception() is None:
                lock.release()

        if not task.cancel():
            undo(task)
        else:
            task.add_done_callback(undo)
        return False

    async def _flatten(self, rt: AccountRuntime, reason: str) -> list[dict[str, Any]]:
        """Cancel every pending order, then close every position; one failure never stops the rest.
        Re-reads the book without a full refresh, so the guard that called it is not re-entered.
        An order being sent right now is waited for (bounded), so its position is flattened too, and no
        new order goes out while the flatten runs."""
        acc = rt.cfg.id
        lock = self._order_locks.get(acc)
        held = False
        if lock is not None and self._order_lock_owner.get(acc) is not asyncio.current_task():
            held = await self._acquire_within(lock, self.FLATTEN_LOCK_WAIT_S)
            if not held:
                log.warning("flatten on %s: an order is still in flight after %.0fs; flattening without it",
                            acc, self.FLATTEN_LOCK_WAIT_S)
            else:
                try:  # the order that just finished may have opened a position or placed an order
                    rt.positions = await self._call(rt, "positions")
                    rt.pendings = await self._call(rt, "pending_orders")
                except Exception as e:  # noqa: BLE001 - flatten what is known
                    log.warning("re-read before flatten on %s failed: %s", acc, e)
        try:
            return await self._flatten_now(rt, reason)
        finally:
            if held and lock is not None:
                lock.release()

    # SEC-04: every flatten path (guard, close_all, kill switch) retries a refused/partial
    # close a bounded number of times, then verifies by re-reading the book. Success is only
    # ever reported for tickets the broker no longer holds; anything left is an honest
    # failure plus an alarm, never a silent "done" over a still-open position.
    FLATTEN_MAX_ATTEMPTS = 3  # per ticket, like the prop guard's GUARD_MAX_TRIES; no close storm
    FLATTEN_RETRY_DELAY_S = 0.1  # small backoff between attempts (fresh tick on each broker call)

    async def _close_ticket(self, rt: AccountRuntime, ticket: int, expected_volume: float,
                            close_volume: Optional[float] = None, attempts: Optional[int] = None) -> dict[str, Any]:
        """Close one position with bounded retries: requotes/refusals and partial closes
        (only part of the volume filled) are retried against the remainder. The deviation
        stays at the broker default on every attempt, never widened to force a fill."""
        entry: dict[str, Any] = {"ok": False, "ticket": ticket, "kind": "position", "attempts": 0,
                                 "message": "", "filled_volume": 0.0, "partial": False}
        filled_total = 0.0
        max_attempts = attempts or self.FLATTEN_MAX_ATTEMPTS
        for attempt in range(1, max_attempts + 1):
            entry["attempts"] = attempt
            try:
                # a partial-volume close retries only the unfilled remainder of that volume
                ask = None if close_volume is None else max(close_volume - filled_total, 0.0)
                res: OrderResult = await self._call(rt, "close_position", ticket, ask)
                entry.update(res.model_dump())
                entry.update({"ticket": ticket, "kind": "position", "attempts": attempt})
                got = res.filled_volume if res.filled_volume is not None else res.volume
                if res.ok and got:
                    filled_total += got
                entry["filled_volume"] = filled_total or None
                want = close_volume if close_volume is not None else expected_volume
                short = bool(want and filled_total and filled_total < want - 1e-9)
                entry["partial"] = bool(res.partial or short)
                if res.ok and not entry["partial"]:
                    entry["ok"] = True
                    return entry
                if res.ok:  # partial close: the remainder is still open, close it too
                    entry["message"] = (f"partially closed {filled_total:g} of {want:g}; "
                                        "retrying the remainder")
            except Exception as e:  # noqa: BLE001 - retrying a ticket close cannot double-close it
                entry.update({"ok": False, "message": str(e)})
            if attempt < max_attempts and self.FLATTEN_RETRY_DELAY_S:
                await asyncio.sleep(self.FLATTEN_RETRY_DELAY_S * attempt)
        entry["ok"] = False
        return entry

    async def _cancel_ticket(self, rt: AccountRuntime, ticket: int,
                             attempts: Optional[int] = None) -> dict[str, Any]:
        entry: dict[str, Any] = {"ok": False, "ticket": ticket, "kind": "pending", "attempts": 0, "message": ""}
        max_attempts = attempts or self.FLATTEN_MAX_ATTEMPTS
        for attempt in range(1, max_attempts + 1):
            entry["attempts"] = attempt
            try:
                res: OrderResult = await self._call(rt, "cancel_order", ticket)
                entry.update(res.model_dump())
                entry.update({"ticket": ticket, "kind": "pending", "attempts": attempt})
                if res.ok:
                    entry["ok"] = True
                    return entry
            except Exception as e:  # noqa: BLE001
                entry.update({"ok": False, "message": str(e)})
            if attempt < max_attempts and self.FLATTEN_RETRY_DELAY_S:
                await asyncio.sleep(self.FLATTEN_RETRY_DELAY_S * attempt)
        entry["ok"] = False
        return entry

    async def _flatten_targets(self, rt: AccountRuntime, pendings: list[PendingOrder],
                               positions: list[Position], reason: str, alarm: bool,
                               attempts: Optional[int] = None) -> list[dict[str, Any]]:
        """Cancel/close the given tickets (bounded retries), then verify by re-reading the
        book: a ticket counts as done only if the broker no longer holds it. Anything left
        (or a book that cannot be re-read) is reported ok=False and alarmed."""
        out: list[dict[str, Any]] = []
        for o in pendings:
            out.append(await self._cancel_ticket(rt, o.ticket, attempts=attempts))
        for p in positions:
            out.append(await self._close_ticket(rt, p.ticket, p.volume, attempts=attempts))
        verified = True
        try:
            rt.positions = await self._call(rt, "positions")
            rt.pendings = await self._call(rt, "pending_orders")
        except Exception as e:  # noqa: BLE001 - cannot verify = cannot claim flat
            verified = False
            log.warning("verify after flatten on %s failed: %s", rt.cfg.id, e)
        still_pos = {p.ticket: p for p in rt.positions}
        still_pend = {o.ticket: o for o in rt.pendings}
        for entry in out:
            entry["verified"] = verified
            left = still_pos.get(entry["ticket"]) if entry["kind"] == "position" else still_pend.get(entry["ticket"])
            if not verified:
                entry["ok"] = False
                entry["message"] = (f"{entry.get('message') or 'close sent'}; could not verify the book is flat")
            elif left is not None:
                entry["ok"] = False
                entry["remaining_volume"] = left.volume
                entry["message"] = (f"still {'open' if entry['kind'] == 'position' else 'pending'} "
                                    f"({left.volume:g} lots) after {entry['attempts']} attempt(s): "
                                    f"{entry.get('message') or 'refused'}")
            else:
                entry["ok"] = True  # gone from the book, whatever the last reply said
                entry.pop("remaining_volume", None)
        failed = [r for r in out if not r.get("ok")]
        if failed:
            remaining = [r["ticket"] for r in failed]
            detail = (f"{reason}: {len(failed)} of {len(out)} not closed; still open: "
                      + ", ".join(f"#{r['ticket']} ({r.get('message', '')[:80]})" for r in failed))
            self._risk_event(rt.cfg.id, reason, "flatten_failed", detail)
            self.emit({"type": "flatten_failed", "account_id": rt.cfg.id, "reason": reason,
                       "remaining": remaining, "results": out})
            if alarm:  # the guard path has its own gave-up alarm; manual/kill flatten alarms here
                self.notifier.notify("guard", f"{rt.cfg.id}:flatten_failed:{now_ms()}",
                                     f"{rt.cfg.id}: flatten did not close everything; still open "
                                     f"{', '.join('#' + str(t) for t in remaining)}; close by hand",
                                     rt.cfg.id, "critical", force=True)
        return out

    async def _flatten_now(self, rt: AccountRuntime, reason: str) -> list[dict[str, Any]]:
        # attempts=1: the live guard retries the whole flatten itself (GUARD_MAX_TRIES,
        # spaced, then a gave-up alarm); inner retries would multiply broker calls.
        # Verification and honest failure reporting still apply here.
        out = await self._flatten_targets(rt, list(rt.pendings), list(rt.positions), reason, alarm=False,
                                          attempts=1)
        failed = [r for r in out if not r.get("ok")]
        self._risk_event(rt.cfg.id, reason, "close_all",
                         f"{len(out) - len(failed)} of {len(out)} closed or cancelled"
                         + (f"; refused: {'; '.join(str(r.get('message', ''))[:80] for r in failed)}" if failed else ""))
        self._emit_account(rt)
        return out

    def _notify_checks(self, rt: AccountRuntime) -> None:
        """Margin level and positions without a stop loss (deduplicated by the notifier)."""
        try:
            ns = self.notifier.settings()
        except Exception:  # noqa: BLE001 - bad saved settings must not stop the refresh
            return
        acc, info = rt.cfg.id, rt.info
        if info is not None and ns.margin_level_pct > 0:
            key = f"{acc}:margin"
            level = info.equity / info.margin * 100 if info.margin > 0 else None
            if level is not None and level < ns.margin_level_pct:
                self.notifier.notify("margin", key, f"margin level {level:.0f}% is below {ns.margin_level_pct:g}% "
                                     f"(equity {info.equity:.2f}, margin {info.margin:.2f})", acc, "critical")
            elif level is None or level > ns.margin_level_pct * 1.1:
                self.notifier.clear(key)
        now = now_ms()
        for p in rt.positions:
            if p.sl is None and (not p.open_time_ms or now - p.open_time_ms >= ns.no_sl_grace_s * 1000):
                self.notifier.notify("no_sl", f"{acc}:nosl:{p.ticket}",
                                     f"{rt.canonical(p.symbol)} {p.side.value} {p.volume:g} #{p.ticket} has no stop loss",
                                     acc, "critical")

    def _disconnect_check(self, rt: AccountRuntime) -> None:
        since = rt.down_since_ms if rt.status == "down" else 0
        since = since or rt.fail_since_ms
        if not since:
            return
        try:
            ns = self.notifier.settings()
        except Exception:  # noqa: BLE001
            return
        secs = (now_ms() - since) / 1000
        if secs >= ns.disconnect_s:
            self.notifier.notify("disconnect", f"{rt.cfg.id}:down",
                                 f"broker connection down for {secs:.0f}s ({rt.error or 'no answer'}); the trade "
                                 "manager and equity guard are paused, the broker's own stops still hold",
                                 rt.cfg.id, "critical")

    def _back_online(self, rt: AccountRuntime) -> None:
        if self.notifier.was_sent(f"{rt.cfg.id}:down"):
            self.notifier.clear(f"{rt.cfg.id}:down")
            self.notifier.notify("disconnect", f"{rt.cfg.id}:up", "broker connection is back", rt.cfg.id, "info",
                                 force=True)
        rt.down_since_ms = 0

    # ----- broker clock and day start (open finding 11) ------------------------------------------------------
    CLOCK_SKEW_MS = 120_000
    CLOCK_RECHECK_MS = 30_000

    async def _clock_confirmed(self, rt: AccountRuntime, force: bool = False) -> bool:
        """True when a fresh tick shows the broker's times are real UTC (offset known, market open).
        On a weekend start the last tick is old and the MT5 server offset may still be unknown, so deal
        times and the day window can't be trusted yet."""
        now = now_ms()
        if not force and rt.clock_ok is not None and now - rt.clock_checked_ms < self.CLOCK_RECHECK_MS:
            return rt.clock_ok
        rt.clock_checked_ms = now
        cands = [p.symbol for p in rt.positions] + [o.symbol for o in rt.pendings] + list(rt.instruments)
        cands += [rt.broker_symbol(s) for s in ("EURUSD", "XAUUSD", "BTCUSD")]
        ok = False
        for sym in list(dict.fromkeys(cands))[:4]:
            try:
                t: Tick = await self._call(rt, "tick", sym)
            except Exception:  # noqa: BLE001
                continue
            if t.time_ms and abs(t.time_ms - now) < self.CLOCK_SKEW_MS:
                ok = True
                break
        rt.clock_ok = ok
        return ok

    async def _correct_day_start(self, rt: AccountRuntime, st: risk.RiskState) -> risk.RiskState:
        """The clock is confirmed now: recompute the realized P/L of the day(s) whose start was set while it
        was not, shift the day-start figures by the difference, and fix deal times stored in that window."""
        s = st.model_copy(deep=True)
        notes = []
        earliest: Optional[int] = None
        for which, (start, used, at) in list(rt.provisional.items()):
            real = await self._realized_since(rt, start, at)  # what was realized when the day start was set
            delta = round(real - used, 2)
            earliest = start if earliest is None else min(earliest, start)
            if abs(delta) >= 0.01:
                if which == "own":
                    s.day_start_balance -= delta
                    s.day_start_equity -= delta
                else:
                    s.prop_day_start_balance -= delta
                    s.prop_day_start_equity -= delta
                notes.append(f"{which} day start corrected by {-delta:+.2f}")
        rt.provisional.clear()
        if earliest is not None:
            await self._retime_deals(rt, earliest - 86_400_000)
        if notes:
            self._risk_event(rt.cfg.id, "broker clock", "day_start_corrected", "; ".join(notes))
        return s

    async def _retime_deals(self, rt: AccountRuntime, since_ms: int) -> None:
        """Deals stored while the server offset was unknown carry server time; the broker now reports UTC."""
        try:
            deals = await self._call(rt, "deals", since_ms, now_ms() + 60_000)
        except Exception as e:  # noqa: BLE001
            log.info("deal re-time for %s skipped: %s", rt.cfg.id, e)
            return
        changed = set()
        with self.store.transaction():  # one fsync for the batch, not one per deal
            for d in deals:
                cur = self.store.execute("UPDATE deals SET time_ms=? WHERE account_id=? AND deal_id=? AND time_ms<>?",
                                         (d.time_ms, rt.cfg.id, d.deal_id, d.time_ms))
                if cur.rowcount:
                    changed.add(d.position_id)
        for pid in changed:
            journal.rebuild_trade(self.store, rt.cfg.id, pid)
        if changed:
            self._risk_event(rt.cfg.id, "broker clock", "deals_retimed", f"{len(changed)} trades re-timed")

    INSTRUMENT_REFRESH_S = 300.0

    async def _refresh_instruments(self, rt: AccountRuntime) -> None:
        """tick_value of crosses and of symbols quoted in another currency than the account moves with price:
        re-read it for every symbol in use every few minutes, not only when an order is sized."""
        now = time.monotonic()
        if rt.instruments_refreshed_at and now - rt.instruments_refreshed_at < self.INSTRUMENT_REFRESH_S:
            return
        rt.instruments_refreshed_at = now
        for sym in {p.symbol for p in rt.positions} | {o.symbol for o in rt.pendings}:
            rt.instrument_at.pop(sym, None)
            try:
                await self.instrument(rt, sym)
            except Exception as e:  # noqa: BLE001
                log.info("instrument refresh %s/%s failed: %s", rt.cfg.id, sym, e)

    async def _sync_quietly(self, rt: AccountRuntime) -> None:
        try:
            await self.sync_deals(rt.cfg.id)
        except Exception as e:  # noqa: BLE001 - the journal loop retries
            log.info("deal sync for %s failed: %s", rt.cfg.id, e)

    async def _realized_since_day_start(self, rt: AccountRuntime) -> float:
        return await self._realized_since(rt, day_start_ms(rt.cfg, now_ms()))

    async def _realized_since(self, rt: AccountRuntime, start_ms: int, end_ms: Optional[int] = None) -> float:
        try:
            deals = await self._call(rt, "deals", start_ms, (end_ms if end_ms is not None else now_ms()) + 60_000)
        except Exception:  # noqa: BLE001 - fall back to "nothing realized yet"
            return 0.0
        end = end_ms if end_ms is not None else 1 << 62
        return round(sum(x.profit + x.commission + x.swap for x in deals if start_ms <= x.time_ms <= end), 2)

    async def _reconcile_unknown(self, rt: AccountRuntime) -> None:
        """Resolve orders whose send result was lost, by the client id we put in the broker comment."""
        rows = self.store.query("SELECT client_order_id, type, volume, created_ms, broker_symbol, side FROM orders "
                                "WHERE account_id=? AND status='unknown'", (rt.cfg.id,))
        for r in rows:
            cid = r["client_order_id"]
            tag = cid[:31]
            pos = next((p for p in rt.positions if p.comment == tag), None)
            pend = next((o for o in rt.pendings if o.comment == tag), None)
            status, ticket, filled = None, None, None
            if pos:
                # a position smaller than the order was a partial fill (SEC-04)
                filled = pos.volume
                status = "partially_filled" if filled < float(r["volume"]) - 1e-9 else "filled"
                ticket = pos.ticket
            elif pend:
                status, ticket, filled = "placed", pend.ticket, 0.0
            elif now_ms() - r["created_ms"] > 120_000:
                deals = await self._call(rt, "deals", r["created_ms"] - 60_000, now_ms() + 60_000)
                hit = next((x for x in deals if x.comment == tag and x.entry == "in"), None)
                if hit:
                    filled = hit.volume
                    status = "partially_filled" if filled < float(r["volume"]) - 1e-9 else "filled"
                    ticket = hit.position_id
                elif self._untagged_lookalike(rt, r):
                    # a position/order this terminal can't attribute (a lost tag) may be this very order:
                    # calling it "not executed" would let the trader send it a second time
                    status, ticket = None, None
                else:
                    status, ticket = "not_executed", None
            if status:
                self.store.execute("UPDATE orders SET status=?, position_ticket=COALESCE(?, position_ticket), "
                                   "filled_volume=COALESCE(?, filled_volume), partial=? WHERE client_order_id=?",
                                   (status, ticket, filled, 1 if status == "partially_filled" else 0, cid))
                self.emit({"type": "order", "account_id": rt.cfg.id, "client_order_id": cid, "status": status,
                           "partial": status == "partially_filled", "filled_volume": filled})

    @staticmethod
    def _untagged_lookalike(rt: AccountRuntime, row: dict[str, Any]) -> bool:
        """An open position or pending order with no tag, same symbol and side, opened after the order was sent."""
        sym, side, t0 = row.get("broker_symbol"), row.get("side"), int(row.get("created_ms") or 0) - 5_000
        for e in [*rt.positions, *rt.pendings]:
            opened = e.open_time_ms if isinstance(e, Position) else e.time_ms
            if not e.comment and e.symbol == sym and e.side.value == side and (not opened or opened >= t0):
                return True
        return False

    def account_view(self, rt: AccountRuntime) -> dict[str, Any]:
        info = rt.info
        st = rt.state
        rp = rt.cfg.risk
        out: dict[str, Any] = {
            "id": rt.cfg.id, "name": rt.cfg.name, "color": rt.cfg.color, "kind": rt.cfg.kind,
            "platform": rt.cfg.platform, "broker": rt.cfg.broker, "status": rt.status, "error": rt.error,
            "locked": st.locked, "lock_reason": st.lock_reason, "kill_switch": st.kill_switch,
            "loss_streak": st.loss_streak, "paused_until_ms": st.pause_until_ms if st.pause_until_ms > now_ms() else 0,
            "cooldowns": {k: v for k, v in st.cooldown_until_ms.items() if v > now_ms()},
            "risk": rp.model_dump(), "prop": rt.cfg.prop.model_dump() if rt.cfg.prop else None,
            "latency_ms_p50": _pct(rt.latency_ms, 0.5), "latency_ms_p95": _pct(rt.latency_ms, 0.95),
            "latency_ms_p99": _pct(rt.latency_ms, 0.99),
            # full click-to-ack breakdown (latency.py); latency_ms_* above is the broker-send segment only
            "latency": rt.latency_tracker.summary(),
            "click_to_ack_ms_p50": rt.latency_tracker.summary()["click_to_ack_ms"]["p50"],
            "click_to_ack_ms_p95": rt.latency_tracker.summary()["click_to_ack_ms"]["p95"],
            "click_to_ack_ms_p99": rt.latency_tracker.summary()["click_to_ack_ms"]["p99"],
            "guard": rt.guard, "news_lock": news_lock.status(rp, self.news, now_ms()), "clock_ok": rt.clock_ok, "day_start_provisional": bool(rt.provisional),
            "managed": self.store.one("SELECT COUNT(*) AS n FROM managed_positions WHERE account_id=? AND active=1",
                                      (rt.cfg.id,))["n"],
        }
        if info:
            day_ref = max(st.day_start_balance, st.day_start_equity) or info.equity
            loss_today = max(0.0, day_ref - info.equity)
            peak = max(st.peak_equity, info.equity)
            out.update({
                "currency": info.currency, "balance": info.balance, "equity": info.equity,
                "margin": info.margin, "leverage": info.leverage,
                "margin_level": round(info.equity / info.margin * 100, 1) if info.margin else None,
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

    async def preview(self, req: OrderRequest, stamps: Optional[dict[str, Any]] = None) -> RiskDecision:
        # stamps (latency.py): t_preview when the context is ready, t_risk when the decision is made
        rt = self.rt(req.account_id)
        if rt.status != "connected":
            return RiskDecision(allowed=False, reasons=[f"account is not connected: {rt.error or rt.status}"])
        await self.refresh(rt.cfg.id)
        if now_ms() - rt.last_deal_sync_ms > 2_000:
            await self._sync_quietly(rt)
        assert rt.info is not None
        ctx = await self._context(rt, rt.broker_symbol(req.symbol))
        if stamps is not None:
            stamps["t_preview_ms"] = now_ms()
        from . import exposure  # trades opened today, only read when a per-day cap is on
        d = risk.check_order(req, rt.cfg, rt.info, rt.state, ctx, rt.positions, rt.pendings, now_ms(), self.news,
                             trade_counts=exposure.counts_for(self, rt))
        if rt.cfg.platform == "mt5" and self.mcp_guard.detected:
            # Boss decision 2026-12-22 10:40 PM BD: MCP guard is WARNING ONLY — orders
            # proceed; the probe/banner stay so he can turn MT5's internal AI off himself.
            d.warnings.append(self.mcp_guard.warning_reason())
        unknown = self.store.one("SELECT client_order_id FROM orders WHERE account_id=? AND status='unknown' LIMIT 1",
                                 (rt.cfg.id,))
        if unknown:
            d.reasons.append("an earlier order's outcome is still unknown; check positions before sending another")
            d.allowed = False
        if stamps is not None:
            stamps["t_risk_ms"] = now_ms()
        return d

    # ----- orders ---------------------------------------------------------------------------
    async def place(self, req: OrderRequest, group_id: Optional[str] = None) -> dict[str, Any]:
        """Idempotent on client_order_id: a repeated id returns the first result, never a second order."""
        stamps: dict[str, Any] = {"t_click_ms": req.t_ui_ms, "t_engine_ms": now_ms()}  # latency.py
        prior = self.store.one("SELECT * FROM orders WHERE client_order_id=?", (req.client_order_id,))
        if prior:
            return {"duplicate": True, "order": prior}
        rt = self.rt(req.account_id)
        async with self._hold_order_lock(rt.cfg.id):
            prior = self.store.one("SELECT * FROM orders WHERE client_order_id=?", (req.client_order_id,))
            if prior:
                return {"duplicate": True, "order": prior}
            decision = await self.preview(req, stamps)
            if not decision.allowed:
                self._risk_event(rt.cfg.id, "; ".join(decision.reasons), "blocked")
                return {"ok": False, "decision": decision.model_dump(),
                        "latency": latency.breakdown(stamps, "blocked")}
            bsym = rt.broker_symbol(req.symbol)
            border = BrokerOrder(
                client_order_id=req.client_order_id, symbol=bsym, side=req.side, type=req.type,
                volume=decision.volume, price=req.price, stop_limit_price=req.stop_limit_price, sl=req.sl, tp=req.tp,
                deviation_points=req.deviation_points, expiry=req.expiry, comment=req.client_order_id[:31],
            )
            self.store.execute(
                "INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,price,sl,tp,status,"
                "source,proposal_id,group_id,risk_money,risk_pct,t_ui,t_engine,t_preview,t_risk,created_ms,journal_setup,journal_note) "
                "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (req.client_order_id, rt.cfg.id, req.symbol, bsym, req.side.value, req.type.value, decision.volume,
                 decision.entry_price, req.sl, req.tp, "sending", req.source.value, req.proposal_id, group_id,
                 decision.risk_money, decision.risk_pct, req.t_ui_ms, stamps["t_engine_ms"],
                 stamps.get("t_preview_ms"), stamps.get("t_risk_ms"), now_ms(),
                 req.journal_setup.strip() or None, req.journal_note.strip() or None),
            )
            stamps["t_send_ms"] = now_ms()
            t0 = time.perf_counter()
            try:
                res: OrderResult = await self._call(rt, "send", border)
            except (WorkerQueueFull, WorkerQueueTimeout) as e:
                # Provably not sent: the job never left the account queue, so the broker
                # never saw it. A plain rejection, NOT unknown — no account block, and the
                # trader may press again. (Ambiguous failures below stay unknown.)
                self.store.execute("UPDATE orders SET status='rejected', message=?, t_send=? WHERE client_order_id=?",
                                   (str(e)[:500], stamps["t_send_ms"], req.client_order_id))
                self.emit({"type": "order", "account_id": rt.cfg.id, "client_order_id": req.client_order_id,
                           "status": "rejected", "message": str(e)})
                return {"ok": False, "status": "rejected", "message": str(e), "decision": decision.model_dump(),
                        "latency": latency.breakdown(stamps, "rejected")}
            except Exception as e:  # noqa: BLE001
                # Unknown outcome: never resend. Mark it and let the next refresh/deal sync tell the truth.
                self.store.execute("UPDATE orders SET status='unknown', message=?, t_send=? WHERE client_order_id=?",
                                   (str(e)[:500], stamps["t_send_ms"], req.client_order_id))
                self.emit({"type": "order", "account_id": rt.cfg.id, "client_order_id": req.client_order_id,
                           "status": "unknown", "message": str(e)})
                return {"ok": False, "status": "unknown", "message": str(e), "decision": decision.model_dump(),
                        "latency": latency.breakdown(stamps, "unknown")}
            stamps["t_ack_ms"] = now_ms()  # broker result back in the engine (adapter stamp: res.t_broker_ack_ms)
            rt.latency_ms = (rt.latency_ms + [(time.perf_counter() - t0) * 1000])[-500:]
            # SEC-04: record what the broker actually filled. A fill below the requested
            # volume (MT5 retcode 10010, or any adapter reporting a smaller filled volume)
            # is a partial fill, never a full one.
            requested = decision.volume
            if res.ok and req.type is OrderType.MARKET:
                filled = res.filled_volume if res.filled_volume is not None else res.volume
                if filled is None:
                    filled = requested  # adapter did not report a volume: assume the fill it claimed
                partial = bool(res.partial or filled < requested - 1e-9)
            elif res.ok:  # pending placed: nothing filled yet
                filled, partial = 0.0, False
            else:
                filled, partial = None, False
            res.filled_volume, res.partial = filled, partial
            if res.ok and req.type is OrderType.MARKET:
                res.volume = filled
            # SEC-03: an unproven send outcome is "unknown" (blocks new orders on the account
            # until reconciliation), never a plain "rejected" that invites a blind re-send.
            status = ("partially_filled" if partial else
                      "filled" if req.type is OrderType.MARKET else "placed") if res.ok else (
                      "unknown" if res.unknown else "rejected")
            # the recorded risk is the risk actually taken: scale it to the filled volume
            scale = (filled / requested) if (partial and filled is not None and requested) else 1.0
            self.store.execute(
                "UPDATE orders SET status=?, broker_ticket=?, position_ticket=?, retcode=?, message=?, fill_price=?, "
                "filled_volume=?, partial=?, risk_money=?, risk_pct=?, t_send=?, t_broker_ack=? WHERE client_order_id=?",
                (status, res.order_ticket, res.position_ticket, res.retcode, res.message, res.fill_price,
                 filled, 1 if partial else 0, round(decision.risk_money * scale, 2),
                 round(decision.risk_pct * scale, 4), stamps["t_send_ms"], stamps["t_ack_ms"], req.client_order_id),
            )
            if partial:
                self._risk_event(rt.cfg.id, req.symbol, "partial_fill",
                                 f"filled {filled:g} of {requested:g} lots requested "
                                 f"({req.side.value} {req.symbol}, retcode {res.retcode})")
            if res.ok and status in ("filled", "partially_filled") and res.position_ticket:
                journal.apply_entry_capture(self.store, rt.cfg.id, int(res.position_ticket))
            await self.refresh(rt.cfg.id)
            if status == "unknown":
                # the refresh may already have reconciled it by comment tag; report the truth
                row = self.store.one("SELECT status FROM orders WHERE client_order_id=?", (req.client_order_id,))
                if row:
                    status = row["status"]
            stamps["t_refresh_ms"] = now_ms()
            self.store.execute("UPDATE orders SET t_refresh=? WHERE client_order_id=?",
                               (stamps["t_refresh_ms"], req.client_order_id))
            lat = rt.latency_tracker.record(stamps, status)
            ev = {"type": "order", "account_id": rt.cfg.id, "client_order_id": req.client_order_id, "status": status,
                  "partial": partial, "filled_volume": filled, "requested_volume": requested,
                  "result": res.model_dump(), "decision": decision.model_dump(), "latency": lat}
            self.emit(ev)
            self._emit_account(rt)
            return {"ok": res.ok or status in ("filled", "placed", "partially_filled"), "status": status,
                    "partial": partial, "filled_volume": filled, "requested_volume": requested,
                    "result": res.model_dump(), "decision": decision.model_dump(), "latency": lat}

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

    async def modify(self, account_id: str, ticket: int, sl: Any = "keep", tp: Any = "keep",
                     tighten_only: bool = False) -> dict[str, Any]:
        """Change SL/TP of a position or pending order. "keep" leaves a value as it is.
        Any change that adds risk goes through the same risk.check_order as a new order.
        tighten_only (the trade manager): refused unless the new SL protects more than the SL the broker
        holds right now, so a stop the trader moved in the meantime is never loosened."""
        rt = await self.refresh(account_id)
        pos = next((p for p in rt.positions if p.ticket == ticket), None)
        pend = next((o for o in rt.pendings if o.ticket == ticket), None)
        target = pos or pend
        if target is None:
            return {"ok": False, "message": "no such position or order"}
        if tighten_only:
            if pos is None or sl in ("keep", None) or not isinstance(sl, (int, float)):
                return {"ok": False, "message": "tighten-only works on a position's stop loss"}
            if pos.sl is not None and (sl - pos.sl) * pos.side.sign <= 0:
                return {"ok": False, "message": "not tighter than the current stop loss"}
        for v in (sl, tp):
            if v not in ("keep", None) and not (isinstance(v, (int, float)) and math.isfinite(v)):
                return {"ok": False, "message": "stop loss and take profit must be finite numbers"}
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
            # (tighten_only adding a first stop to a naked position only removes risk: no check needed)
            if (old_risk is None and not tighten_only) or (old_risk is not None and new_risk > old_risk + 1e-9):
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
            old_r = risk.sizing.pending_risk(ctx.instrument, pend)
            new_r = risk.sizing.pending_risk(ctx.instrument, pend.model_copy(update={"sl": new_sl, "tp": new_tp}))
            no_more_risk = old_r is not None and new_r is not None and new_r <= old_r + 1e-9  # news locks let it through
            d = risk.check_order(probe, rt.cfg, rt.info, rt.state, ctx, rt.positions, others, now_ms(), self.news,
                                 news_exempt=no_more_risk)
            if not d.allowed:
                return {"ok": False, "message": "; ".join(d.reasons)}
        res: OrderResult = await self._call(rt, "modify_position", ticket, new_sl, new_tp)
        await self.refresh(account_id)
        self._emit_account(rt)
        return res.model_dump()

    async def close(self, account_id: str, ticket: int, volume: Optional[float] = None,
                    idempotency_key: Optional[str] = None) -> dict[str, Any]:
        """idempotency_key: the same key for a re-send of the same close, so a broker that honours keys
        (Exness) never executes it twice; adapters without keys (MT5, simulator) ignore it."""
        rt = self.rt(account_id)
        if idempotency_key:
            # keyed closes (trade manager, copier) keep their at-most-once semantics exactly:
            # one send, no retry under the same key
            res: OrderResult = await self._call(rt, "close_position", ticket, volume,
                                                idempotency_key=idempotency_key)
            await self.refresh(account_id)
            self._emit_account(rt)
            return res.model_dump()
        # manual close: bounded requote/partial retries, then verify (full close: ticket gone;
        # partial-volume close: the filled volume is reported, the remainder stays by design)
        pos = next((p for p in rt.positions if p.ticket == ticket), None)
        entry = await self._close_ticket(rt, ticket, pos.volume if pos else (volume or 0.0),
                                         close_volume=volume)
        await self.refresh(account_id)
        if volume is None:
            left = next((p for p in rt.positions if p.ticket == ticket), None)
            entry["verified"] = True
            if left is not None:
                entry.update({"ok": False, "remaining_volume": left.volume,
                              "message": f"still open ({left.volume:g} lots) after "
                                         f"{entry['attempts']} attempt(s): {entry.get('message') or 'refused'}"})
            else:
                entry["ok"] = True
        self._emit_account(rt)
        return entry

    async def cancel(self, account_id: str, ticket: int) -> dict[str, Any]:
        rt = self.rt(account_id)
        res: OrderResult = await self._call(rt, "cancel_order", ticket)
        await self.refresh(account_id)
        self._emit_account(rt)
        return res.model_dump()

    CLOSE_FILTERS = ("all", "profitable", "losing", "buys", "sells", "symbol", "pendings")

    async def close_all(self, account_id: str, reason: str = "manual", which: str = "all",
                        symbol: Optional[str] = None) -> list[dict[str, Any]]:
        """Close positions (and cancel orders) in bulk. `which` picks a subset like the broker
        terminals' close menu: profitable, losing, buys, sells or one symbol close positions only;
        "pendings" cancels only pending orders; "all" does both."""
        if which not in self.CLOSE_FILTERS:
            raise ValueError(f"unknown close filter {which}")
        rt = await self.refresh(account_id)
        bsym = rt.broker_symbol(symbol) if symbol else None
        if which == "symbol" and not bsym:
            raise ValueError("a symbol is needed")

        def pick_pos(p: Position) -> bool:
            return {"all": True, "profitable": p.profit > 0, "losing": p.profit < 0, "buys": p.side is Side.BUY,
                    "sells": p.side is Side.SELL, "symbol": p.symbol == bsym, "pendings": False}[which]

        def pick_ord(o: PendingOrder) -> bool:
            return which in ("all", "pendings")

        # bounded retries per ticket, then verify the targeted tickets are gone from the
        # book; per-ticket outcomes are honest (ok=False + alarm if anything remains)
        out = await self._flatten_targets(
            rt, [o for o in rt.pendings if pick_ord(o)], [p for p in rt.positions if pick_pos(p)],
            reason, alarm=True)
        failed = [r for r in out if not r.get("ok")]
        self._risk_event(account_id, reason, "close_all" if which == "all" else f"close_{which}",
                         f"{len(out) - len(failed)} of {len(out)} closed or cancelled"
                         + (f"; still open: {', '.join('#' + str(r['ticket']) for r in failed)}" if failed else ""))
        await self.refresh(account_id)
        self._emit_account(rt)
        return out

    async def set_kill_switch(self, account_id: str, on: bool, close_positions: bool = False) -> dict[str, Any]:
        rt = self.rt(account_id)
        async with self._state_locks[account_id]:  # never lost to a refresh computing from the older state
            rt.state = rt.state.model_copy(update={"kill_switch": on})
            self._save_state(rt)
        self._risk_event(account_id, "kill switch", "on" if on else "off")
        results: list[dict[str, Any]] = []
        if on and close_positions:
            results = await self.close_all(account_id, reason="kill switch")
        self._emit_account(rt)
        remaining = [r["ticket"] for r in results if not r.get("ok")]
        # honest: the kill switch is on either way, but ok only when the book verified flat
        out: dict[str, Any] = {"ok": not remaining, "kill_switch": on,
                               "results": results, "remaining": remaining}
        if remaining:
            out["message"] = (f"kill switch is on, but {len(remaining)} position(s)/order(s) could not be "
                              f"closed and are still open: {', '.join('#' + str(t) for t in remaining)}; "
                              "close them by hand")
        return out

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
                   limit: int, priority: str = "chart") -> list[dict[str, Any]]:
        """Chart bars by default (lane 1, only trades ahead). Analytics callers
        (screener, alerts, backtests) pass priority="bulk" so a 45-symbol burst
        can never hang the chart Boss is looking at (2026-12-22 night)."""
        rt = self.rt(account_id)
        sub = sub_minute(timeframe)
        if sub:
            return await self._tick_bars(rt, rt.broker_symbol(symbol), sub, from_ms, to_ms, limit)
        bars = await self._call(rt, "bars", rt.broker_symbol(symbol), timeframe, from_ms, to_ms, limit,
                                _priority=priority)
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
        async with self._deal_locks[account_id]:
            return await self._sync_deals(account_id)

    async def _sync_deals(self, account_id: str) -> int:
        rt = self.rt(account_id)
        now = now_ms()
        since = rt.last_deal_sync_ms - 86_400_000 if rt.last_deal_sync_ms else now - 90 * 86_400_000
        deals = await self._call(rt, "deals", since, now + 60_000)
        changed = journal.store_deals(self.store, account_id, deals)
        rt.last_deal_sync_ms = now
        closed: list[dict[str, Any]] = []
        # chunked transactions: one fsync per 50 rebuilds instead of per trade, while the store
        # lock is never held long enough to stall an order write behind a big first sync
        pids = sorted(changed)

        def rebuild_one(pid: int) -> None:
            journal.apply_entry_capture(self.store, account_id, pid)
            t = journal.rebuild_trade(self.store, account_id, pid)
            if t and t["status"] == "closed" and t["close_ms"] and t["open_ms"]:
                closed.append(t)

        for i in range(0, len(pids), 50):
            chunk = pids[i:i + 50]
            mark = len(closed)
            try:
                with self.store.transaction():
                    for pid in chunk:
                        rebuild_one(pid)
            except Exception as e:  # noqa: BLE001
                # the chunk rolled back whole, but its deals are already stored, so a later
                # sync would never revisit these positions: retry one by one so a single bad
                # rebuild cannot leave the other 49 trades stale in the journal
                del closed[mark:]
                log.warning("deal-sync chunk for %s rolled back (%s); retrying per position", account_id, e)
                for pid in chunk:
                    try:
                        with self.store.transaction():
                            rebuild_one(pid)
                    except Exception as e2:  # noqa: BLE001
                        del closed[mark:]
                        log.warning("journal rebuild for %s position %s failed: %s", account_id, pid, e2)
                    mark = len(closed)
        # the loss-streak pause and cooldown must hold before the next order, not after the slow
        # MAE/MFE look-ups below
        await self._feed_closes(rt, closed)
        for t in closed:
            pid = t["position_id"]
            if True:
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

    async def _feed_closes(self, rt: "AccountRuntime", trades: list[dict[str, Any]]) -> None:
        """Loss-streak pause and symbol cooldown: replay newly closed trades in close order."""
        if not trades:
            return
        async with self._state_locks[rt.cfg.id]:  # a concurrent refresh can't overwrite the pause it sets
            before = rt.state
            st = before
            for t in sorted(trades, key=lambda x: (x["close_ms"], x["position_id"])):
                st = risk.record_close(st, rt.cfg, t["symbol"], float(t.get("net") or 0.0), int(t["close_ms"]),
                                       int(t["position_id"]))
            if st == before:
                return
            rt.state = st
            self._save_state(rt)
        if st.pause_until_ms > now_ms() and st.pause_until_ms != before.pause_until_ms:
            self._risk_event(rt.cfg.id, "loss streak", "paused",
                             f"{st.loss_streak} losing trades in a row; new orders paused for {rt.cfg.risk.pause_minutes} min")
        self._emit_account(rt)

    # ----- loops ----------------------------------------------------------------------------------
    def kick_manager(self) -> None:
        """Start a trade-management pass unless one is still running (never two at once)."""
        if self._manage_task is None or self._manage_task.done():
            self._manage_task = asyncio.create_task(self.manager.run_once())

    POLL_ACCOUNT_WAIT_S = 5.0  # a poll pass waits this long for a newly started account refresh

    async def _poll_account(self, rt: AccountRuntime) -> None:
        if rt.status == "down" and not rt.worker.alive():
            await self._connect(rt)  # watchdog: restart the terminal worker
            return
        try:
            await self.refresh(rt.cfg.id)
            if rt.fail_since_ms:
                rt.fail_since_ms = 0
                self._back_online(rt)
            self._emit_account(rt)
            await self._refresh_instruments(rt)
        except Exception as e:  # noqa: BLE001
            rt.fail_since_ms = rt.fail_since_ms or now_ms()
            log.debug("refresh %s failed: %s", rt.cfg.id, e)

    async def _poll_once(self) -> None:
        """Refresh every account concurrently: one task per account, so a slow or stuck terminal never
        delays the equity guard of the others. A refresh still running from an earlier pass is left to
        finish (never cancelled: it may be flattening) and not waited for again."""
        async def one(rt: AccountRuntime) -> None:
            acc = rt.cfg.id
            self._disconnect_check(rt)
            prev = self._poll_tasks.get(acc)
            if prev is not None and not prev.done():
                return  # still busy (slow broker): the others go on
            task = asyncio.create_task(self._poll_account(rt), name=f"tt-poll-{acc}")
            self._poll_tasks[acc] = task
            try:
                await asyncio.wait_for(asyncio.shield(task), self.POLL_ACCOUNT_WAIT_S)
            except asyncio.TimeoutError:
                log.info("refresh of %s is slow (> %.0fs); polling the other accounts meanwhile", acc,
                         self.POLL_ACCOUNT_WAIT_S)
            except Exception as e:  # noqa: BLE001 - _poll_account handles its own errors
                log.debug("poll %s: %s", acc, e)

        await asyncio.gather(*(one(rt) for rt in list(self.accounts.values())))

    async def _poll_loop(self) -> None:
        while True:
            try:
                await self._poll_once()
                self.kick_manager()
                keepawake.update(any(rt.positions for rt in self.accounts.values()))  # no Windows sleep while exposed
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - one bad pass must never end polling (equity guard, manager)
                log.exception("poll pass failed; the next pass runs in 0.5 s")
            await asyncio.sleep(0.5)

    TICK_WATCHLIST_BATCH = 8   # watchlist symbols per pass (round-robin, ~1.4s each at 45)
    TICK_QUEUE_SKIP = 16       # shed watchlist ticks when the account pipe is backed up

    async def _tick_loop(self) -> None:
        """Visible-chart symbols tick every pass; watchlist symbols round-robin in
        small batches. The old serial sweep of all ~45 subs saturated the account
        pipe and chart bars queued behind it (blank chart, 2026-12-22 night)."""
        while True:
            subs = list(self._tick_subs)
            chart = [k for k in subs if k in self._chart_subs]
            rest = [k for k in subs if k not in self._chart_subs]
            if rest:
                start = self._tick_rr % len(rest)
                batch = [rest[(start + i) % len(rest)] for i in range(min(self.TICK_WATCHLIST_BATCH, len(rest)))]
                self._tick_rr = start + len(batch)
            else:
                batch = []
            for (acc, sym) in chart + batch:
                rt = self.accounts.get(acc)
                if not rt or rt.status != "connected":
                    continue
                if (acc, sym) not in self._chart_subs and rt.worker.queued_count() > self.TICK_QUEUE_SKIP:
                    continue  # pipe backed up: watchlist yields, chart/trade never wait on it
                try:
                    t: Tick = await self._call(rt, "tick", rt.broker_symbol(sym))
                    self.emit({"type": "tick", "account_id": acc, "symbol": sym, "bid": t.bid, "ask": t.ask,
                               "time_ms": t.time_ms})
                except Exception:  # noqa: BLE001
                    pass
            await asyncio.sleep(0.1 if chart else 0.25)

    async def _alert_bars(self, account_id: str, symbol: str, timeframe: str, limit: int) -> list[dict[str, Any]]:
        return await self.bars(account_id, symbol, timeframe, None, None, limit, priority="bulk")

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
                ok = self.market.calendar_ok()
                self.news = market.lock_events(cal, syms or ["XAUUSD", "EURUSD", "GBPUSD", "USDJPY"]) if ok else None
            except Exception as e:  # noqa: BLE001
                log.warning("calendar loop: %s", e)
            await asyncio.sleep(600)

    # ----- research: backtests and screener ----------------------------------------------------
    async def history(self, account_id: str, symbol: str, timeframe: str, from_ms: int, to_ms: int, max_bars: int = 200_000) -> list[dict[str, Any]]:
        """Bars between two times, fetched backwards in pages of 5000."""
        ds = getattr(self, "datastore", None)  # local market-data store (datastore.py): used when it covers the range
        if ds is not None:
            local = await ds.history(account_id, symbol, timeframe, from_ms, to_ms, max_bars)
            if local is not None:
                return local
        out: list[dict[str, Any]] = []
        end = to_ms
        while len(out) < max_bars:
            raw = await self.bars(account_id, symbol, timeframe, from_ms, end, 5000, priority="bulk")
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
        from . import realism  # variable spread and real-tick fills from the local store
        extra, real = await realism.prepare(self, account_id, symbol, timeframe, spec, bars, bt_minutes(timeframe) * 60_000)
        res = await asyncio.get_running_loop().run_in_executor(
            self._heavy_pool, functools.partial(bt.run, spec, bars, inst, minute, bt_minutes(timeframe) * 60_000, **extra))
        eq = res.equity
        step = max(1, len(eq) // 1500)  # keep the curve light for the UI
        return {
            "symbol": symbol, "timeframe": timeframe, "bars": len(bars), "minute_bars": len(minute or []),
            "metrics": res.metrics(), "trades": [t.as_dict() for t in res.trades][-2000:],
            "equity": [{"time": t, "equity": round(v, 2)} for t, v in eq[::step]] + ([{"time": eq[-1][0], "equity": round(eq[-1][1], 2)}] if eq else []),
            "elapsed_ms": round((time.perf_counter() - t0) * 1000),
            "realism": real, "costs": realism.costs(res, spec, inst),
        }

    async def optimize(self, account_id: str, symbol: str, timeframe: str, strategy: dict[str, Any],
                       spec: "optimize.OptimizeSpec", from_ms: int, to_ms: int) -> dict[str, Any]:
        rt = self.rt(account_id)
        bt.StrategySpec.model_validate(strategy)  # fail fast on the base strategy
        inst = await self.instrument(rt, rt.broker_symbol(symbol))
        t0 = time.perf_counter()
        bars = await self.history(account_id, symbol, timeframe, from_ms, to_ms)
        minute = None
        if strategy.get("magnifier", True) and bt_minutes(timeframe) > 1:
            minute = await self.history(account_id, symbol, "1", from_ms, to_ms + bt_minutes(timeframe) * 60_000, max_bars=600_000)
        fn = optimize.walk_forward if spec.mode == "walk_forward" else optimize.sweep
        out = await asyncio.get_running_loop().run_in_executor(
            self._heavy_pool, functools.partial(fn, strategy, spec, bars, inst, minute, bt_minutes(timeframe) * 60_000))
        out.update({"symbol": symbol, "timeframe": timeframe, "bars": len(bars), "elapsed_ms": round((time.perf_counter() - t0) * 1000)})
        return out

    FANOUT = 4  # analytics read at most this many bar sets at once, so orders never queue behind them

    async def _limited(self, coros: Any) -> list[Any]:
        sem = asyncio.Semaphore(self.FANOUT)

        async def gate(c: Any) -> Any:
            async with sem:
                return await c
        return list(await asyncio.gather(*(gate(c) for c in coros)))

    async def screen(self, account_id: str, symbols: list[str], timeframe: str, condition: Optional[dict[str, Any]] = None) -> list[dict[str, Any]]:
        # Watchlist stats refresh every 30s for ~45 symbols; cache 25s so a second
        # window/panel never doubles the burst on the account pipe.
        cache_key = (account_id, timeframe, tuple(symbols[:200]), str(condition))
        hit = self._screen_cache.get(cache_key)
        if hit and time.monotonic() - hit[0] < 25.0:
            return hit[1]
        async def one(sym: str) -> dict[str, Any]:
            try:
                return market.screen_row(sym, await self.bars(account_id, sym, timeframe, None, None, 300, priority="bulk"), condition)
            except Exception as e:  # noqa: BLE001
                return {"symbol": sym, "error": str(e)}
        rows = list(await self._limited(one(s) for s in symbols[:200]))
        self._screen_cache[cache_key] = (time.monotonic(), rows)
        return rows

    async def technicals(self, account_id: str, symbol: str, timeframe: str) -> dict[str, Any]:
        bars = await self.bars(account_id, symbol, timeframe, None, None, 400, priority="bulk")
        out = technicals.analyse(bars)
        try:
            daily = await self.bars(account_id, symbol, "D", None, None, 5, priority="bulk")
            out["pivots"] = technicals.pivots_from_daily(daily)
        except Exception as e:  # noqa: BLE001 - pivots are optional
            out["pivots"] = None
            log.info("pivots for %s failed: %s", symbol, e)
        out.update({"symbol": symbol, "timeframe": timeframe})
        return out

    async def technicals_mtf(self, account_id: str, symbol: str) -> list[dict[str, Any]]:
        async def one(tf: str) -> dict[str, Any]:
            try:
                r = technicals.rating_only(await self.bars(account_id, symbol, tf, None, None, 300, priority="bulk"))
                return {"timeframe": tf, "rating": r, "label": technicals.label(r)}
            except Exception as e:  # noqa: BLE001
                return {"timeframe": tf, "rating": None, "label": "No data", "error": str(e)}
        return list(await self._limited(one(tf) for tf in technicals.MTF_TIMEFRAMES))

    async def fx_strength(self, account_id: str, timeframe: str = "60", length: int = 200) -> dict[str, Any]:
        """Currency ranking from 28 pairs against their EMA (default 1h EMA 200)."""
        async def vote(pair: str) -> tuple[str, Optional[int]]:
            try:
                return pair, technicals.above_ema(await self.bars(account_id, pair, timeframe, None, None, length + 50, priority="bulk"), length)
            except Exception:  # noqa: BLE001 - a pair the broker does not offer is left out
                return pair, None
        votes = dict(await self._limited(vote(p) for p in technicals.FX_PAIRS))
        return {"timeframe": timeframe, "length": length, "time_ms": now_ms(),
                "pairs_used": sum(v is not None for v in votes.values()), "rows": technicals.fx_strength(votes)}

    async def mtf_trend(self, account_id: str, symbol: str, timeframes: tuple[str, ...] = ("1", "5", "15", "60", "240"),
                        length: int = 200, adx_timeframe: str = "15") -> dict[str, Any]:
        async def one(tf: str) -> tuple[str, Optional[int]]:
            try:
                return tf, technicals.above_ema(await self.bars(account_id, symbol, tf, None, None, length + 50), length)
            except Exception:  # noqa: BLE001
                return tf, None
        per_tf = dict(await self._limited(one(tf) for tf in timeframes))
        try:
            adx = technicals.adx_last(await self.bars(account_id, symbol, adx_timeframe, None, None, 200, priority="bulk"))
        except Exception:  # noqa: BLE001
            adx = None
        out = technicals.mtf_trend(per_tf, adx)
        out.update({"symbol": symbol, "length": length, "adx_timeframe": adx_timeframe, "time_ms": now_ms()})
        return out

    async def instrument_info(self, account_id: str, symbol: str) -> dict[str, Any]:
        rt = self.rt(account_id)
        bsym = rt.broker_symbol(symbol)
        inst = await self.instrument(rt, bsym)
        tick: Tick = await self._call(rt, "tick", bsym)
        info = rt.info
        return {"instrument": inst.model_dump(), "point": inst.point, "pip_size": planner.pip_size(inst),
                "bid": tick.bid, "ask": tick.ask, "time_ms": tick.time_ms,
                "balance": info.balance if info else None, "equity": info.equity if info else None,
                "leverage": info.leverage if info else None, "currency": info.currency if info else "USD"}

    async def plan(self, account_id: str, symbol: str, req: "planner.PlanRequest") -> dict[str, Any]:
        rt = self.rt(account_id)
        inst = await self.instrument(rt, rt.broker_symbol(symbol))
        info = rt.info
        if info is None and req.balance is None:
            raise ValueError("the account is not connected; enter a balance")
        bal = info.balance if info else 0.0
        return planner.plan(req, inst, bal, info.leverage if info else 0, info.currency if info else "USD")

    async def level_price(self, account_id: str, symbol: str, side: Side, entry: float, kind: str, value: float,
                          volume: float, role: str) -> float:
        rt = self.rt(account_id)
        inst = await self.instrument(rt, rt.broker_symbol(symbol))
        equity = rt.info.equity if rt.info else 0.0
        return planner.price_from_offset(inst, side, entry, kind, value, volume, equity, role)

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
    return latency.percentile(xs, q)


def new_client_order_id() -> str:
    return f"tt-{uuid.uuid4().hex[:20]}"


def dumps(obj: Any) -> str:
    return json.dumps(obj, default=str)


def bt_minutes(timeframe: str) -> int:
    from .brokers.base import TIMEFRAME_MINUTES, normalize_timeframe

    return TIMEFRAME_MINUTES.get(normalize_timeframe(timeframe), 1)
