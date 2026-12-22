"""Move a pending order's entry (activation) price, as when its line is dragged on the chart.

Money-safety rules, enforced here and tested (tests/test_pending_move.py):
- The move is checked exactly like a NEW order at the new price, at the order's own volume: stop distance and side,
  risk % per trade, open risk, daily loss and drawdown room, news locks, exposure caps and per-day trade caps
  (risk.check_order). If any check fails the order is not touched.
- A limit moved to or through the market would fill at once, and a stop would trigger at once: refused with that
  reason, never sent (no silent instant fill).
- SL and TP are kept: by default they move with the entry (same distances, so the money at risk stays the same);
  "prices" keeps them where they are (the risk check then sees the new distance). A stop loss is never removed.
- Only brokers whose adapter says supports_pending_move (simulator, MT5, Exness Trader API) offer it; the order keeps
  its ticket, so OCO pairs and bracket links stay valid. Stop-limit orders are not moved.
- The send happens under the account's order lock (never at the same time as a new order) and needs confirm=true;
  the UI asks every time, and LIVE / PROP accounts also need the real-money confirmation there.
- A send whose outcome is unknown is never repeated: the next refresh shows the broker's truth.
"""
from __future__ import annotations

import logging
import math
from typing import TYPE_CHECKING, Any, Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from . import risk
from .db import now_ms
from .models import OrderRequest, OrderType, Side

if TYPE_CHECKING:  # pragma: no cover
    from .engine import Engine

log = logging.getLogger("tt.move")

SCHEMA = """
CREATE TABLE IF NOT EXISTS pending_moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  ticket INTEGER NOT NULL,
  time_ms INTEGER NOT NULL,
  old_price REAL NOT NULL,
  new_price REAL NOT NULL,
  sl REAL,
  tp REAL,
  ok INTEGER NOT NULL,
  detail TEXT
);
"""


class MoveBody(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra="forbid")
    price: float = Field(gt=0)
    keep: Literal["distance", "prices"] = Field("distance", description="distance: SL / TP move with the entry; "
                                                                         "prices: SL / TP stay where they are")
    confirm: bool = False


def _round(x: float, tick: float, digits: int) -> float:
    return round(round(x / tick) * tick, digits)


async def supported(engine: "Engine", account_id: str) -> bool:
    rt = engine.rt(account_id)
    if rt.status != "connected":
        return False
    try:
        return bool(await engine._call(rt, "supports_pending_move"))
    except Exception:  # noqa: BLE001 - an older adapter without the method
        return False


async def check(engine: "Engine", account_id: str, ticket: int, body: MoveBody) -> dict[str, Any]:
    """The move's risk preview; `allowed` False with plain reasons when it must not be sent."""
    rt = engine.rt(account_id)
    out: dict[str, Any] = {"allowed": False, "reasons": [], "warnings": [], "account_id": account_id, "ticket": ticket,
                           "kind": rt.cfg.kind}
    if rt.status != "connected":
        out["reasons"].append(f"account is not connected: {rt.error or rt.status}")
        return out
    await engine.refresh(account_id)
    pend = next((o for o in rt.pendings if o.ticket == ticket), None)
    if pend is None:
        out["reasons"].append("no such pending order (filled or cancelled meanwhile)")
        return out
    out.update(symbol=rt.canonical(pend.symbol), side=pend.side.value, type=pend.type.value, volume=pend.volume,
               old_price=pend.price, old_sl=pend.sl, old_tp=pend.tp)
    if not await supported(engine, account_id):
        out["supported"] = False
        out["reasons"].append("this broker can't change a pending order's price; cancel it and place a new one")
        return out
    out["supported"] = True
    if pend.type is OrderType.STOP_LIMIT:
        out["reasons"].append("stop-limit orders can't be moved")
        return out
    inst = await engine.instrument(rt, pend.symbol)
    price = _round(body.price, inst.tick_size, inst.digits)
    delta = price - pend.price
    shift = body.keep == "distance"
    sl = _round(pend.sl + delta, inst.tick_size, inst.digits) if (pend.sl is not None and shift) else pend.sl
    tp = _round(pend.tp + delta, inst.tick_size, inst.digits) if (pend.tp is not None and shift) else pend.tp
    out.update(price=price, sl=sl, tp=tp, keep=body.keep)
    if abs(delta) < inst.tick_size / 2:
        out["reasons"].append("the new price is the same as the current one")
        return out
    if sl is None:
        out["reasons"].append("this order has no stop loss: set one before moving it")
        return out
    ctx = await engine._context(rt, pend.symbol)
    mkt = ctx.tick.ask if pend.side is Side.BUY else ctx.tick.bid
    if pend.type is OrderType.LIMIT and (mkt - price) * pend.side.sign <= 0:
        out["reasons"].append(f"the new price {price:g} is at or through the market ({mkt:g}): this limit order would "
                              "fill at once, so it was not moved (use a market order for that)")
    if pend.type is OrderType.STOP and (price - mkt) * pend.side.sign <= 0:
        out["reasons"].append(f"the new price {price:g} is at or through the market ({mkt:g}): this stop order would "
                              "trigger at once, so it was not moved (use a market order for that)")
    # the full check, as for a new order of this size at the new price, without this order in the book
    probe = OrderRequest(client_order_id=f"move-{ticket}-check", account_id=account_id, symbol=rt.canonical(pend.symbol),
                         side=pend.side, type=pend.type, volume=pend.volume, price=price, sl=sl, tp=tp)
    others = [o for o in rt.pendings if o.ticket != ticket]
    from . import exposure
    assert rt.info is not None
    d = risk.check_order(probe, rt.cfg, rt.info, rt.state, ctx, rt.positions, others, now_ms(), engine.news,
                         trade_counts=exposure.counts_for(engine, rt))
    old_risk = risk.sizing.pending_risk(ctx.instrument, pend)
    unknown = engine.store.one("SELECT client_order_id FROM orders WHERE account_id=? AND status='unknown' LIMIT 1",
                               (account_id,))
    reasons = list(dict.fromkeys(out["reasons"] + d.reasons))
    if unknown:
        reasons.append("an earlier order's outcome is still unknown; check positions before changing orders")
    out.update(allowed=d.allowed and not reasons, reasons=reasons, warnings=d.warnings, risk_money=d.risk_money,
               risk_pct=d.risk_pct, reward_risk=d.reward_risk, old_risk_money=round(old_risk, 2) if old_risk is not None else None,
               market=mkt)
    return out


