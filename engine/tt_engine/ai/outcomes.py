"""What became of the AI's trade proposals: the real trade for an accepted one, a shadow trade for one he rejected.

Accepted proposal  ->  orders.proposal_id -> orders.position_ticket -> trades(account_id, position_id): the real
                       result (R multiple and net from the journal) once the trade is closed.
Rejected/expired   ->  a shadow trade worked out from the broker's own bars after the proposal: market orders fill at
                       the first bar's open, limit/stop orders when price reaches the entry within FILL_WINDOW; then
                       whichever of SL and TP is touched first decides (both in one bar counts as the SL, the
                       conservative reading); without a TP, or when neither is hit within HORIZON, the close at the
                       horizon gives the R multiple.

The summary compares the two groups: how often the AI's proposals would have won, his own trades from them, the
ones he passed on, and the "filter edge" (average R taken minus average R passed on), by model too.
Nothing here places, changes or closes anything: it only reads proposals, orders, trades and bars.
"""
from __future__ import annotations

import json
from collections import defaultdict
from typing import Any, Awaitable, Callable, Optional

from ..db import Store, now_ms

FILL_WINDOW_MS = 24 * 3600 * 1000
HORIZON_MS = 5 * 86_400_000
SHOWN_EXPIRES_MS = 30 * 60_000   # a card nobody decided on counts as passed on after 30 minutes (accept refuses then)
BAR_TF = "5"
BE_BAND_R = 0.05

SCHEMA = """
CREATE TABLE IF NOT EXISTS ai_proposal_outcomes (
    proposal_id TEXT PRIMARY KEY,
    account_id TEXT,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    order_type TEXT NOT NULL,
    entry REAL, sl REAL, tp REAL,
    created_ms INTEGER NOT NULL,
    decision TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('real','shadow')),
    provider TEXT, model TEXT, skill TEXT,
    position_id INTEGER,
    status TEXT NOT NULL DEFAULT 'open',
    fill_price REAL, exit_price REAL,
    r_multiple REAL, net REAL,
    outcome TEXT,
    checked_ms INTEGER
);
"""

BarsFn = Callable[[str, str, str, int, int], Awaitable[list[dict[str, Any]]]]


def r_outcome(r: Optional[float]) -> Optional[str]:
    if r is None:
        return None
    return "win" if r > BE_BAND_R else "loss" if r < -BE_BAND_R else "breakeven"


def shadow_result(p: dict[str, Any], bars: list[dict[str, Any]], now: int) -> Optional[dict[str, Any]]:
    """Hypothetical result of a proposal from the bars after it (open time >= created). None = not decided yet."""
    side, typ = p["side"], p["order_type"]
    sl, tp = p.get("sl"), p.get("tp")
    after = [b for b in bars if b["time"] >= p["created_ms"]]
    if not after or sl is None:
        return None if now - p["created_ms"] < HORIZON_MS + 7 * 86_400_000 else {"status": "no_data"}
    fill_i, fill = None, None
    if typ == "market":
        fill_i, fill = 0, after[0]["open"]
    else:
        entry = p.get("entry")
        if entry is None:
            return {"status": "no_data"}
        for i, b in enumerate(after):
            if b["time"] - p["created_ms"] > FILL_WINDOW_MS:
                break
            if b["low"] <= entry <= b["high"] or (typ == "stop" and ((side == "buy" and b["high"] >= entry) or
                                                                       (side == "sell" and b["low"] <= entry))):
                fill_i, fill = i, entry
                break
        if fill is None:
            if after[-1]["time"] - p["created_ms"] >= FILL_WINDOW_MS or now - p["created_ms"] > FILL_WINDOW_MS + 86_400_000:
                return {"status": "scored", "outcome": "no_fill", "r_multiple": None, "fill_price": None,
                        "exit_price": None}
            return None
    risk = abs(fill - sl)
    if risk <= 0 or (side == "buy" and sl >= fill) or (side == "sell" and sl <= fill):
        return {"status": "no_data"}
    sign = 1 if side == "buy" else -1
    end = p["created_ms"] + HORIZON_MS
    for b in after[fill_i:]:
        if b["time"] >= end:
            break
        hit_sl = b["low"] <= sl if side == "buy" else b["high"] >= sl
        hit_tp = tp is not None and (b["high"] >= tp if side == "buy" else b["low"] <= tp)
        if hit_sl:  # SL first, also when both are inside one bar
            return {"status": "scored", "outcome": "loss", "r_multiple": -1.0, "fill_price": fill, "exit_price": sl}
        if hit_tp:
            r = round(sign * (tp - fill) / risk, 3)
            return {"status": "scored", "outcome": r_outcome(r), "r_multiple": r, "fill_price": fill, "exit_price": tp}
    if after[-1]["time"] < end - 15 * 60_000 and now < end + 7 * 86_400_000:
        return None  # the horizon has not passed in the bars yet
    last = [b for b in after[fill_i:] if b["time"] < end] or after[fill_i:fill_i + 1]
    close = last[-1]["close"]
    r = round(sign * (close - fill) / risk, 3)
    return {"status": "scored", "outcome": r_outcome(r), "r_multiple": r, "fill_price": fill, "exit_price": close}


