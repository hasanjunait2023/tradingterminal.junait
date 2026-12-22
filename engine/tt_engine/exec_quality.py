"""Execution quality report: how fast orders reach the broker and what the fills cost.

Built only from what the terminal already stores for every order it sends (`orders` table):
`price` (the decision price: the ask/bid the risk check used for a market order, the requested price
for a pending one), `fill_price`, `t_ui` (the click in the app), `t_engine` (the order arrived in the
engine), `t_broker_ack` (the broker answered), `retcode`, `status`, `message`. Pending orders that
filled later take their fill from the first "in" deal of their position.

Figures
- Round trip, three legs, in ms: UI -> engine (`t_engine - t_ui`), engine -> broker ack
  (`t_broker_ack - t_engine`, includes the risk check and the broker call) and the total click -> ack
  (`t_broker_ack - t_ui`, or from `t_engine` where the order came without a UI time: AI, copier,
  hotkeys from elsewhere). Values below 0 or above 2 min are left out (a phone with its own clock).
  p50/p95 by nearest rank.
- Slippage = fill vs decision price, signed so that NEGATIVE IS WORSE for the trader:
  buy: price - fill, sell: fill - price. In pips (planner.pip_size: 0.1 on gold, 10 points on 3/5-digit
  quotes, one point otherwise) and in account money (price move / tick_size * tick_value * volume).
- Rejects: orders with status rejected or unknown, grouped by retcode and the broker's message.

Groups: account, symbol, session and hour.
Sessions are fixed UTC hours, one bucket per hour (no overlaps), so every order lands in exactly one:
    Asia     21:00-07:00 UTC  (Sydney + Tokyo)
    London   07:00-12:00 UTC
    New York 12:00-21:00 UTC  (the London/New York overlap counts as New York)
Hours are the hour of day the order was sent, in the time zone the app passes (`tz_min`, east of UTC).

Simulator accounts (platform "sim") never reach a real broker: their figures are kept apart
(`sim`) so they never mix into the real ones (`real`); the app shows them under a "Simulator" label.
"""
from __future__ import annotations

import math
from typing import Any, Callable, Iterable, Optional

from .db import now_ms
from .planner import pip_size

MAX_LEG_MS = 120_000
SESSIONS = (("Asia", 21, 7), ("London", 7, 12), ("New York", 12, 21))
SESSION_DOC = "Asia 21:00-07:00, London 07:00-12:00, New York 12:00-21:00 (UTC; the London/New York overlap counts as New York)"
REJECT_STATUSES = ("rejected", "unknown")
FILLED_STATUSES = ("filled",)


