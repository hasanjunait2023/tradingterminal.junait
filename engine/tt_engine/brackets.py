"""Named bracket templates (NinjaTrader ATM-style): a stop-loss distance (pips or an ATR multiple), a take-profit
ladder of up to 5 targets, break-even and trailing. Picked on the order ticket, the one-click strip and the hotkeys;
"none" keeps today's behaviour.

Money-safety rules, enforced here and tested (tests/test_brackets.py):
- A template always has a stop loss; a stored template without one (an old or hand-edited row) is refused, and an
  order that names a template is refused unless it carries its own stop loss (the risk engine refuses it anyway).
- The template never sizes the order: the ticket still sizes by risk % (one-click and hotkeys by their lots), and
  every order goes through risk.check_order as before. The template only gives the SL distance and the rules.
- On fill the trade manager attaches the template's rules (tighten-only stops, partial closes with stable
  idempotency keys, recorded before they are sent): the same machinery as rules set by hand.
- The template is copied into the order's link when the order is sent: editing or deleting it later never changes
  an order already sent. The link is recorded BEFORE the order goes to the broker, so a crash or an unknown outcome
  can never lose it; the trade manager settles it from the orders table.
- Template create / change / delete are PC only (remote.py ALWAYS_BLOCKED and the X-TT-Remote check here).
"""
from __future__ import annotations

import json
import logging
import math
import uuid
from typing import TYPE_CHECKING, Any, Literal, Optional

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from .db import now_ms
from .models import OrderRequest, OrderResult, Side
from .planner import pip_size
from .trade_manager import BreakEven, ManageRules, TakeProfitLevel, Trailing, atr

if TYPE_CHECKING:  # pragma: no cover
    from .engine import AccountRuntime, Engine
    from .trade_manager import TradeManager

log = logging.getLogger("tt.brackets")
STRICT = ConfigDict(allow_inf_nan=False, extra="forbid")

SCHEMA = """
CREATE TABLE IF NOT EXISTS bracket_templates (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bracket_links (
  client_order_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  template TEXT NOT NULL,
  order_type TEXT NOT NULL,
  order_ticket INTEGER,
  position_ticket INTEGER,
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS bracket_links_open ON bracket_links(account_id, status);
"""

MAX_TEMPLATES = 50
GONE_GRACE_MS = 120_000  # a pending order that left the book with no position found after this long: ended
UNKNOWN_GIVE_UP_MS = 86_400_000  # an order whose outcome stays unknown this long: the link is dropped


# ----- the template ------------------------------------------------------------------------------------------
class BracketTarget(BaseModel):
    model_config = STRICT
    pips: Optional[float] = Field(None, gt=0, le=1_000_000, description="distance from the fill price")
    r: Optional[float] = Field(None, gt=0, le=100, description="multiple of the stop distance")
    percent: float = Field(gt=0, le=100, description="share of the position closed at this target")

    @model_validator(mode="after")
    def _one(self) -> "BracketTarget":
        if (self.pips is None) == (self.r is None):
            raise ValueError("a target needs exactly one of pips or r")
        return self


