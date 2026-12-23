"""What-if on past trades (ROADMAP 13, Edgewonk's "alternative strategies"): every closed journal trade is
replayed on one-minute bars with other exit rules, and the result is set against what he actually did.

    GET  /journal/whatif/presets          the preset rule sets the Journal > What-if tab offers
    POST /journal/whatif                  {rules | [rules...], since, until, filters, spread_pips, fallback_risk_pips}

How one trade is replayed (simulate):
- Same entry price, same size, same direction. 1R is his own initial stop distance (the first stop loss the
  terminal sent for that position). A trade without a known stop is left out ("no stop") unless the request
  gives fallback_risk_pips, which then stands in as the stop and as 1R (marked "assumed stop").
- Bars are bid prices (as MT5 gives them). A buy's exits are sells at the bid; a sell's exits are buys at the
  ask, so the spread is added to the bars for a sell. The spread is the median of the ticks the local data
  store kept around the trade, else the request's fixed spread_pips.
- The minute he entered is skipped: its high and low may come from before his fill.
- On each later bar, in this order: his own exit (exit "actual": the bar of his close minute ends the replay at
  his own average exit price), the time stop (exit at that bar's open), then the stop and the target. A bar
  that touches both the stop and the target is counted as the stop (the cautious reading) and flagged. A bar
  that opens beyond the stop fills at its open (worse); a target always fills at its price.
- After each bar closes, break-even (triggered by the bar's high/low) and trailing (from the bar's close; ATR
  and swing on closed bars of the rule's timeframe, built from M1) may move the stop, only ever tighter, and
  the new stop applies from the next bar on, like the engine's trade manager polling between bars.
- No exit by the end of the window (exit "rules": his close or the horizon, whichever is later): the last close.
- Missing data: no bars, a hole of more than 30 minutes (weekend hours not counted) between the entry and the
  first bar, or bars that end more than 30 minutes before the replay needs them -> "no data", left out and counted.
- R includes commission on both sides (the same money in R for his trade and the alternative); swap is left out.
"""
from __future__ import annotations

import asyncio
import functools
import logging
import math
import statistics
from typing import Any, Literal, Optional, Union

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .analysis import atr as atr_series
from .datastore import aggregate
from .exec_quality import SESSION_DOC, session_of
from .trade_manager import BreakEven, Trailing

log = logging.getLogger(__name__)
MIN = 60_000
HOUR = 3_600_000
HOLE_MS = 30 * MIN
MAX_TRADES = 500
# minute bars held in memory by one run: a trade needing more than MAX_TRADE_BARS (about 41 days) is left out as
# "no data", and once a run has read MAX_RUN_BARS the older trades are left out too (newest trades come first)
MAX_TRADE_BARS = 60_000
MAX_RUN_BARS = 1_000_000
FINITE = ConfigDict(allow_inf_nan=False)
TF_MINUTES = {"1": 1, "5": 5, "15": 15, "30": 30, "60": 60, "240": 240}


# ----- rules ----------------------------------------------------------------------------------------------
class SLRule(BaseModel):
    model_config = FINITE
    mode: Literal["actual", "r", "pips"] = "actual"
    value: Optional[float] = Field(None, gt=0, le=1_000_000)

    @model_validator(mode="after")
    def _v(self) -> "SLRule":
        if self.mode != "actual" and self.value is None:
            raise ValueError(f"a stop loss in {self.mode} needs a value")
        return self


class TPRule(BaseModel):
    model_config = FINITE
    mode: Literal["actual", "none", "r", "pips"] = "actual"
    value: Optional[float] = Field(None, gt=0, le=1_000_000)

    @model_validator(mode="after")
    def _v(self) -> "TPRule":
        if self.mode in ("r", "pips") and self.value is None:
            raise ValueError(f"a take profit in {self.mode} needs a value")
        return self