class ProposalOutcomes:
    def __init__(self, store: Store):
        self.store = store
        store.executescript(SCHEMA)

    def _sync(self, now: int) -> int:
        """Adds decided (or unanswered, older than 30 minutes) proposals that are not tracked yet."""
        have = {r["proposal_id"] for r in self.store.query("SELECT proposal_id FROM ai_proposal_outcomes")}
        added = 0
        for r in self.store.query("SELECT * FROM proposals ORDER BY created_ms"):
            if r["id"] in have:
                continue
            status = r["status"]
            if status == "shown" and now - r["created_ms"] > SHOWN_EXPIRES_MS:
                status = "expired"
            if status not in ("accepted", "rejected", "expired"):
                continue  # shown (still deciding) or failed (the order never went out)
            try:
                b = json.loads(r["body"] or "{}")
            except ValueError:
                continue
            ai = b.get("ai") or {}
            self.store.execute(
                "INSERT INTO ai_proposal_outcomes(proposal_id,account_id,symbol,side,order_type,entry,sl,tp,created_ms,"
                "decision,kind,provider,model,skill) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (r["id"], r["account_id"], str(b.get("symbol") or ""), str(b.get("side") or "buy"),
                 str(b.get("order_type") or "market"), b.get("entry"), b.get("sl"), b.get("tp"), r["created_ms"], status,
                 "real" if status == "accepted" else "shadow", ai.get("provider") or None, ai.get("model") or None,
                 ai.get("skill") or None))
            added += 1
        return added

    async def check(self, bars_fn: BarsFn, now: Optional[int] = None) -> dict[str, Any]:
        """Links accepted proposals to their trades and scores shadow trades whose result is known now.
        bars_fn(account_id, symbol, timeframe, from_ms, to_ms)."""
        now = now or now_ms()
        added = self._sync(now)
        linked = scored = failed = 0
        for o in self.store.query("SELECT * FROM ai_proposal_outcomes WHERE status='open'"):
            if o["kind"] == "real":
                order = self.store.one("SELECT position_ticket, fill_price FROM orders WHERE proposal_id=? "
                                       "AND position_ticket IS NOT NULL ORDER BY id DESC LIMIT 1", (o["proposal_id"],))
                if order is None:
                    if now - o["created_ms"] > 2 * 86_400_000:  # never filled (a pending order cancelled, a refusal)
                        self.store.execute("UPDATE ai_proposal_outcomes SET status='scored', outcome='no_fill', checked_ms=? "
                                           "WHERE proposal_id=?", (now, o["proposal_id"]))
                    continue
                t = self.store.one("SELECT * FROM trades WHERE account_id=? AND position_id=?",
                                   (o["account_id"], order["position_ticket"]))
                self.store.execute("UPDATE ai_proposal_outcomes SET position_id=?, fill_price=?, checked_ms=? WHERE proposal_id=?",
                                   (order["position_ticket"], (t or {}).get("avg_entry") or order["fill_price"], now,
                                    o["proposal_id"]))
                linked += 1
                if t and t["status"] == "closed":
                    r = t["r_multiple"]
                    out = r_outcome(r) if r is not None else ("win" if (t["net"] or 0) > 0 else "loss" if (t["net"] or 0) < 0
                                                              else "breakeven")
                    self.store.execute("UPDATE ai_proposal_outcomes SET status='scored', exit_price=?, r_multiple=?, net=?, "
                                       "outcome=?, checked_ms=? WHERE proposal_id=?",
                                       (t["avg_exit"], r, t["net"], out, now, o["proposal_id"]))
                    scored += 1
                continue
            try:
                bars = await bars_fn(o["account_id"] or "", o["symbol"], BAR_TF, o["created_ms"] - 5 * 60_000,
                                     min(now, o["created_ms"] + HORIZON_MS + 3600_000))
            except Exception:  # noqa: BLE001 - broker offline: try again next time
                failed += 1
                continue
            res = shadow_result(o, bars or [], now)
            if res is None:
                continue
            self.store.execute("UPDATE ai_proposal_outcomes SET status=?, outcome=?, r_multiple=?, fill_price=?, exit_price=?, "
                               "checked_ms=? WHERE proposal_id=?",
                               (res["status"], res.get("outcome"), res.get("r_multiple"), res.get("fill_price"),
                                res.get("exit_price"), now, o["proposal_id"]))
            scored += 1
        return {"added": added, "linked": linked, "scored": scored, "failed": failed}

    def list(self, limit: int = 100) -> list[dict[str, Any]]:
        return self.store.query("SELECT * FROM ai_proposal_outcomes ORDER BY created_ms DESC LIMIT ?",
                                (max(1, min(limit, 500)),))

    def summary(self) -> dict[str, Any]:
        rows = self.store.query("SELECT * FROM ai_proposal_outcomes")

        def agg(items: list[dict[str, Any]]) -> dict[str, Any]:
            done = [r for r in items if r["status"] == "scored" and r["outcome"] in ("win", "loss", "breakeven")]
            rs = [r["r_multiple"] for r in done if r["r_multiple"] is not None]
            wins = sum(1 for r in done if r["outcome"] == "win")
            return {"n": len(items), "scored": len(done), "wins": wins,
                    "hit_rate": round(wins / len(done), 3) if done else None,
                    "avg_r": round(sum(rs) / len(rs), 3) if rs else None,
                    "open": sum(1 for r in items if r["status"] == "open"),
                    "no_fill": sum(1 for r in items if r["outcome"] == "no_fill")}

        real = agg([r for r in rows if r["kind"] == "real"])
        shadow = agg([r for r in rows if r["kind"] == "shadow"])
        allp = agg(rows)
        edge = None
        if real["avg_r"] is not None and shadow["avg_r"] is not None:
            edge = round(real["avg_r"] - shadow["avg_r"], 3)
        groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        for r in rows:
            groups[(r["provider"] or "unknown", r["model"] or "")].append(r)
        by_model = [{"provider": p, "model": m, **agg(v)} for (p, m), v in sorted(groups.items())]
        return {"all": allp, "taken": real, "passed": shadow, "filter_edge_r": edge, "by_model": by_model,
                "note": "taken = proposals you accepted (the journal trade); passed = rejected or expired, scored as "
                        "shadow trades from bars (SL first when SL and TP are in one bar). filter_edge_r = avg R taken "
                        "minus avg R passed: above 0 means your filtering adds value."}