class BracketTemplate(BaseModel):
    model_config = STRICT
    name: str = Field(min_length=1, max_length=40)
    account_id: Optional[str] = Field(None, max_length=64, description="None: every account")
    sl_mode: Literal["pips", "atr"]
    sl_pips: Optional[float] = Field(None, gt=0, le=1_000_000)
    sl_atr_mult: Optional[float] = Field(None, gt=0, le=50)
    atr_period: int = Field(14, ge=2, le=500)
    atr_timeframe: str = Field("15", min_length=1, max_length=8)
    targets: list[BracketTarget] = Field(default_factory=list, max_length=5)
    broker_tp: bool = Field(True, description="send the last target to the broker as the take profit too, so the "
                                              "position stays bracketed when the PC is off")
    break_even: Optional[BreakEven] = None
    trailing: Optional[Trailing] = None
    sl_to_be_after_tp1: bool = False

    @model_validator(mode="after")
    def _check(self) -> "BracketTemplate":
        self.name = self.name.strip()
        if not self.name:
            raise ValueError("give the template a name")
        if self.sl_mode == "pips" and self.sl_pips is None:
            raise ValueError("a stop loss in pips needs sl_pips")
        if self.sl_mode == "atr" and self.sl_atr_mult is None:
            raise ValueError("a stop loss by ATR needs sl_atr_mult")
        if self.targets and abs(sum(t.percent for t in self.targets) - 100) > 1e-6:
            raise ValueError("the targets' percentages must add up to 100")
        if self.sl_to_be_after_tp1 and not self.targets:
            raise ValueError("stop to break-even after target 1 needs at least one target")
        if not (self.targets or self.break_even or self.trailing):
            raise ValueError("a template needs at least one rule: a target, break-even or trailing")
        return self

    def to_rules(self, side: Side, fill: float, pip: float, digits: int) -> ManageRules:
        """The trade manager's rules for a position filled at `fill`. Pip targets become prices; R targets stay R
        (measured from the position's own stop loss, so a slipped fill is measured right)."""
        tps = []
        for t in self.targets:
            if t.pips is not None:
                tps.append(TakeProfitLevel(price=round(fill + side.sign * t.pips * pip, digits), percent=t.percent))
            else:
                tps.append(TakeProfitLevel(r=t.r, percent=t.percent))
        return ManageRules(break_even=self.break_even, trailing=self.trailing, take_profits=tps,
                           sl_to_be_after_tp1=self.sl_to_be_after_tp1)

    def summary(self) -> str:
        sl = f"SL {self.sl_pips:g} pips" if self.sl_mode == "pips" else f"SL {self.sl_atr_mult:g}x ATR({self.atr_period}, {self.atr_timeframe})"
        parts = [sl]
        if self.targets:
            parts.append("TP " + ", ".join(f"{t.percent:g}% @ {f'{t.pips:g} pips' if t.pips is not None else f'{t.r:g}R'}"
                                           for t in self.targets))
        if self.break_even:
            be = self.break_even
            parts.append(f"BE at {f'{be.trigger_r:g}R' if be.trigger_r is not None else f'{be.trigger_pips:g} pips'}"
                         + (f" +{be.offset_pips:g}" if be.offset_pips else ""))
        if self.sl_to_be_after_tp1:
            parts.append("BE after TP1")
        if self.trailing:
            tr = self.trailing
            parts.append("trail " + (f"{tr.distance_pips:g} pips" if tr.mode == "pips" else
                                     f"{tr.atr_mult:g}x ATR" if tr.mode == "atr" else f"swing {tr.swing_bars} bars"))
        return " · ".join(parts)


class LevelsBody(BaseModel):
    model_config = STRICT
    account_id: str
    symbol: str = Field(min_length=1, max_length=64)
    side: Side
    template_id: str = Field(min_length=1, max_length=64)
    entry: Optional[float] = Field(None, gt=0, description="default: the current ask (buy) or bid (sell)")


