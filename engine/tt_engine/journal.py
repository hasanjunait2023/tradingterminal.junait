"""Auto journal: broker deals -> trades, with R multiple, MAE/MFE and notes."""
from __future__ import annotations

import json
from typing import TYPE_CHECKING, Any, Optional

if TYPE_CHECKING:
    from datetime import datetime

from .db import Store, now_ms
from .models import Deal, Instrument


def store_deals(store: Store, account_id: str, deals: list[Deal]) -> set[int]:
    """Insert new deals (ignores ones already stored). Returns position ids that changed.

    One transaction for the whole sync window: the old per-deal autocommit paid a FULL-sync
    fsync per deal, so a 90-day first sync (thousands of deals) took minutes and held the
    store lock in slices the whole time. Which deals are new is read first (the store lock
    makes that race-free in this process) so the changed set is exact; INSERT OR IGNORE
    stays as the belt-and-braces guard."""
    if not deals:
        return set()
    with store.transaction():
        existing: set[int] = set()
        ids = [d.deal_id for d in deals]
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            existing.update(r["deal_id"] for r in store.query(
                f"SELECT deal_id FROM deals WHERE account_id=? AND deal_id IN ({','.join('?' * len(chunk))})",
                (account_id, *chunk)))
        new: list[Deal] = []
        seen: set[int] = set()
        for d in deals:  # first copy wins, as INSERT OR IGNORE did row by row
            if d.deal_id not in existing and d.deal_id not in seen:
                seen.add(d.deal_id)
                new.append(d)
        store.executemany(
            "INSERT OR IGNORE INTO deals(account_id,deal_id,position_id,order_ticket,symbol,side,entry,volume,price,"
            "time_ms,commission,swap,profit,comment) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            [(account_id, d.deal_id, d.position_id, d.order_ticket, d.symbol, d.side.value, d.entry, d.volume,
              d.price, d.time_ms, d.commission, d.swap, d.profit, d.comment) for d in new],
        )
    return {d.position_id for d in new}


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
        "SELECT SUM(risk_money) AS r FROM orders WHERE account_id=? AND position_ticket=? AND status IN ('filled','partially_filled','placed')",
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


JOURNAL_FIELDS = ("setup", "strategy", "tags", "emotion", "rating", "mistakes", "notes", "plan_followed", "screenshots",
                  "checklist")


def upsert_entry(store: Store, account_id: str, position_id: int, fields: dict[str, Any]) -> None:
    clean = {k: fields[k] for k in JOURNAL_FIELDS if k in fields}
    for k in ("tags", "mistakes", "screenshots", "checklist"):
        if k in clean and not isinstance(clean[k], str):
            clean[k] = json.dumps(clean[k])
    existing = store.one("SELECT * FROM journal_entries WHERE account_id=? AND position_id=?", (account_id, position_id))
    row = {k: (existing or {}).get(k) for k in JOURNAL_FIELDS}
    row.update(clean)
    store.execute(
        "INSERT INTO journal_entries(account_id,position_id,setup,strategy,tags,emotion,rating,mistakes,notes,plan_followed,"
        "screenshots,checklist,updated_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,position_id) DO UPDATE SET "
        "setup=excluded.setup,strategy=excluded.strategy,tags=excluded.tags,emotion=excluded.emotion,rating=excluded.rating,"
        "mistakes=excluded.mistakes,notes=excluded.notes,plan_followed=excluded.plan_followed,screenshots=excluded.screenshots,"
        "checklist=excluded.checklist,updated_ms=excluded.updated_ms",
        (account_id, position_id, row["setup"], row["strategy"], row["tags"], row["emotion"], row["rating"],
         row["mistakes"], row["notes"], row["plan_followed"], row["screenshots"], row["checklist"], now_ms()),
    )


def apply_entry_capture(store: Store, account_id: str, position_id: int) -> bool:
    """Carry the setup/note captured in the ticket at entry into the journal entry.

    The intent lives on the order row (a pending order has no position yet); once the position
    is known this copies it across. It only fills empty fields, so a later post-hoc edit by the
    trader is never overwritten by a re-sync. Returns True when something was written."""
    if not position_id:
        return False
    # three indexed branches, not one OR: with OR the planner picked a single index and
    # scanned every order of the account on every deal sync (measured ~10 ms at 10k orders,
    # per position). UNION ALL may repeat a row; the earliest created_ms is still the earliest.
    branch = ("SELECT journal_setup, journal_note, created_ms FROM orders WHERE account_id=? AND {cond} "
              "AND (journal_setup IS NOT NULL AND journal_setup<>'' "
              "OR journal_note IS NOT NULL AND journal_note<>'')")
    row = store.one(
        "SELECT journal_setup, journal_note FROM ("
        + branch.format(cond="position_ticket=?") + " UNION ALL "
        + branch.format(cond="broker_ticket=?") + " UNION ALL "
        + branch.format(cond="broker_ticket IN (SELECT order_ticket FROM deals "
                             "WHERE account_id=? AND position_id=?)")
        + ") ORDER BY created_ms LIMIT 1",
        (account_id, position_id, account_id, position_id, account_id, account_id, position_id))
    if not row:
        return False
    existing = store.one("SELECT setup, strategy, notes FROM journal_entries WHERE account_id=? AND position_id=?",
                         (account_id, position_id)) or {}
    fields: dict[str, Any] = {}
    if row["journal_setup"] and not existing.get("setup"):
        fields["setup"] = row["journal_setup"]
        if not existing.get("strategy"):
            fields["strategy"] = row["journal_setup"]  # playbook name: breakdown + checklist key off it
    if row["journal_note"] and not existing.get("notes"):
        fields["notes"] = row["journal_note"]
    if not fields:
        return False
    upsert_entry(store, account_id, position_id, fields)
    return True


