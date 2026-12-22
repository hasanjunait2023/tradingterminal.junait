"""Missed-trade log: setups he saw and did not take, with what would have happened.

The outcome is read from bars after the setup time: the trade "fills" when price reaches the
planned entry (at once when no entry is given), then whichever of SL and TP price reaches first
decides it. A bar that touches both is counted as the stop (the cautious reading) and flagged.
"""
from __future__ import annotations

import json
from typing import Any, Optional

from .db import Store, now_ms

SCHEMA = """
CREATE TABLE IF NOT EXISTS missed_trades (
    id INTEGER PRIMARY KEY,
    account_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL CHECK (side IN ('buy','sell')),
    time_ms INTEGER NOT NULL,
    timeframe TEXT,
    playbook TEXT,
    entry REAL, sl REAL NOT NULL, tp REAL,
    reason TEXT, notes TEXT,
    outcome TEXT,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS missed_time ON missed_trades(account_id, time_ms);
"""
FIELDS = ("symbol", "side", "time_ms", "timeframe", "playbook", "entry", "sl", "tp", "reason", "notes")
REASONS = ("hesitated", "not at desk", "risk limit", "unsure of setup", "news", "already in a trade", "other")


def ensure(store: Store) -> None:
    """Create the table once per store (Store.reopen re-runs the script after a restore)."""
    if SCHEMA not in getattr(store, "_scripts", []):
        store.executescript(SCHEMA)


def check_levels(side: str, entry: Optional[float], sl: float, tp: Optional[float]) -> None:
    if entry is not None:
        if side == "buy" and not sl < entry:
            raise ValueError("for a buy the stop loss must be below the entry")
        if side == "sell" and not sl > entry:
            raise ValueError("for a sell the stop loss must be above the entry")
        if tp is not None and ((side == "buy" and not tp > entry) or (side == "sell" and not tp < entry)):
            raise ValueError("the take profit must be on the profit side of the entry")
    elif tp is not None and ((side == "buy" and not tp > sl) or (side == "sell" and not tp < sl)):
        raise ValueError("the take profit must be on the other side of the stop loss")


def outcome(bars: list[dict[str, Any]], side: str, time_ms: int, entry: Optional[float], sl: float,
            tp: Optional[float], horizon_ms: int = 5 * 86_400_000) -> dict[str, Any]:
    """What the plan would have done, from bars (dicts with time, open, high, low, close) that start
    at or after the setup time. Results are in R (the planned risk = 1R)."""
    bs = sorted((b for b in bars if time_ms <= b["time"] <= time_ms + horizon_ms), key=lambda b: b["time"])
    if not bs:
        return {"result": "no_data", "r": None, "detail": "no price data after the setup time"}
    buy = side == "buy"
    fill = entry if entry is not None else bs[0]["open"]
    risk = abs(fill - sl)
    if risk <= 0:
        return {"result": "invalid", "r": None, "detail": "entry and stop loss are the same price"}
    filled_at: Optional[int] = None
    mfe = mae = 0.0
    for b in bs:
        if filled_at is None:
            if entry is None or b["low"] <= entry <= b["high"]:
                filled_at = b["time"]
            else:
                continue
        hi, lo = b["high"], b["low"]
        fav, adv = ((hi - fill), (fill - lo)) if buy else ((fill - lo), (hi - fill))
        mfe, mae = max(mfe, fav / risk), max(mae, adv / risk)
        hit_sl = lo <= sl if buy else hi >= sl
        hit_tp = tp is not None and (hi >= tp if buy else lo <= tp)
        if hit_sl:
            return {"result": "sl", "r": -1.0, "filled_ms": filled_at, "exit_ms": b["time"], "fill": fill,
                    "both_in_bar": bool(hit_tp), "mfe_r": round(mfe, 2), "mae_r": round(min(mae, 1.0), 2),
                    "detail": "stop loss first" + (" (both levels in one bar: counted as the stop)" if hit_tp else "")}
        if hit_tp:
            r = abs(tp - fill) / risk
            return {"result": "tp", "r": round(r, 2), "filled_ms": filled_at, "exit_ms": b["time"], "fill": fill,
                    "both_in_bar": False, "mfe_r": round(max(mfe, r), 2), "mae_r": round(mae, 2),
                    "detail": f"take profit first (+{r:.2f}R)"}
    if filled_at is None:
        return {"result": "not_triggered", "r": 0.0, "detail": "price never reached the entry"}
    last = bs[-1]["close"]
    open_r = ((last - fill) if buy else (fill - last)) / risk
    return {"result": "open", "r": round(open_r, 2), "filled_ms": filled_at, "fill": fill, "mfe_r": round(mfe, 2),
            "mae_r": round(mae, 2), "detail": f"neither level reached yet ({open_r:+.2f}R at the last bar)"}