# ----- storage ----------------------------------------------------------------------------------------------
class Brackets:
    def __init__(self, store: Any) -> None:
        self.store = store
        store.executescript(SCHEMA)

    @staticmethod
    def _view(row: dict[str, Any]) -> dict[str, Any]:
        body = json.loads(row["body"])
        out = {"id": row["id"], "account_id": row["account_id"], "name": row["name"], "updated_ms": row["updated_ms"],
               "template": body}
        try:
            out["summary"] = BracketTemplate.model_validate(body).summary()
        except ValidationError as e:
            out["invalid"] = _plain(e)
        return out

    def list(self, account_id: Optional[str] = None) -> list[dict[str, Any]]:
        if account_id is None:
            rows = self.store.query("SELECT * FROM bracket_templates ORDER BY name COLLATE NOCASE")
        else:
            rows = self.store.query("SELECT * FROM bracket_templates WHERE account_id IS NULL OR account_id=? "
                                    "ORDER BY name COLLATE NOCASE", (account_id,))
        return [self._view(r) for r in rows]

    def row(self, tid: str) -> Optional[dict[str, Any]]:
        return self.store.one("SELECT * FROM bracket_templates WHERE id=?", (tid,))

    def get(self, tid: str) -> Optional[dict[str, Any]]:
        r = self.row(tid)
        return self._view(r) if r else None

    def _name_taken(self, t: BracketTemplate, except_id: Optional[str]) -> bool:
        r = self.store.one("SELECT id FROM bracket_templates WHERE lower(name)=lower(?) AND "
                           "COALESCE(account_id,'')=COALESCE(?,'') AND id<>?", (t.name, t.account_id, except_id or ""))
        return r is not None

    def create(self, t: BracketTemplate) -> dict[str, Any]:
        n = self.store.one("SELECT COUNT(*) AS n FROM bracket_templates")["n"]
        if n >= MAX_TEMPLATES:
            raise ValueError(f"at most {MAX_TEMPLATES} templates")
        if self._name_taken(t, None):
            raise ValueError(f"a template named {t.name!r} already exists")
        tid = "brk-" + uuid.uuid4().hex[:10]
        ts = now_ms()
        self.store.execute("INSERT INTO bracket_templates(id,account_id,name,body,created_ms,updated_ms) VALUES(?,?,?,?,?,?)",
                           (tid, t.account_id, t.name, t.model_dump_json(), ts, ts))
        return self.get(tid) or {}

    def update(self, tid: str, t: BracketTemplate) -> dict[str, Any]:
        if not self.row(tid):
            raise KeyError("no such template")
        if self._name_taken(t, tid):
            raise ValueError(f"a template named {t.name!r} already exists")
        self.store.execute("UPDATE bracket_templates SET account_id=?, name=?, body=?, updated_ms=? WHERE id=?",
                           (t.account_id, t.name, t.model_dump_json(), now_ms(), tid))
        return self.get(tid) or {}

    def delete(self, tid: str) -> bool:
        """Orders already sent keep their own copy of the template, so deleting changes nothing for them."""
        return bool(self.store.execute("DELETE FROM bracket_templates WHERE id=?", (tid,)).rowcount)

    def usable(self, tid: str, account_id: str) -> tuple[Optional[BracketTemplate], Optional[str]]:
        """The template, or why it can't be applied on this account."""
        r = self.row(tid)
        if r is None:
            return None, "the bracket template no longer exists; pick another or none"
        if r["account_id"] not in (None, account_id):
            return None, "this bracket template belongs to another account"
        try:
            return BracketTemplate.model_validate_json(r["body"]), None
        except ValidationError as e:
            # e.g. a stored template without a stop loss: never applied
            return None, f"bracket template {r['name']!r} can't be applied: {_plain(e)}"

    # ----- links: one per order that named a template ---------------------------------------------------------
    def record(self, req: OrderRequest, tpl: BracketTemplate) -> None:
        ts = now_ms()
        self.store.execute(
            "INSERT OR IGNORE INTO bracket_links(client_order_id,account_id,template_id,template,order_type,status,detail,"
            "created_ms,updated_ms) VALUES(?,?,?,?,?, 'sending', '{}', ?, ?)",
            (req.client_order_id, req.account_id, req.bracket, tpl.model_dump_json(), req.type.value, ts, ts))

    def after_send(self, req: OrderRequest, res: OrderResult) -> None:
        if res.ok:
            self._set(req.client_order_id, "waiting", order_ticket=res.order_ticket,
                      position_ticket=res.position_ticket if req.type.value == "market" else None)
        else:
            self._set(req.client_order_id, "failed", note=f"order rejected: {res.message}"[:300])

    def _set(self, cid: str, status: str, order_ticket: Optional[int] = None, position_ticket: Optional[int] = None,
             note: Optional[str] = None, detail: Optional[dict[str, Any]] = None) -> None:
        row = self.store.one("SELECT detail FROM bracket_links WHERE client_order_id=?", (cid,))
        d = json.loads(row["detail"]) if row else {}
        if detail:
            d.update(detail)
        if note is not None:
            d["note"] = note
        self.store.execute(
            "UPDATE bracket_links SET status=?, order_ticket=COALESCE(?, order_ticket), "
            "position_ticket=COALESCE(?, position_ticket), detail=?, updated_ms=? WHERE client_order_id=?",
            (status, order_ticket, position_ticket, json.dumps(d), now_ms(), cid))

    def links(self, account_id: Optional[str] = None, open_only: bool = False) -> list[dict[str, Any]]:
        q, args = "SELECT * FROM bracket_links WHERE 1=1", []
        if account_id:
            q += " AND account_id=?"
            args.append(account_id)
        if open_only:
            q += " AND status IN ('sending','waiting')"
        rows = self.store.query(q + " ORDER BY created_ms DESC LIMIT 200", args)
        for r in rows:
            r["detail"] = json.loads(r["detail"] or "{}")
            r["template"] = json.loads(r["template"])
        return rows

    def expected_positions(self, account_id: str) -> set[int]:
        """Position tickets a bracket is about to attach to (the defaults must not take them first)."""
        out: set[int] = set()
        for r in self.store.query("SELECT order_ticket, position_ticket FROM bracket_links WHERE account_id=? AND "
                                  "status IN ('sending','waiting')", (account_id,)):
            for k in ("position_ticket", "order_ticket"):
                if r[k] is not None:
                    out.add(int(r[k]))
        return out