def session_of(t_ms: int) -> str:
    h = (int(t_ms) // 3_600_000) % 24
    for name, a, z in SESSIONS:
        if (a <= h < z) if a < z else (h >= a or h < z):
            return name
    return "Asia"  # unreachable: the buckets cover all 24 hours


def pct(xs: list[float], q: float) -> Optional[float]:
    """Nearest-rank percentile (the same rule as the account latency figures)."""
    if not xs:
        return None
    s = sorted(xs)
    return round(s[min(len(s) - 1, max(0, math.ceil(q * len(s)) - 1))], 1)


def _leg(a: Any, b: Any) -> Optional[float]:
    if a is None or b is None:
        return None
    d = float(b) - float(a)
    return d if 0 <= d <= MAX_LEG_MS else None


def legs(o: dict[str, Any]) -> dict[str, Optional[float]]:
    t_ui, t_eng, t_ack = o.get("t_ui"), o.get("t_engine"), o.get("t_broker_ack")
    total = _leg(t_ui, t_ack) if t_ui is not None else _leg(t_eng, t_ack)
    return {"ui_engine": _leg(t_ui, t_eng), "engine_broker": _leg(t_eng, t_ack), "total": total}


def slippage(side: str, decision: Optional[float], fill: Optional[float], volume: Optional[float],
             inst: Any = None) -> Optional[dict[str, Optional[float]]]:
    """Signed slippage of one fill (negative = worse). None without both prices."""
    if decision is None or fill is None or not decision or not fill:
        return None
    diff = (float(decision) - float(fill)) if side == "buy" else (float(fill) - float(decision))
    out: dict[str, Optional[float]] = {"price": round(diff, 10), "pips": None, "money": None}
    if inst is not None:
        try:
            out["pips"] = round(diff / pip_size(inst), 2)
            if volume:
                out["money"] = round(diff / inst.tick_size * inst.tick_value * float(volume), 2)
        except (ZeroDivisionError, AttributeError, TypeError):
            pass
    return out


def enrich(o: dict[str, Any], inst: Any = None, deal_fill: Optional[tuple[float, float]] = None) -> dict[str, Any]:
    """One order row with its legs, session, fill and slippage worked out."""
    fill = o.get("fill_price")
    vol = o.get("volume")
    if fill is None and deal_fill is not None and o.get("type") != "market":
        fill, vol = deal_fill
    slip = slippage(o.get("side", "buy"), o.get("price"), fill, vol, inst) if fill is not None else None
    t = int(o.get("t_engine") or o.get("created_ms") or 0)
    return {**o, "fill": fill, "legs": legs(o), "slip": slip, "session": session_of(t), "t": t,
            "rejected": o.get("status") in REJECT_STATUSES}


def _stats(rows: list[dict[str, Any]]) -> dict[str, Any]:
    tot = [r["legs"]["total"] for r in rows if r["legs"]["total"] is not None]
    ui = [r["legs"]["ui_engine"] for r in rows if r["legs"]["ui_engine"] is not None]
    br = [r["legs"]["engine_broker"] for r in rows if r["legs"]["engine_broker"] is not None]
    sl = [r["slip"] for r in rows if r["slip"]]
    pips = [s["pips"] for s in sl if s["pips"] is not None]
    money = [s["money"] for s in sl if s["money"] is not None]
    return {
        "count": len(rows),
        "filled": sum(1 for r in rows if r.get("fill") is not None),
        "rejected": sum(1 for r in rows if r["rejected"]),
        "rt_p50": pct(tot, 0.5), "rt_p95": pct(tot, 0.95), "rt_n": len(tot),
        "ui_p50": pct(ui, 0.5), "ui_p95": pct(ui, 0.95),
        "broker_p50": pct(br, 0.5), "broker_p95": pct(br, 0.95),
        "slip_n": len(sl),
        "slip_avg_pips": round(sum(pips) / len(pips), 2) if pips else None,
        "slip_p50_pips": pct(pips, 0.5),
        "slip_worst_pips": round(min(pips), 2) if pips else None,
        "slip_money": round(sum(money), 2) if money else None,
        "slip_worse_n": sum(1 for s in sl if s["price"] < 0),
        "slip_better_n": sum(1 for s in sl if s["price"] > 0),
    }


def _group(rows: list[dict[str, Any]], key: Callable[[dict[str, Any]], Any]) -> list[dict[str, Any]]:
    by: dict[Any, list[dict[str, Any]]] = {}
    for r in rows:
        by.setdefault(key(r), []).append(r)
    return [{"key": k, **_stats(v)} for k, v in by.items()]


def rejects(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    by: dict[tuple[Any, str], dict[str, Any]] = {}
    for r in rows:
        if not r["rejected"]:
            continue
        reason = (r.get("message") or r.get("status") or "").strip()[:120]
        k = (r.get("retcode"), reason)
        g = by.setdefault(k, {"retcode": r.get("retcode"), "reason": reason, "count": 0, "last_ms": 0, "symbols": set()})
        g["count"] += 1
        g["last_ms"] = max(g["last_ms"], r["t"])
        g["symbols"].add(r.get("symbol"))
    out = [{**g, "symbols": sorted(s for s in g["symbols"] if s)} for g in by.values()]
    return sorted(out, key=lambda g: (-g["count"], -g["last_ms"]))


def summarize(rows: list[dict[str, Any]], tz_min: int = 0) -> dict[str, Any]:
    order = {name: i for i, (name, _, _) in enumerate(SESSIONS)}
    hours = _group(rows, lambda r: ((r["t"] + tz_min * 60_000) // 3_600_000) % 24)
    return {
        **_stats(rows),
        "by_account": sorted(_group(rows, lambda r: r.get("account_id")), key=lambda g: -g["count"]),
        "by_symbol": sorted(_group(rows, lambda r: r.get("symbol")), key=lambda g: -g["count"]),
        "by_session": sorted(_group(rows, lambda r: r["session"]), key=lambda g: order.get(g["key"], 9)),
        "by_hour": sorted(hours, key=lambda g: g["key"]),
        "by_type": sorted(_group(rows, lambda r: "market" if r.get("type") == "market" else "pending"), key=lambda g: g["key"]),
        "rejects": rejects(rows),
        "recent": [_recent(r) for r in sorted(rows, key=lambda r: -r["t"])[:25]],
    }


def _recent(r: dict[str, Any]) -> dict[str, Any]:
    s = r["slip"] or {}
    return {"client_order_id": r.get("client_order_id"), "account_id": r.get("account_id"), "symbol": r.get("symbol"),
            "side": r.get("side"), "type": r.get("type"), "status": r.get("status"), "retcode": r.get("retcode"),
            "message": (r.get("message") or "")[:120], "t": r["t"], "price": r.get("price"), "fill": r.get("fill"),
            "volume": r.get("volume"), "rt_ms": r["legs"]["total"], "slip_pips": s.get("pips"), "slip_money": s.get("money")}


def report(orders: list[dict[str, Any]], is_sim: Callable[[str], bool],
           inst_for: Callable[[str, str], Any] = lambda a, s: None,
           deal_fill: Callable[[dict[str, Any]], Optional[tuple[float, float]]] = lambda o: None,
           tz_min: int = 0) -> dict[str, Any]:
    real, sim = [], []
    for o in orders:
        e = enrich(o, inst_for(o["account_id"], o.get("broker_symbol") or o["symbol"]), deal_fill(o))
        (sim if is_sim(o["account_id"]) else real).append(e)
    return {"real": summarize(real, tz_min), "sim": summarize(sim, tz_min), "sessions": SESSION_DOC,
            "slippage_sign": "negative = worse for you", "max_leg_ms": MAX_LEG_MS}


# ----- store + engine -----------------------------------------------------------------------------
def load_orders(store: Any, account_id: Optional[str], since_ms: int) -> list[dict[str, Any]]:
    q = ("SELECT client_order_id, account_id, symbol, broker_symbol, side, type, volume, price, status, source, "
         "retcode, message, fill_price, position_ticket, t_ui, t_engine, t_broker_ack, created_ms FROM orders "
         "WHERE created_ms >= ?")
    args: list[Any] = [since_ms]
    if account_id:
        q += " AND account_id = ?"
        args.append(account_id)
    return store.query(q + " ORDER BY created_ms LIMIT 20000", tuple(args))


def deal_fills(store: Any, orders: list[dict[str, Any]]) -> dict[tuple[str, int], tuple[float, float]]:
    """First 'in' deal (price, volume) of each pending order's position."""
    want = [(o["account_id"], int(o["position_ticket"])) for o in orders
            if o.get("type") != "market" and o.get("fill_price") is None and o.get("position_ticket")]
    out: dict[tuple[str, int], tuple[float, float]] = {}
    for acc, pid in want:
        d = store.one("SELECT price, volume FROM deals WHERE account_id=? AND position_id=? AND entry='in' "
                      "ORDER BY time_ms, deal_id LIMIT 1", (acc, pid))
        if d:
            out[(acc, pid)] = (float(d["price"]), float(d["volume"]))
    return out


async def build(engine: Any, account_id: Optional[str], since_ms: Optional[int], tz_min: int = 0) -> dict[str, Any]:
    since = int(since_ms if since_ms is not None else now_ms() - 30 * 86_400_000)
    orders = load_orders(engine.store, account_id, since)
    fills = deal_fills(engine.store, orders)
    cfgs = {c.id: c for c in getattr(getattr(engine, "settings", None), "accounts", []) or []}
    insts: dict[tuple[str, str], Any] = {}
    for o in orders:  # instrument facts for pips and money; only from accounts that are connected now
        key = (o["account_id"], o.get("broker_symbol") or o["symbol"])
        if key in insts:
            continue
        insts[key] = None
        rt = (getattr(engine, "accounts", {}) or {}).get(o["account_id"])
        if rt is None or getattr(rt, "status", "") != "connected":
            cached = getattr(rt, "instruments", {}).get(key[1]) if rt is not None else None
            insts[key] = cached
            continue
        try:
            insts[key] = await engine.instrument(rt, key[1])
        except Exception:  # noqa: BLE001 - a symbol the broker dropped: price slippage still shows
            insts[key] = None
    out = report(orders, lambda a: getattr(cfgs.get(a), "platform", "") == "sim",
                 lambda a, s: insts.get((a, s)),
                 lambda o: fills.get((o["account_id"], int(o["position_ticket"]))) if o.get("position_ticket") else None,
                 tz_min)
    out.update(account_id=account_id, since_ms=since, currency=_currency(engine, account_id))
    return out


def _currency(engine: Any, account_id: Optional[str]) -> Optional[str]:
    rt = (getattr(engine, "accounts", {}) or {}).get(account_id) if account_id else None
    info = getattr(rt, "info", None)
    return getattr(info, "currency", None)


def register(app: Any, engine: Any, deps: list[Any]) -> None:
    from fastapi import Query

    @app.get("/journal/exec-quality", dependencies=deps)
    async def exec_quality(account: Optional[str] = Query(None, max_length=80), since: Optional[int] = Query(None, ge=0),
                           tz_min: int = Query(0, ge=-840, le=840)):
        return await build(engine, account or None, since, tz_min)