class WhatIfRules(BaseModel):
    model_config = FINITE
    name: str = Field("", max_length=40)
    sl: SLRule = Field(default_factory=SLRule)
    tp: TPRule = Field(default_factory=TPRule)
    break_even: Optional[BreakEven] = None
    trailing: Optional[Trailing] = None
    time_stop_hours: Optional[float] = Field(None, gt=0, le=168)
    # actual: if no rule has closed the trade by his own close, it ends where he closed it
    # rules: his close is ignored; the trade runs until a rule closes it or the horizon ends
    exit: Literal["actual", "rules"] = "actual"
    horizon_hours: float = Field(24.0, ge=1, le=168, description="exit rules: run up to this long after the entry")

    @model_validator(mode="after")
    def _v(self) -> "WhatIfRules":
        if self.trailing is not None and self.trailing.mode in ("atr", "swing") and self.trailing.timeframe not in TF_MINUTES:
            raise ValueError(f"trailing timeframe must be one of {', '.join(TF_MINUTES)} (minutes)")
        return self

    def lookback_ms(self) -> int:
        tr = self.trailing
        if tr is None or tr.mode == "pips":
            return MIN
        n = tr.atr_period * 3 + 2 if tr.mode == "atr" else tr.swing_bars + 1
        return n * TF_MINUTES[tr.timeframe] * MIN


PRESETS: list[dict[str, Any]] = [
    {"name": "BE at 1R", "break_even": {"trigger_r": 1.0, "offset_pips": 0}, "exit": "actual"},
    {"name": "TP 2R fixed", "tp": {"mode": "r", "value": 2.0}, "exit": "rules"},
    {"name": "Trail 1.5 ATR", "tp": {"mode": "none"},
     "trailing": {"mode": "atr", "atr_mult": 1.5, "atr_period": 14, "timeframe": "15"}, "exit": "rules"},
    {"name": "Time stop 4h", "time_stop_hours": 4.0, "exit": "rules"},
]


class WhatIfFilters(BaseModel):
    model_config = FINITE
    account_id: Optional[str] = Field(None, max_length=80)
    symbol: Optional[str] = Field(None, max_length=40)
    setup: Optional[str] = Field(None, max_length=60)
    session: Optional[Literal["Asia", "London", "New York"]] = None
    side: Optional[Literal["buy", "sell"]] = None


class WhatIfBody(BaseModel):
    model_config = FINITE
    rules: Union[WhatIfRules, list[WhatIfRules]]
    since: int = Field(0, ge=0)
    until: Optional[int] = Field(None, ge=0)
    filters: WhatIfFilters = Field(default_factory=WhatIfFilters)
    spread_pips: float = Field(0.0, ge=0, le=10_000, description="used when no stored ticks cover the trade")
    fallback_risk_pips: Optional[float] = Field(None, gt=0, le=1_000_000)

    @model_validator(mode="after")
    def _v(self) -> "WhatIfBody":
        rs = self.rules if isinstance(self.rules, list) else [self.rules]
        if not 1 <= len(rs) <= 4:
            raise ValueError("give 1 to 4 rule sets")
        return self

    def rule_sets(self) -> list[WhatIfRules]:
        return self.rules if isinstance(self.rules, list) else [self.rules]


# ----- data holes -----------------------------------------------------------------------------------------
def _weekend_ms(a: int, z: int) -> int:
    """Milliseconds of [a, z) that fall in the FX weekend, Friday 22:00 to Sunday 22:00 UTC."""
    if z <= a:
        return 0
    week = 7 * 86_400_000
    # 1970-01-02 was a Friday; its 22:00 UTC is the first weekend start on or after the epoch
    first = 86_400_000 + 22 * HOUR
    total = 0
    k = (a - first) // week
    while True:
        ws = first + k * week
        we = ws + 2 * 86_400_000
        if ws >= z:
            break
        total += max(0, min(z, we) - max(a, ws))
        k += 1
    return total


def _hole(a: int, z: int) -> bool:
    return (z - a) - _weekend_ms(a, z) > HOLE_MS


# ----- one trade ------------------------------------------------------------------------------------------
def _tighten(cur: Optional[float], lvl: Optional[float], sign: int) -> bool:
    return lvl is not None and math.isfinite(lvl) and (cur is None or (lvl - cur) * sign > 1e-12)