def _plain(e: ValidationError) -> str:
    return "; ".join(str(x.get("msg", "")).removeprefix("Value error, ") for x in e.errors())[:300]


def service(engine: "Engine") -> Brackets:
    b = getattr(engine, "brackets", None)
    if b is None:
        b = Brackets(engine.store)
        engine.brackets = b  # type: ignore[attr-defined]
    return b


# ----- order hooks (engine.preview / engine.place) ---------------------------------------------------------
def gate_reasons(engine: "Engine", req: OrderRequest) -> list[str]:
    """Why an order naming a template must not be sent (empty: fine)."""
    if not req.bracket:
        return []
    tpl, why = service(engine).usable(req.bracket, req.account_id)
    if why:
        return [why]
    if req.sl is None:
        return ["a bracket template needs the order's stop loss (pick the template again to fill it)"]
    return []


def record(engine: "Engine", req: OrderRequest) -> None:
    """Called after the orders row is written and BEFORE the order is sent."""
    if not req.bracket:
        return
    tpl, why = service(engine).usable(req.bracket, req.account_id)
    if tpl is None:  # checked in preview a moment ago under the same order lock: only a delete in between
        engine.notifier.notify("manage", f"{req.account_id}:bracket:{req.client_order_id}",
                               f"bracket template gone before the order was sent ({why}); the order keeps its own "
                               "stop loss and take profit, no rules attach", req.account_id, "warning")
        return
    service(engine).record(req, tpl)


def after_send(engine: "Engine", req: OrderRequest, res: OrderResult) -> None:
    if req.bracket:
        service(engine).after_send(req, res)


