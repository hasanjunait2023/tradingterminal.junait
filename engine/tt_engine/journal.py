"""Auto journal: broker deals -> trades, with R multiple, MAE/MFE and notes."""
from __future__ import annotations

import json
from typing import Any, Optional

from .db import Store, now_ms
from .models import Deal, Instrument


def store_deals(store: Store, account_id: str, deals: list[Deal]) -> set[int]:
    """Insert new deals (ignores ones already stored). Returns position ids that changed."""
    changed: set[int] = set()
    for d in deals:
        cur = store.execute(
            "INSERT OR IGNORE INTO deals(account_id,deal_id,position_id,order_ticket,symbol,side,entry,volume,price,"
            "time_ms,commission,swap,profit,comment) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (account_id, d.deal_id, d.position_id, d.order_ticket, d.symbol, d.side.value, d.entry, d.volume, d.price,
             d.time_ms, d.commission, d.swap, d.profit, d.comment),
        )
        if cur.rowcount:
            changed.add(d.position_id)
    return changed


def excursions(bars: list[dict[str, Any]], side: str, entry: float, inst: Instrument, volume: float) -> tuple[float, float]:
    """MAE/MFE in account currency from the bars the trade lived through (both >= 0)."""
    if not bars:
        return 0.0, 0.0
    hi = max(b["high"] for b in bars)
    lo = min(b["low"] for b in bars)
    k = inst.tick_value / inst.tick_size * volume
    if side == "buy":
        return round(max(0.0, entry - lo) * k, 2), round(max(0.0, hi - entry) * k, 2)
    return round(max(0.0, hi - entry) * k, 2), round(max(0.0, entry - lo) * k, 2)


def rebuild_trade(store: Store, account_id: str, position_id: int) -> Optional[dict[str, Any]]:
    rows = store.query("SELECT * FROM deals WHERE account_id=? AND position_id=? ORDER BY time_ms, deal_id",
                       (account_id, position_id))
    if not rows:
        return None
    ins = [r for r in rows if r["entry"] in ("in", "inout")]
    outs = [r for r in rows if r["entry"] in ("out", "inout")]
    if not ins:
        return None
    vin = sum(r["volume"] for r in ins)
    vout = sum(r["volume"] for r in outs)
    avg_in = sum(r["price"] * r["volume"] for r in ins) / vin
    avg_out = sum(r["price"] * r["volume"] for r in outs) / vout if vout else None
    gross = sum(r["profit"] for r in rows)
    costs = sum(r["commission"] + r["swap"] for r in rows)
    net = gross + costs
    closed = vout + 1e-9 >= vin
    open_ms = ins[0]["time_ms"]
    close_ms = outs[-1]["time_ms"] if closed and outs else None
    risk_row = store.one(
        "SELECT SUM(risk_money) AS r FROM orders WHERE account_id=? AND position_ticket=? AND status IN ('filled','placed')",
        (account_id, position_id),
    )
    initial_risk = risk_row["r"] if risk_row and risk_row["r"] else None
    r_mult = round(net / initial_risk, 3) if initial_risk else None
    trade = {
        "account_id": account_id, "position_id": position_id, "symbol": ins[0]["symbol"], "side": ins[0]["side"],
        "status": "closed" if closed else "open", "open_ms": open_ms, "close_ms": close_ms,
        "avg_entry": round(avg_in, 6), "avg_exit": round(avg_out, 6) if avg_out is not None else None,
        "volume": round(vin, 4), "gross": round(gross, 2), "costs": round(costs, 2), "net": round(net, 2),
        "initial_risk": initial_risk, "r_multiple": r_mult,
        "duration_ms": (close_ms - open_ms) if close_ms else None,
    }
    store.execute(
        "INSERT INTO trades(account_id,position_id,symbol,side,status,open_ms,close_ms,avg_entry,avg_exit,volume,gross,"
        "costs,net,initial_risk,r_multiple,duration_ms) VALUES(:account_id,:position_id,:symbol,:side,:status,:open_ms,"
        ":close_ms,:avg_entry,:avg_exit,:volume,:gross,:costs,:net,:initial_risk,:r_multiple,:duration_ms) "
        "ON CONFLICT(account_id,position_id) DO UPDATE SET status=excluded.status,close_ms=excluded.close_ms,"
        "avg_entry=excluded.avg_entry,avg_exit=excluded.avg_exit,volume=excluded.volume,gross=excluded.gross,"
        "costs=excluded.costs,net=excluded.net,initial_risk=excluded.initial_risk,r_multiple=excluded.r_multiple,"
        "duration_ms=excluded.duration_ms",
        trade,
    )
    return trade