def simulate(trade: dict[str, Any], bars: list[dict[str, Any]], rules: WhatIfRules, pip: Optional[float],
             spread: float = 0.0, fallback_risk_pips: Optional[float] = None, now: Optional[int] = None) -> dict[str, Any]:
    """Replay one trade. trade: side, entry, sl (his first stop or None), tp, open_ms, close_ms, exit (his
    average exit), commission_r (>= 0, commission in R). Returns status ok / no_data / no_stop with r, actual_r."""
    side = trade["side"]
    sign = 1 if side == "buy" else -1
    entry = float(trade["entry"])
    his_sl = trade.get("sl")
    assumed = False
    if his_sl is None and fallback_risk_pips and pip:
        his_sl, assumed = entry - sign * fallback_risk_pips * pip, True
    if his_sl is None:
        return {"status": "no_stop", "r": None, "actual_r": None,
                "detail": "no stop loss known for this trade (placed outside the terminal?); set a fallback 1R in pips"}
    risk = abs(entry - float(his_sl))
    if risk <= 0:
        return {"status": "no_stop", "r": None, "actual_r": None, "detail": "the stop loss is at the entry price"}
    needs_pip = rules.sl.mode == "pips" or rules.tp.mode == "pips" or (rules.break_even and rules.break_even.trigger_pips) \
        or (rules.break_even and rules.break_even.offset_pips) or (rules.trailing and (
            rules.trailing.mode == "pips" or rules.trailing.buffer_pips or rules.trailing.start_pips is not None))
    if needs_pip and not pip:
        return {"status": "no_data", "r": None, "actual_r": None, "detail": "no pip size for this symbol (no instrument data)"}
    pip = pip or 0.0
    comm = float(trade.get("commission_r") or 0.0)
    open_ms, close_ms = int(trade["open_ms"]), int(trade["close_ms"])
    his_exit = float(trade["exit"])
    actual_r = round((his_exit - entry) * sign / risk - comm, 4)
    base = {"actual_r": actual_r, "risk": risk, "assumed_stop": assumed}

    # levels
    sl = float(his_sl) if rules.sl.mode == "actual" else \
        entry - sign * (rules.sl.value * risk if rules.sl.mode == "r" else rules.sl.value * pip)  # type: ignore[operator]
    tp_his = trade.get("tp")
    tp: Optional[float] = (float(tp_his) if tp_his else None) if rules.tp.mode == "actual" else None if rules.tp.mode == "none" \
        else entry + sign * (rules.tp.value * risk if rules.tp.mode == "r" else rules.tp.value * pip)  # type: ignore[operator]

    now = now if now is not None else close_ms + 400 * 86_400_000
    if rules.exit == "actual":
        end = close_ms
    else:
        end = min(max(close_ms, open_ms + int(rules.horizon_hours * HOUR)), now)
    first = open_ms // MIN * MIN + MIN  # skip the entry minute
    close_minute = close_ms // MIN * MIN
    run = sorted((b for b in bars if first <= b["time"] <= end), key=lambda b: b["time"])
    trade_long = close_ms - open_ms > 2 * MIN
    if not run and (trade_long or rules.exit == "rules"):
        return {**base, "status": "no_data", "r": None, "detail": "no price bars for this trade's time"}
    if run and _hole(open_ms, run[0]["time"]):
        return {**base, "status": "no_data", "r": None, "detail": "price bars start long after the entry"}

    # trailing on closed bars of its own timeframe (built from M1, pre-entry bars included)
    tr = rules.trailing
    tf_bars: list[dict[str, Any]] = []
    tf_atr: list[float] = []
    tf_ms = MIN
    if tr is not None and tr.mode in ("atr", "swing"):
        tf_ms = TF_MINUTES[tr.timeframe] * MIN
        tf_bars = aggregate(sorted((b for b in bars if b["time"] <= end), key=lambda b: b["time"]), TF_MINUTES[tr.timeframe])
        tf_atr = atr_series(tf_bars, tr.atr_period) if tr.mode == "atr" else []
    tf_i = 0  # number of tf bars closed so far

    sp = spread if side == "sell" else 0.0
    cur_sl, cur_tp = sl, tp
    sl_kind = "stop loss"
    be_done = False
    deadline = open_ms + int(rules.time_stop_hours * HOUR) if rules.time_stop_hours else None
    for b in run:
        t = int(b["time"])
        if rules.exit == "actual" and t >= close_minute:
            return {**base, "status": "ok", "r": actual_r, "reason": "your exit", "exit_ms": close_ms, "exit_price": his_exit,
                    "same_bar": False}
        o, h, lo, c = b["open"] + sp, b["high"] + sp, b["low"] + sp, b["close"] + sp
        if deadline is not None and t >= deadline:
            return _done(base, o, entry, sign, risk, comm, "time stop", t, False)
        hit_sl = cur_sl is not None and (lo <= cur_sl if sign > 0 else h >= cur_sl)
        hit_tp = cur_tp is not None and (h >= cur_tp if sign > 0 else lo <= cur_tp)
        if hit_sl:
            px = o if (o - cur_sl) * sign < 0 else cur_sl  # opened beyond the stop: filled at the open
            return _done(base, px, entry, sign, risk, comm, sl_kind, t, bool(hit_tp))
        if hit_tp:
            return _done(base, cur_tp, entry, sign, risk, comm, "take profit", t, False)
        # the bar has closed: break-even and trailing for the next bar
        be = rules.break_even
        if be is not None and not be_done:
            trig = be.trigger_r * risk if be.trigger_r is not None else float(be.trigger_pips or 0) * pip
            fav = (h - entry) if sign > 0 else (entry - lo)
            if fav >= trig - 1e-12:
                lvl = entry + sign * be.offset_pips * pip
                if not _tighten(cur_sl, lvl, sign):
                    be_done = True  # the stop is already at or past break-even
                elif (c - lvl) * sign > 0:  # never a stop at or beyond the price (the broker refuses it): next bar
                    cur_sl, sl_kind, be_done = lvl, "break-even stop", True
        if tr is not None:
            while tf_i < len(tf_bars) and tf_bars[tf_i]["time"] + tf_ms <= t + MIN:
                tf_i += 1
            lvl = _trail(tr, sign, c, entry, risk, pip, tf_bars[:tf_i], tf_atr[:tf_i], sp)
            if lvl is not None and (c - lvl) * sign > 0 and _tighten(cur_sl, lvl, sign) and \
                    (cur_sl is None or (lvl - cur_sl) * sign >= tr.step_pips * pip - 1e-12):
                cur_sl, sl_kind = lvl, "trailing stop"
    # nothing closed it inside the bars we have
    last_t = int(run[-1]["time"]) if run else open_ms
    need = end if rules.exit == "rules" else close_ms
    if _hole(last_t + MIN, need):
        return {**base, "status": "no_data", "r": None, "detail": "price bars end before the replay window does"}
    if rules.exit == "actual":
        return {**base, "status": "ok", "r": actual_r, "reason": "your exit", "exit_ms": close_ms, "exit_price": his_exit,
                "same_bar": False}
    px = run[-1]["close"] + sp if run else his_exit
    return _done(base, px, entry, sign, risk, comm, "open at horizon", last_t, False)