def _row(r: dict[str, Any]) -> dict[str, Any]:
    out = dict(r)
    try:
        out["outcome"] = json.loads(r["outcome"]) if r.get("outcome") else None
    except ValueError:
        out["outcome"] = None
    return out


def create(store: Store, account_id: str, fields: dict[str, Any]) -> dict[str, Any]:
    ensure(store)
    f = {k: fields.get(k) for k in FIELDS}
    check_levels(f["side"], f["entry"], f["sl"], f["tp"])
    t = now_ms()
    cur = store.execute(
        "INSERT INTO missed_trades(account_id,symbol,side,time_ms,timeframe,playbook,entry,sl,tp,reason,notes,created_ms,"
        "updated_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (account_id, f["symbol"], f["side"], int(f["time_ms"]), f["timeframe"], f["playbook"], f["entry"], f["sl"], f["tp"],
         f["reason"], f["notes"], t, t))
    return get(store, int(cur.lastrowid))  # type: ignore[return-value]


def get(store: Store, mid: int) -> Optional[dict[str, Any]]:
    ensure(store)
    r = store.one("SELECT * FROM missed_trades WHERE id=?", (mid,))
    return _row(r) if r else None


def update(store: Store, mid: int, fields: dict[str, Any]) -> Optional[dict[str, Any]]:
    cur = get(store, mid)
    if not cur:
        return None
    new = {k: (fields[k] if k in fields else cur[k]) for k in FIELDS}
    check_levels(new["side"], new["entry"], new["sl"], new["tp"])
    levels_changed = any(new[k] != cur[k] for k in ("symbol", "side", "time_ms", "entry", "sl", "tp"))
    store.execute(
        "UPDATE missed_trades SET symbol=?,side=?,time_ms=?,timeframe=?,playbook=?,entry=?,sl=?,tp=?,reason=?,notes=?,"
        "updated_ms=?" + (",outcome=NULL" if levels_changed else "") + " WHERE id=?",
        (new["symbol"], new["side"], int(new["time_ms"]), new["timeframe"], new["playbook"], new["entry"], new["sl"],
         new["tp"], new["reason"], new["notes"], now_ms(), mid))
    return get(store, mid)


def delete(store: Store, mid: int) -> bool:
    ensure(store)
    return store.execute("DELETE FROM missed_trades WHERE id=?", (mid,)).rowcount > 0


def set_outcome(store: Store, mid: int, out: dict[str, Any]) -> None:
    store.execute("UPDATE missed_trades SET outcome=? WHERE id=?", (json.dumps({**out, "checked_ms": now_ms()}), mid))


def list_missed(store: Store, account_id: Optional[str] = None, from_ms: int = 0, to_ms: int = 2**62,
                limit: int = 500) -> list[dict[str, Any]]:
    ensure(store)
    sql = "SELECT * FROM missed_trades WHERE time_ms BETWEEN ? AND ?"
    params: list[Any] = [from_ms, to_ms]
    if account_id:
        sql += " AND account_id=?"
        params.append(account_id)
    return [_row(r) for r in store.query(sql + " ORDER BY time_ms DESC LIMIT ?", params + [limit])]


def summary(rows: list[dict[str, Any]]) -> dict[str, Any]:
    done = [r for r in rows if r.get("outcome") and r["outcome"].get("result") in ("tp", "sl")]
    rs = [r["outcome"]["r"] for r in done]
    by_reason: dict[str, int] = {}
    for r in rows:
        k = r.get("reason") or "(no reason)"
        by_reason[k] = by_reason.get(k, 0) + 1
    return {"count": len(rows), "decided": len(done), "would_win": sum(1 for x in rs if x > 0),
            "would_lose": sum(1 for x in rs if x < 0), "total_r": round(sum(rs), 2) if rs else 0.0,
            "by_reason": dict(sorted(by_reason.items(), key=lambda kv: -kv[1]))}