async def move(engine: "Engine", account_id: str, ticket: int, body: MoveBody) -> dict[str, Any]:
    if not body.confirm:
        return {"ok": False, "message": "confirm the move first (the app always asks)"}
    rt = engine.rt(account_id)
    async with engine._hold_order_lock(account_id):  # never at the same time as a new order on this account
        c = await check(engine, account_id, ticket, body)
        if not c["allowed"]:
            _audit(engine, account_id, ticket, c, False, "refused: " + "; ".join(c["reasons"]))
            return {"ok": False, "message": "; ".join(c["reasons"]) or "refused", "check": c}
        try:
            res = await engine._call(rt, "move_pending", ticket, c["price"], c["sl"], c["tp"])
        except Exception as e:  # noqa: BLE001 - outcome unknown: never re-send; the refresh tells the truth
            _audit(engine, account_id, ticket, c, False, f"outcome unknown: {e}")
            try:
                await engine.refresh(account_id)
            except Exception:  # noqa: BLE001
                pass
            engine._emit_account(rt)
            return {"ok": False, "status": "unknown", "message": f"outcome unknown ({e}); check the order before trying again",
                    "check": c}
        _audit(engine, account_id, ticket, c, bool(res.ok), res.message)
        await engine.refresh(account_id)
        engine._emit_account(rt)
        engine.emit({"type": "order_moved", "account_id": account_id, "ticket": ticket, "ok": bool(res.ok),
                     "price": c["price"], "old_price": c["old_price"], "message": res.message})
        return {"ok": bool(res.ok), "message": res.message, "retcode": res.retcode, "check": c}


def _audit(engine: "Engine", account_id: str, ticket: int, c: dict[str, Any], ok: bool, detail: str) -> None:
    if not getattr(engine, "_pending_moves_schema", False):
        engine.store.executescript(SCHEMA)
        engine._pending_moves_schema = True  # type: ignore[attr-defined]
    old, new = c.get("old_price"), c.get("price")
    if not (isinstance(old, (int, float)) and isinstance(new, (int, float)) and math.isfinite(old) and math.isfinite(new)):
        return
    engine.store.execute("INSERT INTO pending_moves(account_id,ticket,time_ms,old_price,new_price,sl,tp,ok,detail) "
                         "VALUES(?,?,?,?,?,?,?,?,?)", (account_id, ticket, now_ms(), old, new, c.get("sl"), c.get("tp"),
                                                       1 if ok else 0, detail[:500]))


def register(app: FastAPI, engine: "Engine", deps: list[Any]) -> None:
    engine.store.executescript(SCHEMA)

    @app.get("/accounts/{account_id}/caps", dependencies=deps)
    async def caps(account_id: str):
        engine.rt(account_id)  # 404 for an unknown account
        return {"account_id": account_id, "move_pending": await supported(engine, account_id)}

    @app.post("/orders/{account_id}/{ticket}/move/preview", dependencies=deps)
    async def move_preview(account_id: str, ticket: int, body: MoveBody):
        return await check(engine, account_id, ticket, body)

    @app.post("/orders/{account_id}/{ticket}/move", dependencies=deps)
    async def move_route(account_id: str, ticket: int, body: MoveBody):
        if not body.confirm:
            raise HTTPException(400, "confirm the move first (the app always asks)")
        return await move(engine, account_id, ticket, body)