def _trail(tr: Trailing, sign: int, close: float, entry: float, risk: float, pip: float,
           tf_bars: list[dict[str, Any]], tf_atr: list[float], sp: float) -> Optional[float]:
    profit = (close - entry) * sign
    if tr.start_r is not None and profit < tr.start_r * risk - 1e-12:
        return None
    if tr.start_pips is not None and profit < tr.start_pips * pip - 1e-12:
        return None
    if tr.mode == "pips":
        return close - sign * float(tr.distance_pips or 0) * pip
    if tr.mode == "atr":
        if len(tf_atr) < tr.atr_period:
            return None
        a = tf_atr[-1]
        return close - sign * tr.atr_mult * a if a and math.isfinite(a) and a > 0 else None
    if len(tf_bars) < tr.swing_bars:
        return None
    last = tf_bars[-tr.swing_bars:]
    if sign > 0:
        return min(b["low"] for b in last) - tr.buffer_pips * pip
    return max(b["high"] for b in last) + sp + tr.buffer_pips * pip


def _done(base: dict[str, Any], px: float, entry: float, sign: int, risk: float, comm: float, reason: str, t: int,
          same_bar: bool) -> dict[str, Any]:
    return {**base, "status": "ok", "r": round((px - entry) * sign / risk - comm, 4), "reason": reason, "exit_ms": t,
            "exit_price": round(px, 6), "same_bar": same_bar}