# ----- levels for the ticket, one-click and hotkeys --------------------------------------------------------
async def levels(engine: "Engine", body: LevelsBody) -> dict[str, Any]:
    tpl, why = service(engine).usable(body.template_id, body.account_id)
    if tpl is None:
        raise ValueError(why or "no such template")
    rt = engine.rt(body.account_id)
    bsym = rt.broker_symbol(body.symbol)
    inst = await engine.instrument(rt, bsym)
    pip = pip_size(inst)
    if body.entry is not None:
        entry = body.entry
    else:
        tick = await engine._call(rt, "tick", bsym)
        entry = tick.ask if body.side is Side.BUY else tick.bid
    sign = body.side.sign
    atr_val: Optional[float] = None
    if tpl.sl_mode == "pips":
        dist = float(tpl.sl_pips or 0) * pip
    else:
        bars = await engine.bars(body.account_id, body.symbol, tpl.atr_timeframe, None, None, tpl.atr_period * 3 + 3)
        atr_val = atr(bars[:-1], tpl.atr_period)  # the last bar is still forming
        if atr_val is None or not math.isfinite(atr_val) or atr_val <= 0:
            raise ValueError(f"not enough {tpl.atr_timeframe} bars for ATR({tpl.atr_period}); no stop loss")
        dist = tpl.sl_atr_mult * atr_val  # type: ignore[operator]
    min_dist = max(inst.stops_level_points * inst.point, inst.point)
    dist = max(dist, min_dist)
    sl = round(entry - sign * dist, inst.digits)
    sl_dist = abs(entry - sl)
    targets = []
    for t in tpl.targets:
        d = t.pips * pip if t.pips is not None else float(t.r) * sl_dist  # type: ignore[arg-type]
        targets.append({"price": round(entry + sign * d, inst.digits), "pips": round(d / pip, 1), "percent": t.percent,
                        "r": round(d / sl_dist, 2) if sl_dist else None})
    tp = targets[-1]["price"] if targets and tpl.broker_tp else None
    return {"template_id": body.template_id, "name": tpl.name, "summary": tpl.summary(), "entry": entry, "sl": sl,
            "sl_pips": round(sl_dist / pip, 1), "tp": tp, "targets": targets, "atr": atr_val, "pip": pip,
            "digits": inst.digits}


# ----- attaching on fill (run inside the trade manager's pass, which holds its lock) -------------------------
async def attach_pass(manager: "TradeManager", rt: "AccountRuntime") -> None:
    engine = manager.engine
    svc = service(engine)
    acc = rt.cfg.id
    links = svc.store.query("SELECT * FROM bracket_links WHERE account_id=? AND status IN ('sending','waiting') "
                            "ORDER BY created_ms", (acc,))
    if not links:
        return
    t = now_ms()
    pend = {o.ticket for o in rt.pendings}
    by_ticket = {p.ticket: p for p in rt.positions}
    deals_cache: Optional[list[Any]] = None
    for link in links:
        cid = link["client_order_id"]
        detail = json.loads(link["detail"] or "{}")
        if link["status"] == "sending":
            o = svc.store.one("SELECT status, broker_ticket, position_ticket, type FROM orders WHERE client_order_id=?", (cid,))
            st = o["status"] if o else None
            if st in ("filled", "placed"):
                svc._set(cid, "waiting", order_ticket=o["broker_ticket"],
                         position_ticket=o["position_ticket"] if o["type"] == "market" else None)
                link = svc.store.one("SELECT * FROM bracket_links WHERE client_order_id=?", (cid,))
                assert link is not None
            elif st in ("rejected", "not_executed") or (st is None and t - link["created_ms"] > GONE_GRACE_MS):
                svc._set(cid, "failed", note=f"order {st or 'not recorded'}")
                continue
            else:
                if t - link["created_ms"] > UNKNOWN_GIVE_UP_MS:
                    svc._set(cid, "failed", note="order outcome stayed unknown; rules not attached")
                continue
        pos_ticket = link["position_ticket"]
        if pos_ticket is None:
            ot = link["order_ticket"]
            if ot is None:
                svc._set(cid, "failed", note="the broker gave no order ticket")
                continue
            if int(ot) in pend:
                continue  # still waiting in the book
            if int(ot) in by_ticket:  # MT5: the position keeps the opening order's ticket
                pos_ticket = int(ot)
            else:
                if deals_cache is None:
                    try:
                        deals_cache = await engine._call(rt, "deals", link["created_ms"] - 60_000, t + 60_000)
                    except Exception as e:  # noqa: BLE001 - try again next pass
                        log.info("deals for bracket links on %s: %s", acc, e)
                        deals_cache = []
                hit = next((d for d in deals_cache if int(d.order_ticket) == int(ot) and d.entry in ("in", "inout")), None)
                pos_ticket = int(hit.position_id) if hit else None
            if pos_ticket is None:
                gone = int(detail.get("gone_since_ms") or t)
                if t - gone > GONE_GRACE_MS:
                    svc._set(cid, "ended", note="the order left the book without a fill (cancelled or expired)")
                elif "gone_since_ms" not in detail:
                    svc._set(cid, "waiting", detail={"gone_since_ms": gone})
                continue
            svc._set(cid, "waiting", position_ticket=pos_ticket)
        pos = by_ticket.get(int(pos_ticket))
        if pos is None:
            seen = int(detail.get("missing_since_ms") or t)
            if t - seen > GONE_GRACE_MS:
                svc._set(cid, "ended", note="the position was closed before the rules could be attached")
            elif "missing_since_ms" not in detail:
                svc._set(cid, "waiting", detail={"missing_since_ms": seen})
            continue
        tpl = BracketTemplate.model_validate_json(link["template"])
        try:
            inst = await engine.instrument(rt, pos.symbol)
            rules = tpl.to_rules(pos.side, pos.open_price, pip_size(inst), inst.digits)
            await manager._set_rules_unlocked(acc, pos.ticket, rules)  # the pass holds the lock
        except ValueError as e:  # the rules don't fit this position: final
            svc._set(cid, "failed", note=f"rules not attached: {e}"[:300])
            manager._log(acc, pos.ticket, "bracket", False, f"{tpl.name}: {e}")
            engine.notifier.notify("manage", f"{acc}:bracket:{pos.ticket}",
                                   f"bracket {tpl.name!r} was not attached to {pos.symbol} #{pos.ticket}: {e}. "
                                   "The broker stop loss stays.", acc, "warning")
            continue
        except Exception as e:  # noqa: BLE001 - the broker or terminal could not answer now: try again next pass
            log.info("bracket %s not attached to %s #%s yet: %s", tpl.name, acc, pos.ticket, e)
            continue
        svc._set(cid, "attached", position_ticket=pos.ticket)
        manager._log(acc, pos.ticket, "bracket", True, f"{tpl.name}: {tpl.summary()}")