def list_trades(store: Store, account_id: Optional[str] = None, limit: int = 500) -> list[dict[str, Any]]:
    sql = ("SELECT t.*, j.setup, j.strategy, j.tags, j.emotion, j.rating, j.mistakes, j.notes, j.plan_followed, "
           "j.screenshots, j.checklist FROM trades t LEFT JOIN journal_entries j ON j.account_id=t.account_id AND "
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


# ----- calendar and breakdowns -------------------------------------------------------------------
_WD = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")


def _local(ms: int, tz_min: int) -> "datetime":
    """UTC ms -> local wall time. Built from the epoch with timedelta (no OS call), so dates before
    1970 work on Windows too; anything outside the calendar is clamped instead of raising."""
    from datetime import datetime, timedelta, timezone
    epoch = datetime(1970, 1, 1, tzinfo=timezone.utc)
    try:
        return epoch + timedelta(milliseconds=int(ms)) + timedelta(minutes=tz_min)
    except (OverflowError, ValueError):
        return datetime.max.replace(tzinfo=timezone.utc) if ms > 0 else datetime.min.replace(tzinfo=timezone.utc)


def closed_between(store: Store, account_id: Optional[str], from_ms: int, to_ms: int) -> list[dict[str, Any]]:
    sql = ("SELECT t.*, j.setup, j.strategy, j.plan_followed, j.checklist, j.emotion, j.mistakes FROM trades t "
           "LEFT JOIN journal_entries j ON j.account_id=t.account_id AND j.position_id=t.position_id "
           "WHERE t.status='closed' AND t.close_ms BETWEEN ? AND ?")
    params: list[Any] = [from_ms, to_ms]
    if account_id:
        sql += " AND t.account_id=?"
        params.append(account_id)
    return store.query(sql + " ORDER BY t.close_ms", params)


def calendar(trades: list[dict[str, Any]], tz_min: int = 0) -> dict[str, Any]:
    """Day-by-day P/L (in the user's time zone) with weekly totals, like a trading P&L calendar."""
    days: dict[str, dict[str, Any]] = {}
    for t in trades:
        d = _local(int(t["close_ms"]), tz_min).strftime("%Y-%m-%d")
        x = days.setdefault(d, {"date": d, "net": 0.0, "trades": 0, "wins": 0, "r": 0.0})
        x["net"] += t["net"] or 0.0
        x["trades"] += 1
        x["wins"] += 1 if (t["net"] or 0) > 0 else 0
        x["r"] += t["r_multiple"] or 0.0
    weeks: dict[str, dict[str, Any]] = {}
    for x in days.values():
        x["net"], x["r"] = round(x["net"], 2), round(x["r"], 2)
        from datetime import date
        y, w, _ = date.fromisoformat(x["date"]).isocalendar()
        k = f"{y}-W{w:02d}"
        wk = weeks.setdefault(k, {"week": k, "net": 0.0, "trades": 0, "days": 0, "green_days": 0})
        wk["net"] = round(wk["net"] + x["net"], 2)
        wk["trades"] += x["trades"]
        wk["days"] += 1
        wk["green_days"] += 1 if x["net"] > 0 else 0
    dn = [x["net"] for x in days.values()]
    return {"days": sorted(days.values(), key=lambda x: x["date"]), "weeks": sorted(weeks.values(), key=lambda x: x["week"]),
            "best_day": max(dn) if dn else None, "worst_day": min(dn) if dn else None,
            "green_days": sum(1 for v in dn if v > 0), "red_days": sum(1 for v in dn if v < 0)}


def breakdown(trades: list[dict[str, Any]], tz_min: int = 0) -> dict[str, list[dict[str, Any]]]:
    """Results grouped by setup, symbol, weekday, hour of entry, side and whether the plan was followed."""
    def key_fns() -> dict[str, Any]:
        return {
            "setup": lambda t: t.get("setup") or t.get("strategy") or "(no setup)",
            "symbol": lambda t: t["symbol"],
            "weekday": lambda t: _WD[_local(int(t["open_ms"] or t["close_ms"]), tz_min).weekday()],
            "hour": lambda t: f"{_local(int(t['open_ms'] or t['close_ms']), tz_min).hour:02d}:00",
            "side": lambda t: t["side"],
            "plan": lambda t: {1: "followed the plan", 0: "broke the plan"}.get(t.get("plan_followed"), "not marked"),
        }
    out: dict[str, list[dict[str, Any]]] = {}
    for name, fn in key_fns().items():
        groups: dict[str, list[dict[str, Any]]] = {}
        for t in trades:
            groups.setdefault(str(fn(t)), []).append(t)
        rows = []
        for k, g in groups.items():
            st = stats([dict(x, status="closed") for x in g])
            rows.append({"key": k, **st})
        order = list(_WD) if name == "weekday" else None
        rows.sort(key=(lambda r: order.index(r["key"])) if order else (lambda r: (r["key"] if name == "hour" else -abs(r.get("net", 0)))))
        out[name] = rows
    return out