# ----- many trades ------------------------------------------------------------------------------------------
def stats(rs: list[float]) -> dict[str, Any]:
    if not rs:
        return {"trades": 0, "net_r": 0.0, "win_rate": None, "expectancy_r": None, "max_dd_r": 0.0, "profit_factor": None,
                "avg_win_r": None, "avg_loss_r": None}
    wins = [r for r in rs if r > 0]
    losses = [r for r in rs if r <= 0]
    eq = peak = dd = 0.0
    for r in rs:
        eq += r
        peak = max(peak, eq)
        dd = max(dd, peak - eq)
    gl = -sum(losses)
    return {"trades": len(rs), "net_r": round(sum(rs), 4), "win_rate": round(len(wins) / len(rs), 4),
            "expectancy_r": round(sum(rs) / len(rs), 4), "max_dd_r": round(dd, 4),
            "profit_factor": round(sum(wins) / gl, 3) if gl > 0 else None,
            "avg_win_r": round(sum(wins) / len(wins), 4) if wins else None,
            "avg_loss_r": round(sum(losses) / len(losses), 4) if losses else None}


def _setup(t: dict[str, Any]) -> str:
    return t.get("setup") or t.get("strategy") or "(no setup)"


def report(prepared: list[dict[str, Any]], rule_sets: list[WhatIfRules], fallback_risk_pips: Optional[float] = None,
           now: Optional[int] = None) -> dict[str, Any]:
    """prepared: trades (oldest first or any order) with bars, pip, spread (and error when bars could not be read)."""
    rows = sorted(prepared, key=lambda t: (t["open_ms"], str(t.get("key", ""))))
    out_trades = []
    for t in rows:
        alts = []
        for rs in rule_sets:
            if t.get("error") and not t.get("bars"):
                alts.append({"status": "no_data", "r": None, "actual_r": None, "detail": str(t["error"])[:200]})
                continue
            try:
                alts.append(simulate(t, t.get("bars") or [], rs, t.get("pip"), float(t.get("spread") or 0.0), fallback_risk_pips, now))
            except Exception as e:  # noqa: BLE001 - one odd trade never sinks the report
                log.warning("what-if trade %s failed: %s", t.get("key"), e)
                alts.append({"status": "no_data", "r": None, "actual_r": None, "detail": f"replay failed: {type(e).__name__}"})
        # a trade is used when every rule set could replay it, so all columns compare the same trades
        status = "ok" if all(a["status"] == "ok" for a in alts) else next(a["status"] for a in alts if a["status"] != "ok")
        out_trades.append({k: t.get(k) for k in ("key", "account_id", "position_id", "symbol", "side", "open_ms", "close_ms",
                                                   "entry", "exit", "sl", "tp", "setup", "spread_source")}
                          | {"setup": _setup(t), "session": session_of(int(t["open_ms"])), "status": status,
                             "actual_r": next((a["actual_r"] for a in alts if a.get("actual_r") is not None), None),
                             "journal_r": t.get("journal_r"), "money_per_r": t.get("money_per_r"), "alts": alts})
    used = [x for x in out_trades if x["status"] == "ok"]
    n = len(rule_sets)
    act = [x["actual_r"] for x in used]
    alt = [[x["alts"][i]["r"] for x in used] for i in range(n)]

    def groups(key: str) -> list[dict[str, Any]]:
        g: dict[str, list[dict[str, Any]]] = {}
        for x in used:
            g.setdefault(x[key], []).append(x)
        res = []
        for k, xs in g.items():
            a = round(sum(x["actual_r"] for x in xs), 4)
            al = [round(sum(x["alts"][i]["r"] for x in xs), 4) for i in range(n)]
            res.append({"key": k, "trades": len(xs), "actual_net_r": a, "alt_net_r": al,
                        "diff_r": [round(v - a, 4) for v in al]})
        order = {"Asia": 0, "London": 1, "New York": 2}
        res.sort(key=(lambda r: order.get(r["key"], 9)) if key == "session" else (lambda r: -r["trades"]))
        return res

    eq_a = 0.0
    eq_alt = [0.0] * n
    equity = []
    for x in used:
        eq_a += x["actual_r"]
        for i in range(n):
            eq_alt[i] += x["alts"][i]["r"]
        equity.append({"t": x["close_ms"] or x["open_ms"], "actual": round(eq_a, 4), "alts": [round(v, 4) for v in eq_alt]})
    money = [x for x in used if x.get("money_per_r")]
    return {
        "rules": [rs.model_dump() for rs in rule_sets],
        "counts": {"trades": len(out_trades), "used": len(used),
                   "no_data": sum(1 for x in out_trades if x["status"] == "no_data"),
                   "no_stop": sum(1 for x in out_trades if x["status"] == "no_stop")},
        "actual": stats(act), "alts": [{"name": rule_sets[i].name or f"Rule set {i + 1}", **stats(alt[i])} for i in range(n)],
        "money": {"trades": len(money), "actual": round(sum(x["actual_r"] * x["money_per_r"] for x in money), 2),
                  "alts": [round(sum(x["alts"][i]["r"] * x["money_per_r"] for x in money), 2) for i in range(n)]},
        "by_setup": groups("setup"), "by_session": groups("session"), "equity": equity, "trades": out_trades,
        "notes": {"same_bar": "a bar that touches both the stop and the target counts as the stop first (cautious)",
                  "entry_minute": "the minute of the entry is skipped (its high/low may come from before the fill)",
                  "r": "1R = his first stop loss distance; commission counted on both sides, swap left out",
                  "spread": "bars are bid; a sell's exits pay the spread", "sessions": SESSION_DOC},
    }


