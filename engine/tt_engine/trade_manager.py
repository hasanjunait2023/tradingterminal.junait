"""Trade management after the order is sent: auto break-even, trailing stops, partial take-profit
ladders and OCO pairs of pending orders.

Safety rules, all enforced here and tested:
- A rule only ever TIGHTENS the stop loss: it never widens it and never removes it. The broker-side
  hard SL always stays, so a position stays protected when the PC, the engine or the network stops
  (this management runs on the PC, like MT5's own trailing stop).
- Every change goes through Engine.modify (tighten_only) or Engine.close / Engine.cancel, so the risk
  engine's checks and the audit trail apply exactly as for a manual click.
- Rules and progress live in SQLite (managed_positions, oco_pairs), so a restart resumes them, and a
  partial close is recorded before it is sent and confirmed by the position's volume afterwards, so a
  crash or restart never closes the same level twice.
- A broker that rejects a change gets exponential back-off and, after repeated failures, that action
  is switched off for the position with a notification; the manager never loops on a rejection.
- One pass at a time: run_once() returns at once while another pass is still running.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
import uuid
from typing import TYPE_CHECKING, Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .db import now_ms
from .models import Position, Side
from .planner import pip_size
from .sizing import round_volume_down

if TYPE_CHECKING:  # pragma: no cover
    from .engine import AccountRuntime, Engine

log = logging.getLogger("tt.manage")
FINITE = ConfigDict(allow_inf_nan=False, extra="forbid")

SCHEMA = """
CREATE TABLE IF NOT EXISTS managed_positions (
  account_id TEXT NOT NULL,
  ticket INTEGER NOT NULL,
  rules TEXT NOT NULL,
  state TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL,
  PRIMARY KEY (account_id, ticket)
);
CREATE TABLE IF NOT EXISTS oco_pairs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  ticket_a INTEGER NOT NULL,
  ticket_b INTEGER NOT NULL,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  created_ms INTEGER NOT NULL,
  resolved_ms INTEGER
);
CREATE TABLE IF NOT EXISTS manage_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  ticket INTEGER NOT NULL,
  time_ms INTEGER NOT NULL,
  action TEXT NOT NULL,
  ok INTEGER NOT NULL,
  detail TEXT
);
"""

DEFAULTS_KEY = "manage.defaults"
MAX_FAILS = 6  # consecutive broker rejections of one action before it is switched off for the position
BACKOFF_BASE_MS = 5_000
BACKOFF_MAX_MS = 300_000
STALE_TICK_MS = 30_000
PENDING_PARTIAL_WAIT_MS = 5_000  # a close sent with no reply yet (crash): wait this long before looking deeper
# A partial close whose outcome is unknown (the call raised, or a crash after it was recorded) is never
# cleared on elapsed time alone: only the position's volume dropping, or, after this long, the deal history
# showing no close deal for the ticket, settles it. Otherwise the same level (the last one closes the whole
# position) could be fired twice.
PENDING_UNKNOWN_SETTLE_MS = 60_000
BAR_CACHE_MS = 10_000


# ----- rules ----------------------------------------------------------------------------------------------
class BreakEven(BaseModel):
    model_config = FINITE
    trigger_r: Optional[float] = Field(None, gt=0, le=100, description="move the SL once profit is this many R")
    trigger_pips: Optional[float] = Field(None, gt=0, le=1_000_000)
    offset_pips: float = Field(0.0, ge=0, le=1_000_000, description="SL this far past the entry, on the profit side")

    @model_validator(mode="after")
    def _one(self) -> "BreakEven":
        if (self.trigger_r is None) == (self.trigger_pips is None):
            raise ValueError("break-even needs exactly one trigger: trigger_r or trigger_pips")
        return self


class Trailing(BaseModel):
    model_config = FINITE
    mode: Literal["pips", "atr", "swing"]
    distance_pips: Optional[float] = Field(None, gt=0, le=1_000_000)  # mode pips
    atr_mult: float = Field(2.0, gt=0, le=50)  # mode atr
    atr_period: int = Field(14, ge=2, le=500)
    timeframe: str = Field("15", min_length=1, max_length=8)  # bars for atr and swing
    swing_bars: int = Field(5, ge=2, le=500)  # mode swing: lowest low / highest high of N closed bars
    buffer_pips: float = Field(0.0, ge=0, le=1_000_000)  # mode swing: below the low / above the high
    start_r: Optional[float] = Field(None, ge=0, le=100, description="trail only once profit is this many R")
    start_pips: Optional[float] = Field(None, ge=0, le=1_000_000)
    step_pips: float = Field(1.0, ge=0, le=1_000_000, description="send a modify only for at least this much tightening")

    @model_validator(mode="after")
    def _check(self) -> "Trailing":
        if self.mode == "pips" and self.distance_pips is None:
            raise ValueError("trailing by pips needs distance_pips")
        if self.start_r is not None and self.start_pips is not None:
            raise ValueError("give start_r or start_pips, not both")
        return self


class TakeProfitLevel(BaseModel):
    model_config = FINITE
    price: Optional[float] = Field(None, gt=0)
    r: Optional[float] = Field(None, gt=0, le=100)
    percent: float = Field(gt=0, le=100, description="share of the position's volume when the rules were set")

    @model_validator(mode="after")
    def _one(self) -> "TakeProfitLevel":
        if (self.price is None) == (self.r is None):
            raise ValueError("a take-profit level needs exactly one of price or r")
        return self


class ManageRules(BaseModel):
    model_config = FINITE
    break_even: Optional[BreakEven] = None
    trailing: Optional[Trailing] = None
    take_profits: list[TakeProfitLevel] = Field(default_factory=list, max_length=5)
    sl_to_be_after_tp1: bool = False
    risk_pips: Optional[float] = Field(None, gt=0, le=1_000_000,
                                       description="size of 1 R in pips; default: entry to the stop loss when set")

    @model_validator(mode="after")
    def _check(self) -> "ManageRules":
        if not (self.break_even or self.trailing or self.take_profits or self.sl_to_be_after_tp1):
            raise ValueError("no rule given")
        if sum(t.percent for t in self.take_profits) > 100 + 1e-9:
            raise ValueError("take-profit levels add up to more than 100% of the position")
        return self

    def uses_r(self) -> bool:
        return bool((self.break_even and self.break_even.trigger_r is not None)
                    or (self.trailing and self.trailing.start_r is not None)
                    or any(t.r is not None for t in self.take_profits))


class ManageState(BaseModel):
    symbol: str
    side: Side
    entry: float
    initial_sl: Optional[float] = None
    risk_dist: Optional[float] = None  # 1 R in price units
    pip: float
    original_volume: float
    be_done: bool = False
    tps_done: list[int] = Field(default_factory=list)
    tp_pending: Optional[dict[str, Any]] = None  # {"index", "volume_before", "t", "unknown"?} while in flight
    tp_attempt: dict[str, int] = Field(default_factory=dict)  # per level: closes proven not executed (new key)
    fails: dict[str, int] = Field(default_factory=dict)  # per action: "sl", "tp"
    backoff_until_ms: dict[str, int] = Field(default_factory=dict)
    disabled: list[str] = Field(default_factory=list)
    last_error: str = ""
    last_sl: Optional[float] = None


class OcoBody(BaseModel):
    model_config = FINITE
    account: str
    ticket_a: int
    ticket_b: int


# ----- helpers ----------------------------------------------------------------------------------------------
def atr(bars: list[dict[str, Any]], period: int) -> Optional[float]:
    """Wilder's average true range of the given (closed) bars."""
    if len(bars) < period + 1:
        return None
    trs = []
    for prev, b in zip(bars, bars[1:]):
        trs.append(max(b["high"] - b["low"], abs(b["high"] - prev["close"]), abs(b["low"] - prev["close"])))
    a = sum(trs[:period]) / period
    for tr in trs[period:]:
        a = (a * (period - 1) + tr) / period
    return a


