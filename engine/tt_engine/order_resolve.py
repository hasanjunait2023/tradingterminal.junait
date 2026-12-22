"""Resolve an order whose send result is unknown, by hand.

When the broker call for an order fails mid-way (a timeout, a dropped terminal), the engine marks the
order "unknown", never re-sends it, and refuses new orders on that account until it is resolved
(engine.preview). The engine resolves it by itself when it finds the order's tag on a position, a
pending order or a deal (engine._reconcile_unknown). When it can't (the tag was lost, the broker
shows something it can't attribute), the trader looks in the broker terminal and says what happened:

* GET  /orders/unknown[?account_id=]   the orders still unknown
* POST /orders/{account_id}/{client_order_id}/resolve  {"status": "executed" | "not_executed", "ticket"?, "note"?}

"not_executed" is refused while the engine itself can see the order's tag on a position, a pending order
or a deal, since then it was executed and calling it "not executed" would let the same trade be sent twice.
Every resolution is kept as a risk_event. The POST is PC-only (remote.ALWAYS_BLOCKED): it unblocks
trading on the account, so it is not something to do from a phone.
"""
from __future__ import annotations

import logging
from typing import Any, Literal, Optional

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from .db import now_ms

log = logging.getLogger(__name__)


class ResolveBody(BaseModel):
    status: Literal["executed", "not_executed"]
    ticket: Optional[int] = Field(None, gt=0)
    note: str = Field("", max_length=300)


async def _seen_by_engine(engine: Any, rt: Any, row: dict[str, Any]) -> Optional[str]:
    """What the engine can see of this order at the broker right now, or None."""
    tag = row["client_order_id"][:31]
    if any(p.comment == tag for p in rt.positions):
        return "an open position carries this order's tag"
    if any(o.comment == tag for o in rt.pendings):
        return "a pending order carries this order's tag"
    try:
        deals = await engine._call(rt, "deals", int(row["created_ms"]) - 60_000, now_ms() + 60_000)
    except Exception as e:  # noqa: BLE001 - the broker can't be asked: refuse, the trader can retry
        raise HTTPException(409, f"could not read the broker's deals to check this order: {e}") from e
    if any(x.comment == tag and x.entry == "in" for x in deals):
        return "a deal carries this order's tag"
    return None


def register(app: FastAPI, engine: Any, deps: list[Any]) -> None:
    @app.get("/orders/unknown", dependencies=deps)
    async def unknown_orders(account_id: Optional[str] = None):
        q = ("SELECT client_order_id, account_id, symbol, side, type, volume, price, sl, tp, message, created_ms "
             "FROM orders WHERE status='unknown'")
        args: tuple[Any, ...] = ()
        if account_id:
            q += " AND account_id=?"
            args = (account_id,)
        return {"orders": engine.store.query(q + " ORDER BY created_ms", args)}

    @app.post("/orders/{account_id}/{client_order_id}/resolve", dependencies=deps)
    async def resolve(account_id: str, client_order_id: str, body: ResolveBody):
        try:
            rt = engine.rt(account_id)
        except KeyError as e:
            raise HTTPException(404, str(e)) from e
        async with engine._hold_order_lock(account_id):
            row = engine.store.one("SELECT * FROM orders WHERE client_order_id=? AND account_id=?",
                                   (client_order_id, account_id))
            if not row:
                raise HTTPException(404, "no such order on this account")
            if row["status"] != "unknown":
                raise HTTPException(409, f"this order is not unknown any more (status {row['status']})")
            if rt.status == "connected":
                try:
                    await engine.refresh(account_id)  # may resolve it by itself
                except Exception as e:  # noqa: BLE001
                    log.info("refresh before resolve failed: %s", e)
                row = engine.store.one("SELECT * FROM orders WHERE client_order_id=?", (client_order_id,))
                if row["status"] != "unknown":
                    return {"ok": True, "status": row["status"], "by": "engine",
                            "message": "the engine found this order at the broker and resolved it"}
            if body.status == "not_executed":
                if rt.status != "connected":
                    raise HTTPException(409, "the account is not connected: connect it so the engine can check the "
                                             "broker before an order is marked not executed")
                seen = await _seen_by_engine(engine, rt, row)
                if seen:
                    raise HTTPException(409, f"refused: {seen}, so it was executed")
                status = "not_executed"
            else:
                status = "filled" if row["type"] == "market" else "placed"
            ticket = body.ticket
            msg = f"resolved by hand as {body.status}" + (f" (ticket {ticket})" if ticket else "") + \
                  (f": {body.note}" if body.note else "")
            if row["type"] == "market":
                engine.store.execute("UPDATE orders SET status=?, position_ticket=COALESCE(?, position_ticket), "
                                     "message=? WHERE client_order_id=?", (status, ticket, msg[:500], client_order_id))
            else:
                engine.store.execute("UPDATE orders SET status=?, broker_ticket=COALESCE(?, broker_ticket), "
                                     "message=? WHERE client_order_id=?", (status, ticket, msg[:500], client_order_id))
            engine._risk_event(account_id, "unknown order outcome", f"resolved_{body.status}",
                               f"{client_order_id} {row['symbol']} {row['side']} {row['volume']}: {msg}"[:500])
            engine.emit({"type": "order", "account_id": account_id, "client_order_id": client_order_id,
                         "status": status, "resolved_by": "hand"})
            if rt.status == "connected":
                engine._emit_account(rt)
            left = engine.store.one("SELECT COUNT(*) AS n FROM orders WHERE account_id=? AND status='unknown'",
                                    (account_id,))["n"]
            return {"ok": True, "status": status, "by": "hand", "unknown_left": left}