# ----- route ------------------------------------------------------------------------------------------------
def _closed(store: Any, body: WhatIfBody) -> list[dict[str, Any]]:
    f = body.filters
    sql = ("SELECT t.*, j.setup, j.strategy FROM trades t LEFT JOIN journal_entries j ON j.account_id=t.account_id AND "
           "j.position_id=t.position_id WHERE t.status='closed' AND t.close_ms IS NOT NULL AND t.open_ms IS NOT NULL "
           "AND t.avg_exit IS NOT NULL AND t.close_ms >= ?")
    params: list[Any] = [body.since]
    if body.until is not None:
        sql += " AND t.close_ms <= ?"
        params.append(body.until)
    for col, v in (("t.account_id", f.account_id), ("t.symbol", f.symbol), ("t.side", f.side)):
        if v:
            sql += f" AND {col}=?"
            params.append(v)
    rows = store.query(sql + " ORDER BY t.close_ms DESC LIMIT ?", params + [MAX_TRADES * 4])
    if f.setup:
        rows = [r for r in rows if _setup(r) == f.setup]
    if f.session:
        rows = [r for r in rows if session_of(int(r["open_ms"])) == f.session]
    return rows[:MAX_TRADES]


def _stored_spread(engine: Any, account_id: str, symbol: str, a: int, z: int) -> Optional[float]:
    ds = getattr(engine, "datastore", None)
    if ds is None:
        return None
    try:
        _, src, bsym = ds.resolve(account_id, symbol)
        _, bid, ask = ds.store.ticks(src, bsym, a, z, 200_000)
        sp = [float(x - y) for x, y in zip(ask, bid) if math.isfinite(x) and x >= y]
        return statistics.median(sp) if len(sp) >= 5 else None
    except Exception:  # noqa: BLE001
        return None