# ----- routes ----------------------------------------------------------------------------------------------
def _pc_only(x_tt_remote: str) -> None:
    if x_tt_remote == "1":
        raise HTTPException(403, "bracket templates can only be changed on the PC")


def register(app: FastAPI, engine: "Engine", deps: list[Any]) -> Brackets:
    svc = service(engine)

    @app.get("/brackets", dependencies=deps)
    async def list_templates(account: Optional[str] = None):
        return {"templates": svc.list(account)}

    @app.get("/brackets/links", dependencies=deps)
    async def list_links(account: Optional[str] = None, open: bool = False):
        return {"links": svc.links(account, open)}

    @app.post("/brackets/levels", dependencies=deps)
    async def bracket_levels(body: LevelsBody):
        try:
            return await levels(engine, body)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.get("/brackets/{tid}", dependencies=deps)
    async def get_template(tid: str):
        t = svc.get(tid)
        if not t:
            raise HTTPException(404, "no such template")
        return t

    @app.post("/brackets", dependencies=deps)
    async def create_template(t: BracketTemplate, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        if t.account_id is not None and t.account_id not in engine.accounts:
            raise HTTPException(404, "no such account")
        try:
            return svc.create(t)
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.put("/brackets/{tid}", dependencies=deps)
    async def update_template(tid: str, t: BracketTemplate, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        if t.account_id is not None and t.account_id not in engine.accounts:
            raise HTTPException(404, "no such account")
        try:
            return svc.update(tid, t)
        except KeyError as e:
            raise HTTPException(404, "no such template") from e
        except ValueError as e:
            raise HTTPException(400, str(e)) from e

    @app.delete("/brackets/{tid}", dependencies=deps)
    async def delete_template(tid: str, x_tt_remote: str = Header(default="")):
        _pc_only(x_tt_remote)
        return {"ok": svc.delete(tid)}

    return svc