def tighter(side: Side, new: float, old: Optional[float], eps: float) -> bool:
    """True when `new` protects more than `old` (no SL counts as the loosest)."""
    return old is None or (new - old) * side.sign > eps


def _round_price(x: float, tick: float, digits: int) -> float:
    return round(round(x / tick) * tick, digits)


class TradeManager:
    def __init__(self, engine: "Engine") -> None:
        self.engine = engine
        self.store = engine.store
        self.store.executescript(SCHEMA)
        self._lock = asyncio.Lock()
        self._bars: dict[tuple[str, str, str], tuple[int, list[dict[str, Any]]]] = {}
        self.passes = 0

    # ----- rules CRUD -------------------------------------------------------------------------------------
    def _row(self, account_id: str, ticket: int) -> Optional[dict[str, Any]]:
        return self.store.one("SELECT * FROM managed_positions WHERE account_id=? AND ticket=?", (account_id, ticket))

    def _save(self, account_id: str, ticket: int, rules: ManageRules, st: ManageState, active: bool = True,
              note: str = "") -> None:
        t = now_ms()
        self.store.execute(
            "INSERT INTO managed_positions(account_id,ticket,rules,state,active,note,created_ms,updated_ms) "
            "VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account_id,ticket) DO UPDATE SET rules=excluded.rules, "
            "state=excluded.state, active=excluded.active, note=excluded.note, updated_ms=excluded.updated_ms",
            (account_id, ticket, rules.model_dump_json(), st.model_dump_json(), 1 if active else 0, note, t, t))

    def _save_state(self, account_id: str, ticket: int, st: ManageState) -> None:
        self.store.execute("UPDATE managed_positions SET state=?, updated_ms=? WHERE account_id=? AND ticket=?",
                           (st.model_dump_json(), now_ms(), account_id, ticket))

    def _deactivate(self, account_id: str, ticket: int, note: str) -> None:
        self.store.execute("UPDATE managed_positions SET active=0, note=?, updated_ms=? WHERE account_id=? AND ticket=?",
                           (note, now_ms(), account_id, ticket))

    def _log(self, account_id: str, ticket: int, action: str, ok: bool, detail: str) -> None:
        self.store.execute("INSERT INTO manage_log(account_id,ticket,time_ms,action,ok,detail) VALUES(?,?,?,?,?,?)",
                           (account_id, ticket, now_ms(), action, 1 if ok else 0, detail[:500]))
        self.engine.emit({"type": "manage", "account_id": account_id, "ticket": ticket, "action": action, "ok": ok,
                          "detail": detail})

    def _view(self, row: dict[str, Any]) -> dict[str, Any]:
        logs = self.store.query("SELECT time_ms, action, ok, detail FROM manage_log WHERE account_id=? AND ticket=? "
                                "ORDER BY id DESC LIMIT 20", (row["account_id"], row["ticket"]))
        return {"account_id": row["account_id"], "ticket": row["ticket"], "active": bool(row["active"]),
                "note": row["note"], "rules": json.loads(row["rules"]), "state": json.loads(row["state"]),
                "updated_ms": row["updated_ms"], "log": logs}

    def get(self, account_id: str, ticket: int) -> Optional[dict[str, Any]]:
        row = self._row(account_id, ticket)
        return self._view(row) if row else None

    def list_active(self) -> list[dict[str, Any]]:
        return [self._view(r) for r in self.store.query(
            "SELECT * FROM managed_positions WHERE active=1 ORDER BY account_id, ticket")]

    async def remove(self, account_id: str, ticket: int) -> bool:
        async with self._lock:  # never while a pass is acting on this position
            return self._remove_unlocked(account_id, ticket)

    def _remove_unlocked(self, account_id: str, ticket: int) -> bool:
        if not self._row(account_id, ticket):
            return False
        self._deactivate(account_id, ticket, "removed by user")
        self._log(account_id, ticket, "rules_removed", True, "management stopped; the broker stop loss stays")
        return True

    async def set_rules(self, account_id: str, ticket: int, rules: ManageRules) -> dict[str, Any]:
        """Attach (or replace) rules on an open position. Raises ValueError with a plain reason.
        Waits for a running pass, so a pass can never act on rules that are being replaced."""
        async with self._lock:
            return await self._set_rules_unlocked(account_id, ticket, rules)

    async def _set_rules_unlocked(self, account_id: str, ticket: int, rules: ManageRules) -> dict[str, Any]:
        """set_rules without the lock: only for callers that already hold it (the pass's defaults)."""
        rt = await self.engine.refresh(account_id)
        pos = next((p for p in rt.positions if p.ticket == ticket), None)
        if pos is None:
            raise ValueError("no such open position")
        inst = await self.engine.instrument(rt, pos.symbol)
        pip = pip_size(inst)
        prev_row = self._row(account_id, ticket)
        prev = ManageState.model_validate_json(prev_row["state"]) if prev_row else None
        prev_rules = ManageRules.model_validate_json(prev_row["rules"]) if prev_row else None
        if rules.risk_pips is not None:
            risk_dist: Optional[float] = rules.risk_pips * pip
            init_sl = prev.initial_sl if prev else pos.sl
        elif prev and prev.risk_dist:
            risk_dist, init_sl = prev.risk_dist, prev.initial_sl
        elif pos.sl is not None and abs(pos.open_price - pos.sl) > inst.point / 2 and (pos.open_price - pos.sl) * pos.side.sign > 0:
            risk_dist, init_sl = abs(pos.open_price - pos.sl), pos.sl
        else:
            risk_dist, init_sl = None, pos.sl
        if rules.uses_r() and not risk_dist:
            raise ValueError("R-based rules need 1 R: the stop loss is missing or already at break-even; give risk_pips")
        for t in rules.take_profits:
            if t.price is not None and (t.price - pos.open_price) * pos.side.sign <= 0:
                raise ValueError(f"take-profit price {t.price:g} is not on the profit side of the entry")
        st = ManageState(symbol=pos.symbol, side=pos.side, entry=pos.open_price, initial_sl=init_sl, risk_dist=risk_dist,
                         pip=pip, original_volume=pos.volume, last_sl=pos.sl)
        if prev and prev_rules is not None:
            if prev_rules.take_profits == rules.take_profits:  # same ladder: keep its progress and base volume
                st.tps_done, st.tp_pending, st.original_volume = prev.tps_done, prev.tp_pending, prev.original_volume
                st.tp_attempt = prev.tp_attempt
            elif prev.tp_pending:
                raise ValueError("a partial close is still being confirmed; try again in a few seconds")
            st.be_done = prev.be_done and prev_rules.break_even == rules.break_even
        self._save(account_id, ticket, rules, st)
        self._log(account_id, ticket, "rules_set", True, rules.model_dump_json(exclude_none=True))
        return self.get(account_id, ticket) or {}

    # ----- defaults -----------------------------------------------------------------------------------------
    def get_defaults(self, account_id: str) -> Optional[dict[str, Any]]:
        return (self.store.kv_get(DEFAULTS_KEY, {}) or {}).get(account_id)

    def set_defaults(self, account_id: str, rules: Optional[ManageRules]) -> Optional[dict[str, Any]]:
        """Default rules attach to positions opened on this account from now on (never to older ones)."""
        all_d = dict(self.store.kv_get(DEFAULTS_KEY, {}) or {})
        if rules is None:
            all_d.pop(account_id, None)
        else:
            all_d[account_id] = {"rules": rules.model_dump(), "since_ms": now_ms()}
        self.store.kv_set(DEFAULTS_KEY, all_d)
        return all_d.get(account_id)

    # ----- OCO ----------------------------------------------------------------------------------------------
    async def add_oco(self, account_id: str, ticket_a: int, ticket_b: int) -> dict[str, Any]:
        if ticket_a == ticket_b:
            raise ValueError("an OCO pair needs two different orders")
        rt = await self.engine.refresh(account_id)
        pend = {o.ticket for o in rt.pendings}
        missing = [t for t in (ticket_a, ticket_b) if t not in pend]
        if missing:
            raise ValueError(f"not a pending order on this account: {missing}")
        busy = self.store.one("SELECT id FROM oco_pairs WHERE account_id=? AND status='active' AND "
                              "(ticket_a IN (?,?) OR ticket_b IN (?,?))", (account_id, ticket_a, ticket_b, ticket_a, ticket_b))
        if busy:
            raise ValueError(f"one of these orders is already in OCO pair {busy['id']}")
        oid = "oco-" + uuid.uuid4().hex[:10]
        self.store.execute("INSERT INTO oco_pairs(id,account_id,ticket_a,ticket_b,status,detail,created_ms) "
                           "VALUES(?,?,?,?, 'active', '{}', ?)", (oid, account_id, ticket_a, ticket_b, now_ms()))
        self._log(account_id, ticket_a, "oco_set", True, f"{oid}: with {ticket_b}")
        return self.oco(oid) or {}

    def oco(self, oid: str) -> Optional[dict[str, Any]]:
        r = self.store.one("SELECT * FROM oco_pairs WHERE id=?", (oid,))
        if r:
            r["detail"] = json.loads(r["detail"] or "{}")
        return r

    def list_oco(self, active_only: bool = True) -> list[dict[str, Any]]:
        rows = self.store.query("SELECT * FROM oco_pairs" + (" WHERE status='active'" if active_only else "")
                                + " ORDER BY created_ms DESC LIMIT 200")
        for r in rows:
            r["detail"] = json.loads(r["detail"] or "{}")
        return rows

    def remove_oco(self, oid: str) -> bool:
        cur = self.store.execute("UPDATE oco_pairs SET status='removed', resolved_ms=? WHERE id=? AND status='active'",
                                 (now_ms(), oid))
        return bool(cur.rowcount)

    async def _run_oco(self, rt: "AccountRuntime") -> None:
        acc = rt.cfg.id
        for pair in self.store.query("SELECT * FROM oco_pairs WHERE account_id=? AND status='active'", (acc,)):
            pend = {o.ticket for o in rt.pendings}
            a_in, b_in = pair["ticket_a"] in pend, pair["ticket_b"] in pend
            if a_in and b_in:
                continue
            detail = json.loads(pair["detail"] or "{}")
            if not a_in and not b_in:
                self._resolve_oco(pair["id"], "both_gone", detail)
                self._log(acc, pair["ticket_a"], "oco_both_gone", False,
                          f"{pair['id']}: both orders left the book in the same pass; check for two positions")
                self.engine.notifier.notify("manage", f"{acc}:oco:{pair['id']}",
                                            f"OCO {pair['id']}: both orders {pair['ticket_a']} and {pair['ticket_b']} "
                                            "filled or were removed at once; check open positions", acc, "critical")
                continue
            gone, twin = (pair["ticket_a"], pair["ticket_b"]) if not a_in else (pair["ticket_b"], pair["ticket_a"])
            if now_ms() < int(detail.get("retry_at_ms", 0)):
                continue
            try:
                res = await self.engine.cancel(acc, twin)
            except Exception as e:  # noqa: BLE001
                res = {"ok": False, "message": str(e)}
            if res.get("ok"):
                self._resolve_oco(pair["id"], "done", {**detail, "triggered": gone, "cancelled": twin})
                self._log(acc, twin, "oco_cancel", True, f"{pair['id']}: {gone} left the book, cancelled {twin}")
                continue
            still = any(o.ticket == twin for o in rt.pendings)
            n = int(detail.get("attempts", 0)) + 1
            detail.update(attempts=n, last_error=str(res.get("message", ""))[:200],
                          retry_at_ms=now_ms() + min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1)))
            if not still or n >= 3:
                self._resolve_oco(pair["id"], "cancel_failed", detail)
                self.engine.notifier.notify("manage", f"{acc}:oco:{pair['id']}",
                                            f"OCO {pair['id']}: could not cancel order {twin} after {gone} left the book "
                                            f"({detail['last_error']}); check it by hand", acc, "critical")
            else:
                self.store.execute("UPDATE oco_pairs SET detail=? WHERE id=?", (json.dumps(detail), pair["id"]))
            self._log(acc, twin, "oco_cancel", False, f"{pair['id']}: {detail['last_error']}")

    def _resolve_oco(self, oid: str, status: str, detail: dict[str, Any]) -> None:
        self.store.execute("UPDATE oco_pairs SET status=?, detail=?, resolved_ms=? WHERE id=?",
                           (status, json.dumps(detail), now_ms(), oid))

    # ----- the pass -------------------------------------------------------------------------------------------
    async def run_once(self) -> bool:
        """One management pass over every connected account. False when a pass was already running."""
        if self._lock.locked():
            return False
        async with self._lock:
            self.passes += 1
            for rt in list(self.engine.accounts.values()):
                if rt.status != "connected" or rt.info is None:
                    continue
                try:
                    await self._run_account(rt)
                except Exception as e:  # noqa: BLE001 - one account's trouble must not stop the others
                    log.warning("trade manager pass for %s failed: %s", rt.cfg.id, e)
        return True

    async def _run_account(self, rt: "AccountRuntime") -> None:
        acc = rt.cfg.id
        await self._run_oco(rt)
        from . import brackets  # named bracket templates: attach their rules to orders that filled
        # attaching new rules (a bracket, the defaults) must never stop the rules already running: a broker error
        # there is logged and retried next pass, and the stops / partials below still run this pass
        for step, run in (("bracket attach", lambda: brackets.attach_pass(self, rt)),
                          ("default rules", lambda: self._apply_defaults(rt))):
            try:
                await run()
            except Exception as e:  # noqa: BLE001
                log.warning("%s on %s failed (retried next pass): %s", step, acc, e)
        rows = self.store.query("SELECT * FROM managed_positions WHERE account_id=? AND active=1", (acc,))
        if not rows:
            return
        by_ticket = {p.ticket: p for p in rt.positions}
        for row in rows:
            pos = by_ticket.get(row["ticket"])
            if pos is None:
                self._deactivate(acc, row["ticket"], "position closed")
                self._log(acc, row["ticket"], "closed", True, "position no longer open; management ended")
                continue
            try:
                await self._manage(rt, ManageRules.model_validate_json(row["rules"]),
                                   ManageState.model_validate_json(row["state"]), pos)
            except Exception as e:  # noqa: BLE001
                log.warning("managing %s/%s failed: %s", acc, row["ticket"], e)

    async def _apply_defaults(self, rt: "AccountRuntime") -> None:
        d = self.get_defaults(rt.cfg.id)
        if not d:
            return
        since = int(d.get("since_ms", 0))
        from . import brackets
        mine = brackets.service(self.engine).expected_positions(rt.cfg.id)  # a bracket template attaches these
        for p in rt.positions:
            if p.open_time_ms < since or self._row(rt.cfg.id, p.ticket) or p.ticket in mine:
                continue
            try:
                await self._set_rules_unlocked(rt.cfg.id, p.ticket, ManageRules.model_validate(d["rules"]))  # pass holds the lock
            except ValueError as e:
                # keep a record so it is not retried every pass, but inactive
                st = ManageState(symbol=p.symbol, side=p.side, entry=p.open_price, pip=1.0, original_volume=p.volume)
                self._save(rt.cfg.id, p.ticket, ManageRules.model_validate(d["rules"]), st, active=False,
                           note=f"default rules not applied: {e}")
                self._log(rt.cfg.id, p.ticket, "defaults", False, str(e))

    @staticmethod
    def close_key(acc: str, ticket: int, idx: int, st: ManageState) -> str:
        """Stable idempotency key of one take-profit level's close: a re-send after an unknown outcome is never
        executed twice by a broker that honours keys (Exness). A new attempt number only once the history
        proved the earlier close did not happen."""
        n = st.tp_attempt.get(str(idx), 0)
        return f"tt-tp-{acc}-{ticket}-{idx}" + (f"-r{n}" if n else "")

    async def _close_deal_seen(self, rt: "AccountRuntime", ticket: int, since_ms: int) -> Optional[bool]:
        """True when the deal history holds a closing deal of this position since since_ms - 60 s,
        False when it holds none, None when the history could not be read."""
        try:
            deals = await self.engine._call(rt, "deals", since_ms - 60_000, now_ms() + 60_000)
        except Exception as e:  # noqa: BLE001
            log.info("deal history for %s/%s not readable: %s", rt.cfg.id, ticket, e)
            return None
        return any(int(d.position_id) == int(ticket) and d.entry in ("out", "inout") for d in deals)

    def _backoff(self, acc: str, ticket: int, st: ManageState, action: str, msg: str) -> None:
        n = st.fails.get(action, 0) + 1
        st.fails[action] = n
        st.last_error = msg[:300]
        st.backoff_until_ms[action] = now_ms() + min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1))
        if n >= MAX_FAILS and action not in st.disabled:
            st.disabled.append(action)
            self.engine.notifier.notify(
                "manage", f"{acc}:manage:{ticket}:{action}",
                f"trade manager stopped {'stop-loss moves' if action == 'sl' else 'partial closes'} on {st.symbol} "
                f"#{ticket} after {n} broker rejections: {msg[:120]}. The broker stop loss stays.", acc, "warning")

    def _ok(self, st: ManageState, action: str) -> None:
        st.fails.pop(action, None)
        st.backoff_until_ms.pop(action, None)

    async def _closed_bars(self, rt: "AccountRuntime", symbol: str, tf: str, n: int) -> list[dict[str, Any]]:
        key = (rt.cfg.id, symbol, tf)
        hit = self._bars.get(key)
        t = now_ms()
        if hit is None or t - hit[0] > BAR_CACHE_MS or len(hit[1]) < n:
            bars = await self.engine.bars(rt.cfg.id, rt.canonical(symbol), tf, None, None, n + 2)
            self._bars[key] = (t, bars)
            hit = self._bars[key]
        return hit[1][:-1][-n:]  # the last bar is still forming

    async def _manage(self, rt: "AccountRuntime", rules: ManageRules, st: ManageState, pos: Position) -> None:
        acc, ticket, sign = rt.cfg.id, pos.ticket, pos.side.sign
        t = now_ms()
        inst = await self.engine.instrument(rt, pos.symbol)
        tick = await self.engine._call(rt, "tick", pos.symbol)
        if tick.time_ms and t - tick.time_ms > STALE_TICK_MS:
            return  # market closed or terminal frozen: never act on an old price
        exit_px = tick.bid if pos.side is Side.BUY else tick.ask
        profit = (exit_px - st.entry) * sign
        eps = inst.point / 2

        # 1. a partial close that was sent but not yet confirmed (crash, timeout, restart, unknown outcome).
        # Never cleared on elapsed time alone: the volume drop confirms it, or after PENDING_UNKNOWN_SETTLE_MS
        # the deal history decides (a close deal for the ticket: done; none: it did not happen, retry).
        # While it waits, no take-profit fires; stop-loss tightening (step 3) goes on.
        tp_blocked = False
        if st.tp_pending:
            p = st.tp_pending
            idx_p = int(p["index"])
            if pos.volume < float(p["volume_before"]) - 1e-9:
                st.tps_done = sorted(set(st.tps_done) | {idx_p})
                st.tp_pending = None
                self._save_state(acc, ticket, st)
                self._log(acc, ticket, "partial_confirmed", True, f"level {idx_p + 1} confirmed by volume")
            elif t - int(p["t"]) < PENDING_UNKNOWN_SETTLE_MS:
                tp_blocked = True
            else:
                verdict = await self._close_deal_seen(rt, ticket, int(p["t"]))
                if verdict is None:
                    tp_blocked = True  # history not readable now: keep waiting, never guess
                elif verdict:
                    st.tps_done = sorted(set(st.tps_done) | {idx_p})
                    self._log(acc, ticket, "partial_confirmed", True,
                              f"level {idx_p + 1} confirmed by a close deal in the history")
                else:
                    st.tp_attempt[str(idx_p)] = st.tp_attempt.get(str(idx_p), 0) + 1  # a fresh key for the retry
                    self._log(acc, ticket, "partial_not_executed", True,
                              f"level {idx_p + 1}: no close deal {PENDING_UNKNOWN_SETTLE_MS // 1000}s later; may retry")
                if verdict is not None:
                    st.tp_pending = None
                    self._save_state(acc, ticket, st)
                if verdict:
                    return

        # 2. take-profit ladder: one partial per pass, then re-read the position
        if rules.take_profits and not tp_blocked and "tp" not in st.disabled and t >= st.backoff_until_ms.get("tp", 0):
            for idx, lvl in enumerate(rules.take_profits):
                if idx in st.tps_done:
                    continue
                target = lvl.price if lvl.price is not None else st.entry + sign * float(lvl.r) * float(st.risk_dist or 0)
                if (exit_px - target) * sign < 0:
                    continue
                vol: Optional[float] = round_volume_down(inst, st.original_volume * lvl.percent / 100.0)
                assert vol is not None
                # A slice below the minimum lot must not be rounded up: that closes more than the level asked.
                if vol + 1e-9 < inst.min_lot:
                    st.tps_done = sorted(set(st.tps_done) | {idx})
                    self._save_state(acc, ticket, st)
                    self._log(acc, ticket, "partial", True,
                              f"level {idx + 1}: {lvl.percent:g}% of {st.original_volume:g} is below the minimum lot "
                              f"{inst.min_lot:g}; this level is skipped and the rest stays open")
                    continue
                last_level = len(st.tps_done) + 1 == len(rules.take_profits) and \
                    sum(x.percent for x in rules.take_profits) >= 100 - 1e-9
                if last_level or vol >= pos.volume - 1e-9 or pos.volume - vol < inst.min_lot - 1e-9:
                    vol = None  # close the rest
                st.tp_pending = {"index": idx, "volume_before": pos.volume, "t": t}
                self._save_state(acc, ticket, st)  # recorded before sending: a restart can never repeat it
                try:
                    res = await self.engine.close(acc, ticket, vol, idempotency_key=self.close_key(acc, ticket, idx, st))
                except Exception as e:  # noqa: BLE001 - outcome unknown: kept pending until the broker settles it
                    st.tp_pending = {**st.tp_pending, "t": now_ms(), "unknown": True}  # the wait starts after the call
                    self._backoff(acc, ticket, st, "tp", str(e))
                    self._save_state(acc, ticket, st)
                    self._log(acc, ticket, "partial", False, f"level {idx + 1}: outcome unknown ({e})")
                    return
                if res.get("ok"):
                    st.tps_done = sorted(set(st.tps_done) | {idx})
                    st.tp_pending = None
                    self._ok(st, "tp")
                    self._log(acc, ticket, "partial", True,
                              f"level {idx + 1} at {exit_px:g}: closed {vol if vol is not None else 'the rest'}")
                else:
                    st.tp_pending = None
                    self._backoff(acc, ticket, st, "tp", str(res.get("message", "rejected")))
                    self._log(acc, ticket, "partial", False, f"level {idx + 1}: {res.get('message', 'rejected')}")
                self._save_state(acc, ticket, st)
                return

        # 3. stop-loss candidates: break-even and trailing, the most protective wins
        if "sl" in st.disabled or t < st.backoff_until_ms.get("sl", 0):
            return
        r = st.risk_dist or 0.0
        offset = (rules.break_even.offset_pips if rules.break_even else 0.0) * st.pip
        be_level = st.entry + sign * offset
        be_due = False
        if not st.be_done:
            if rules.break_even:
                be = rules.break_even
                be_due = (be.trigger_r is not None and r > 0 and profit >= be.trigger_r * r - eps) or \
                         (be.trigger_pips is not None and profit >= be.trigger_pips * st.pip - eps)
            if rules.sl_to_be_after_tp1 and st.tps_done:
                be_due = True
            if be_due and not tighter(pos.side, be_level, pos.sl, eps):
                st.be_done = True  # the stop is already at or past break-even
                self._save_state(acc, ticket, st)
                be_due = False
        cands: list[tuple[str, float]] = []
        if be_due:
            cands.append(("break_even", be_level))
        trail_level = await self._trail_level(rt, rules, st, pos, exit_px, profit, eps)
        if trail_level is not None:
            cands.append(("trail", trail_level))
        if not cands:
            return
        kind, want = max(cands, key=lambda c: c[1] * sign)
        min_dist = max(inst.stops_level_points * inst.point, inst.point)
        legal = exit_px - sign * min_dist
        if (want - legal) * sign > 0:
            want = legal  # never through the market: as tight as the broker allows
        want = _round_price(want, inst.tick_size, inst.digits)
        if (want - legal) * sign > eps:  # rounding pushed it past the legal line
            want = _round_price(want - sign * inst.tick_size, inst.tick_size, inst.digits)
        if not tighter(pos.side, want, pos.sl, eps):
            return
        if kind == "trail" and not be_due and rules.trailing and pos.sl is not None and \
                (want - pos.sl) * sign < rules.trailing.step_pips * st.pip - eps:
            return  # too small a step to bother the broker
        try:
            res = await self.engine.modify(acc, ticket, sl=want, tp="keep", tighten_only=True)
        except Exception as e:  # noqa: BLE001
            res = {"ok": False, "message": str(e)}
        if res.get("ok"):
            self._ok(st, "sl")
            st.last_sl = want
            if be_due and (want - be_level) * sign >= -eps:
                st.be_done = True
            self._log(acc, ticket, kind, True, f"stop loss {pos.sl if pos.sl is not None else 'none'} -> {want:g}")
        else:
            self._backoff(acc, ticket, st, "sl", str(res.get("message", "rejected")))
            self._log(acc, ticket, kind, False, f"stop loss -> {want:g} refused: {res.get('message', 'rejected')}")
        self._save_state(acc, ticket, st)

    async def _trail_level(self, rt: "AccountRuntime", rules: ManageRules, st: ManageState, pos: Position,
                           exit_px: float, profit: float, eps: float) -> Optional[float]:
        tr = rules.trailing
        if tr is None:
            return None
        r = st.risk_dist or 0.0
        if tr.start_r is not None and not (r > 0 and profit >= tr.start_r * r - eps):
            return None
        if tr.start_pips is not None and profit < tr.start_pips * st.pip - eps:
            return None
        sign = pos.side.sign
        if tr.mode == "pips":
            return exit_px - sign * float(tr.distance_pips) * st.pip
        if tr.mode == "atr":
            bars = await self._closed_bars(rt, pos.symbol, tr.timeframe, tr.atr_period * 3 + 1)
            a = atr(bars, tr.atr_period)
            if a is None or not math.isfinite(a) or a <= 0:
                return None
            return exit_px - sign * tr.atr_mult * a
        bars = await self._closed_bars(rt, pos.symbol, tr.timeframe, tr.swing_bars)
        if len(bars) < tr.swing_bars:
            return None
        if pos.side is Side.BUY:
            return min(b["low"] for b in bars) - tr.buffer_pips * st.pip
        return max(b["high"] for b in bars) + tr.buffer_pips * st.pip