async def prepare(engine: Any, body: WhatIfBody, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    store = engine.store
    rule_sets = body.rule_sets()
    lookback = max(rs.lookback_ms() for rs in rule_sets)
    horizon = max((rs.horizon_hours for rs in rule_sets if rs.exit == "rules"), default=0.0)
    rts = getattr(engine, "accounts", {}) or {}
    connected = [k for k, rt in rts.items() if getattr(rt, "status", "") == "connected"]
    pips: dict[tuple[str, str], Any] = {}
    out = []
    from .planner import pip_size
    from .db import now_ms
    now = now_ms()
    used = 0  # minute bars read so far in this run (MAX_RUN_BARS)
    for r in rows:
        acc, sym = r["account_id"], r["symbol"]
        o = store.one("SELECT sl, tp FROM orders WHERE account_id=? AND position_ticket=? AND sl IS NOT NULL ORDER BY created_ms "
                      "LIMIT 1", (acc, r["position_id"]))
        comm = store.one("SELECT COALESCE(SUM(commission),0) AS c FROM deals WHERE account_id=? AND position_id=?",
                         (acc, r["position_id"]))["c"]
        item: dict[str, Any] = {"key": f"{acc}:{r['position_id']}", "account_id": acc, "position_id": r["position_id"],
                                "symbol": sym, "side": r["side"], "entry": r["avg_entry"], "exit": r["avg_exit"],
                                "open_ms": r["open_ms"], "close_ms": r["close_ms"], "sl": o["sl"] if o else None,
                                "tp": o["tp"] if o else None, "setup": r.get("setup"), "strategy": r.get("strategy"),
                                "journal_r": r.get("r_multiple"), "bars": [], "pip": None, "spread": 0.0}
        bars_acc = acc if acc in connected else next(iter(connected), None)
        if bars_acc is None:
            item["error"] = "no connected account to read prices from"
            out.append(item)
            continue
        inst = None
        key = (bars_acc, sym)
        try:
            if key not in pips:
                rt = engine.rt(bars_acc)
                pips[key] = await engine.instrument(rt, rt.broker_symbol(sym))
            inst = pips[key]
            item["pip"] = pip_size(inst)
        except Exception as e:  # noqa: BLE001 - symbol unknown on that broker
            pips[key] = None
            log.info("what-if: no instrument for %s on %s: %s", sym, bars_acc, e)
        end = min(max(int(r["close_ms"]), int(r["open_ms"]) + int(horizon * HOUR)), now) + MIN
        start = int(r["open_ms"]) - lookback
        need = max(0, end - start) // MIN + 2
        if need > MAX_TRADE_BARS:
            item["error"] = f"too long to replay: needs {need} minute bars (at most {MAX_TRADE_BARS})"
        elif used + need > MAX_RUN_BARS:
            item["error"] = "left out: this run already read its limit of minute bars; narrow the dates or filters"
        else:
            try:
                item["bars"] = await engine.history(bars_acc, sym, "1", start, end, need)
                used += len(item["bars"])
            except Exception as e:  # noqa: BLE001 - a symbol the broker lacks, a disconnect
                item["error"] = f"could not read prices: {e}"[:200]
        spread = _stored_spread(engine, bars_acc, sym, int(r["open_ms"]) - HOUR, int(r["close_ms"]))
        if spread is not None:
            item["spread"], item["spread_source"] = spread, "stored"
        else:
            item["spread"], item["spread_source"] = body.spread_pips * (item["pip"] or 0.0), "fixed"
        # 1R in money, for the money figures and commission in R
        risk_px = abs(float(r["avg_entry"]) - float(item["sl"])) if item["sl"] else (
            body.fallback_risk_pips * item["pip"] if body.fallback_risk_pips and item["pip"] else None)
        money_per_r = r.get("initial_risk") if item["sl"] else None
        if not money_per_r and risk_px and inst is not None and inst.tick_size:
            money_per_r = risk_px * float(r["volume"] or 0) * inst.tick_value / inst.tick_size
        item["money_per_r"] = round(money_per_r, 4) if money_per_r else None
        item["commission_r"] = (-float(comm) / money_per_r) if money_per_r and comm else 0.0
        out.append(item)
    return out


def register(app: Any, engine: Any, deps: list[Any]) -> None:
    from .db import now_ms
    from .server import _HEAVY_POOL, heavy_slot

    @app.get("/journal/whatif/presets", dependencies=deps)
    async def whatif_presets():
        return {"presets": PRESETS, "notes": {"same_bar": "stop first", "sessions": SESSION_DOC}}

    @app.post("/journal/whatif", dependencies=deps)
    async def whatif(body: WhatIfBody):
        async with heavy_slot():  # one heavy job at a time; 429 while an optimization or import runs
            rows = await asyncio.to_thread(_closed, engine.store, body)
            prepared = await prepare(engine, body, rows)
            rep = await asyncio.get_running_loop().run_in_executor(
                _HEAVY_POOL, functools.partial(report, prepared, body.rule_sets(), body.fallback_risk_pips, now_ms()))
        spreads = {x.get("spread_source") for x in prepared}
        rep["spread"] = {"source": "stored" if spreads == {"stored"} else "fixed" if spreads <= {"fixed", None} else "mixed",
                         "fixed_pips": body.spread_pips}
        rep["limited"] = len(rows) >= MAX_TRADES
        return rep