def set_excursions(store: Store, account_id: str, position_id: int, mae: float, mfe: float) -> None:
    store.execute("UPDATE trades SET mae=?, mfe=? WHERE account_id=? AND position_id=?", (mae, mfe, account_id, position_id))


JOURNAL_FIELDS = ("setup", "strategy", "tags", "emotion", "rating", "mistakes", "notes", "plan_followed", "screenshots")


def upsert_entry(store: Store, account_id: str, position_id: int, fields: dict[str, Any]) -> None:
    clean = {k: fields[k] for k in JOURNAL_FIELDS if k in fields}
    for k in ("tags", "mistakes", "screenshots"):
        if k in clean and not isinstance(clean[k], str):
            clean[k] = json.dumps(clean[k])
    existing = store.one("SELECT * FROM journal_entries WHERE account_id=? AND position_id=?", (account_id, position_id))
    row = {k: (existing or {}).get(k) for k in JOURNAL_FIELDS}
    row.update(clean)
    store.execute(
        "INSERT INTO journal_entries(account_id,position_id,setup,strategy,tags,emotion,rating,mistakes,notes,plan_followed,"
        "screenshots,updated_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,position_id) DO UPDATE SET "
        "setup=excluded.setup,strategy=excluded.strategy,tags=excluded.tags,emotion=excluded.emotion,rating=excluded.rating,"
        "mistakes=excluded.mistakes,notes=excluded.notes,plan_followed=excluded.plan_followed,screenshots=excluded.screenshots,"
        "updated_ms=excluded.updated_ms",
        (account_id, position_id, row["setup"], row["strategy"], row["tags"], row["emotion"], row["rating"],
         row["mistakes"], row["notes"], row["plan_followed"], row["screenshots"], now_ms()),
    )


def list_trades(store: Store, account_id: Optional[str] = None, limit: int = 500) -> list[dict[str, Any]]:
    sql = ("SELECT t.*, j.setup, j.strategy, j.tags, j.emotion, j.rating, j.mistakes, j.notes, j.plan_followed, "
           "j.screenshots FROM trades t LEFT JOIN journal_entries j ON j.account_id=t.account_id AND "
           "j.position_id=t.position_id")
    params: list[Any] = []
    if account_id:
        sql += " WHERE t.account_id=?"
        params.append(account_id)
    sql += " ORDER BY COALESCE(t.close_ms, t.open_ms) DESC LIMIT ?"
    params.append(limit)
    return store.query(sql, params)


def stats(trades: list[dict[str, Any]]) -> dict[str, Any]:
    closed = [t for t in trades if t["status"] == "closed"]
    if not closed:
        return {"trades": 0}
    wins = [t for t in closed if t["net"] > 0]
    losses = [t for t in closed if t["net"] <= 0]
    gross_win = sum(t["net"] for t in wins)
    gross_loss = -sum(t["net"] for t in losses)
    rs = [t["r_multiple"] for t in closed if t["r_multiple"] is not None]
    eq, peak, max_dd = 0.0, 0.0, 0.0
    for t in sorted(closed, key=lambda x: x["close_ms"] or 0):
        eq += t["net"]
        peak = max(peak, eq)
        max_dd = max(max_dd, peak - eq)
    return {
        "trades": len(closed),
        "win_rate": round(len(wins) / len(closed), 4),
        "net": round(sum(t["net"] for t in closed), 2),
        "profit_factor": round(gross_win / gross_loss, 3) if gross_loss > 0 else None,
        "avg_r": round(sum(rs) / len(rs), 3) if rs else None,
        "expectancy": round(sum(t["net"] for t in closed) / len(closed), 2),
        "max_drawdown_money": round(max_dd, 2),
    }
