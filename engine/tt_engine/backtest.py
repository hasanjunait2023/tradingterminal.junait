"""Bar backtester with a bar magnifier, for rule strategies written in the condition language.

Rules: a signal is read on a closed bar and the trade opens at the next bar's open (no look-ahead).
Stop and target are checked inside each later bar. With the magnifier, the one-minute bars inside
a bar decide which of stop or target came first; without it, a bar that touches both counts as a
stop (the pessimistic choice). Costs: spread (paid on entry), commission per lot per side,
slippage (adverse, on market entries, stop exits and rule exits; never on targets) and overnight
swap per lot at each daily rollover (00:00 UTC by default, rollover_utc_hour to change), three times on the triple-swap weekday (Wednesday for FX
and metals; Saturday and Sunday rollovers cost nothing).
Sizing: risk_pct of current equity per trade from entry to stop, rounded down to the lot step,
exactly as the live order ticket sizes it.
"""
from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Callable, Literal, Optional, Sequence

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from . import conditions as cnd
from .models import Instrument
from .sizing import money_per_price_unit, round_volume_down

Bars = Sequence[dict[str, Any]]


class StopSpec(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    atr: Optional[float] = Field(None, gt=0, le=50)  # multiple of ATR(len)
    len: int = Field(14, ge=1, le=500)
    points: Optional[float] = Field(None, gt=0)  # price distance
    pct: Optional[float] = Field(None, gt=0, le=50)  # percent of entry
    swing: Optional[int] = Field(None, ge=1, le=500)  # beyond the lowest low / highest high of N bars

    @model_validator(mode="after")
    def one_kind(self) -> "StopSpec":
        if sum(x is not None for x in (self.atr, self.points, self.pct, self.swing)) != 1:
            raise ValueError("stop needs exactly one of atr, points, pct, swing")
        return self


class TargetSpec(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    r: Optional[float] = Field(None, gt=0, le=50)  # multiple of the stop distance
    atr: Optional[float] = Field(None, gt=0, le=100)
    points: Optional[float] = Field(None, gt=0)


class StrategySpec(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    name: str = "Strategy"
    long: Optional[dict[str, Any]] = None
    short: Optional[dict[str, Any]] = None
    exit_long: Optional[dict[str, Any]] = None
    exit_short: Optional[dict[str, Any]] = None
    stop: StopSpec
    target: Optional[TargetSpec] = None
    risk_pct: float = Field(1.0, gt=0, le=5)
    initial: float = Field(10_000.0, gt=0)
    spread: float = Field(0.0, ge=0, description="price units paid on each entry")
    commission_per_lot: float = Field(0.0, ge=0, description="per lot per side, account currency")
    slippage: float = Field(0.0, ge=0, description="price units lost on each market entry and stop/rule exit")
    swap_long: float = Field(0.0, description="per lot per night, account currency, signed as the broker shows (negative = you pay)")
    swap_short: float = Field(0.0, description="per lot per night, account currency, signed")
    triple_swap_weekday: int = Field(2, ge=0, le=6, description="0 Monday .. 6 Sunday; Wednesday for FX and metals")
    rollover_utc_hour: int = Field(0, ge=0, le=23, description="hour (UTC) the broker charges swap; Exness 0, many brokers 21 or 22")
    max_trades_per_day: int = Field(0, ge=0, le=100)  # 0 = no limit
    magnifier: bool = True
    # realism (tt_engine/realism.py): spread from stored quotes per bar, and stop/target fills from stored ticks
    spread_mode: Literal["fixed", "variable"] = "fixed"
    fills: Literal["bars", "ticks"] = "bars"

    @model_validator(mode="after")
    def needs_entry(self) -> "StrategySpec":
        if not self.long and not self.short:
            raise ValueError("give a long or a short entry condition")
        return self


@dataclass
class Trade:
    side: int  # +1 long, -1 short
    entry_time: int
    entry: float
    sl: float
    tp: Optional[float]
    volume: float
    risk_money: float
    exit_time: int = 0
    exit: float = 0.0
    reason: str = ""
    pnl: float = 0.0
    r: float = 0.0
    commission: float = 0.0
    swap: float = 0.0
    nights: int = 0
    spread: float = 0.0  # price units paid on entry

    def as_dict(self) -> dict[str, Any]:
        return {"side": "long" if self.side > 0 else "short", "entry_time": self.entry_time, "entry": self.entry, "sl": self.sl,
                "tp": self.tp, "volume": self.volume, "exit_time": self.exit_time, "exit": self.exit, "reason": self.reason,
                "pnl": round(self.pnl, 2), "r": round(self.r, 3), "commission": round(self.commission, 2),
                "swap": round(self.swap, 2), "nights": self.nights, "spread": self.spread}


@dataclass
class Result:
    trades: list[Trade] = field(default_factory=list)
    equity: list[tuple[int, float]] = field(default_factory=list)
    initial: float = 0.0

    def metrics(self) -> dict[str, Any]:
        closed = [t for t in self.trades if t.exit_time]
        wins = [t for t in closed if t.pnl > 0]
        losses = [t for t in closed if t.pnl <= 0]
        gp = sum(t.pnl for t in wins)
        gl = -sum(t.pnl for t in losses)
        eq = np.array([e for _, e in self.equity] or [self.initial])
        peak = np.maximum.accumulate(eq)
        dd = peak - eq
        dd_pct = np.where(peak > 0, dd / peak * 100, 0)
        streak = worst = 0
        for t in closed:
            streak = streak + 1 if t.pnl <= 0 else 0
            worst = max(worst, streak)
        rs = np.array([t.r for t in closed]) if closed else np.array([0.0])
        return {
            "trades": len(closed), "wins": len(wins), "losses": len(losses),
            "win_rate": round(len(wins) / len(closed) * 100, 2) if closed else 0.0,
            "net": round(eq[-1] - self.initial, 2), "net_pct": round((eq[-1] / self.initial - 1) * 100, 2),
            "gross_profit": round(gp, 2), "gross_loss": round(gl, 2),
            "profit_factor": round(gp / gl, 3) if gl > 0 else (math.inf if gp > 0 else 0.0),
            "avg_r": round(float(rs.mean()), 3), "expectancy": round((gp - gl) / len(closed), 2) if closed else 0.0,
            "max_dd": round(float(dd.max()), 2), "max_dd_pct": round(float(dd_pct.max()), 2),
            "sharpe_per_trade": round(float(rs.mean() / rs.std()), 3) if len(rs) > 1 and rs.std() > 0 else 0.0,
            "longest_losing_streak": worst, "final_equity": round(float(eq[-1]), 2),
        }


def _stop_price(spec: StopSpec, side: int, entry: float, atr_v: float, lowest: float, highest: float) -> Optional[float]:
    if spec.atr is not None:
        if not atr_v or math.isnan(atr_v):
            return None
        d = spec.atr * atr_v
    elif spec.points is not None:
        d = spec.points
    elif spec.pct is not None:
        d = entry * spec.pct / 100
    else:
        ref = lowest if side > 0 else highest
        if math.isnan(ref):
            return None
        d = (entry - ref) if side > 0 else (ref - entry)
        if d <= 0:
            return None
    return entry - side * d


def _target_price(spec: Optional[TargetSpec], side: int, entry: float, sl: float, atr_v: float) -> Optional[float]:
    if not spec:
        return None
    if spec.r is not None:
        return entry + side * abs(entry - sl) * spec.r
    if spec.atr is not None and atr_v and not math.isnan(atr_v):
        return entry + side * spec.atr * atr_v
    if spec.points is not None:
        return entry + side * spec.points
    return None


def _first_hit(side: int, sl: float, tp: Optional[float], path: Sequence[dict[str, Any]]) -> Optional[tuple[str, float, int]]:
    """Walk bars (minute bars under the magnifier, or the one bar itself) for the first stop/target touch."""
    for b in path:
        hit_sl = b["low"] <= sl if side > 0 else b["high"] >= sl
        hit_tp = tp is not None and (b["high"] >= tp if side > 0 else b["low"] <= tp)
        if hit_sl and hit_tp:
            # inside one bar: if it opened beyond one level that level came first, else assume the stop
            if (side > 0 and b["open"] >= tp) or (side < 0 and b["open"] <= tp):  # type: ignore[operator]
                return "target", float(tp), int(b["time"])  # type: ignore[arg-type]
            return "stop", sl, int(b["time"])
        if hit_sl:
            gap = b["open"] < sl if side > 0 else b["open"] > sl  # gapped through: filled at the open
            return "stop", float(b["open"]) if gap else sl, int(b["time"])
        if hit_tp:
            gap = b["open"] > tp if side > 0 else b["open"] < tp  # type: ignore[operator]
            return "target", float(b["open"]) if gap else float(tp), int(b["time"])  # type: ignore[arg-type]
    return None


_DAY = 86_400_000


def rollover_nights(entry_ms: int, exit_ms: int, triple_weekday: int = 2, rollover_utc_hour: int = 0) -> int:
    """Swap nights charged for a position held across the daily rollovers between entry and exit.
    The rollover is at rollover_utc_hour each day; the night belongs to the trading day it ends."""
    nights = 0
    shift = rollover_utc_hour * 3_600_000
    # the rollover is midnight on the broker's server clock: 22:00 UTC means a UTC+2 server
    server_offset = (-rollover_utc_hour if rollover_utc_hour <= 12 else 24 - rollover_utc_hour) * 3_600_000
    m = ((entry_ms - shift) // _DAY + 1) * _DAY + shift
    while m <= exit_ms:
        wd = ((m - 1 + server_offset) // _DAY + 3) % 7  # weekday of the server day that rolls (1970-01-01 was a Thursday)
        if wd <= 4:
            nights += 3 if wd == triple_weekday else 1
        m += _DAY
    return nights


def run(spec: StrategySpec, bars: Bars, inst: Instrument, minute_bars: Optional[Bars] = None, bar_ms: int = 0,
        trade_from: int = 0, minute_times: Optional[np.ndarray] = None, spreads: Optional[np.ndarray] = None,
        tick_hit: Optional[Callable[[int, int, float, Optional[float]], Any]] = None) -> Result:
    """trade_from: no entries before this bar index (the bars before it only warm up indicators).
    minute_times: the minute bars' times as an int64 array, when the caller already built it.
    spreads: price-unit spread per bar (variable-spread mode); tick_hit(i, side, sl, tp): first stop/target
    touch from real ticks inside bar i, or False when bar i has no ticks (then bars decide)."""
    n = len(bars)
    res = Result(initial=spec.initial)
    if n < 3:
        return res
    long_sig = cnd.evaluate(bars, spec.long) if spec.long else np.zeros(n, bool)
    short_sig = cnd.evaluate(bars, spec.short) if spec.short else np.zeros(n, bool)
    xl = cnd.evaluate(bars, spec.exit_long) if spec.exit_long else np.zeros(n, bool)
    xs = cnd.evaluate(bars, spec.exit_short) if spec.exit_short else np.zeros(n, bool)
    h, lo, c = (np.array([b[k] for b in bars], float) for k in ("high", "low", "close"))
    atr_v = cnd.rma(cnd.true_range(h, lo, c), spec.stop.len)
    sw = spec.stop.swing or 1
    lows = cnd._rolling(lo, sw, np.min)
    highs = cnd._rolling(h, sw, np.max)
    times = np.array([int(b["time"]) for b in bars], dtype=np.int64)
    if not bar_ms:
        bar_ms = int(np.median(np.diff(times))) if n > 1 else 60_000
    if minute_times is not None and minute_bars:
        mtimes = minute_times
    else:
        mtimes = np.array([int(b["time"]) for b in minute_bars], dtype=np.int64) if minute_bars else None

    def path(i: int) -> Sequence[dict[str, Any]]:
        if not spec.magnifier or mtimes is None or len(mtimes) == 0:
            return [bars[i]]
        a = int(np.searchsorted(mtimes, times[i], "left"))
        z = int(np.searchsorted(mtimes, times[i] + bar_ms, "left"))
        return minute_bars[a:z] if z > a else [bars[i]]  # type: ignore[index]

    def hit_at(i: int, side: int, sl: float, tp: Optional[float]) -> Optional[tuple[str, float, int]]:
        if tick_hit is not None:
            got = tick_hit(i, side, sl, tp)
            if got is not False:
                return got
        return _first_hit(side, sl, tp, path(i))

    equity = spec.initial
    res.equity.append((int(times[0]), equity))
    pos: Optional[Trade] = None
    per_day: dict[int, int] = {}
    vpu = money_per_price_unit(inst, 1.0)

    def close(t: Trade, price: float, when: int, why: str) -> None:
        nonlocal equity
        if why != "target":
            price -= t.side * spec.slippage
        t.exit, t.exit_time, t.reason = price, when, why
        t.commission += spec.commission_per_lot * t.volume
        t.nights = rollover_nights(t.entry_time, when, spec.triple_swap_weekday, spec.rollover_utc_hour)
        t.swap = t.nights * (spec.swap_long if t.side > 0 else spec.swap_short) * t.volume
        t.pnl = (price - t.entry) * t.side * vpu * t.volume - t.commission + t.swap
        t.r = t.pnl / t.risk_money if t.risk_money else 0.0
        equity += t.pnl
        res.equity.append((when, equity))

    for i in range(1, n):
        # 1) manage the open trade inside bar i
        if pos is not None:
            hit = hit_at(i, pos.side, pos.sl, pos.tp)
            if hit:
                close(pos, hit[1], hit[2], hit[0])
                pos = None
            elif (pos.side > 0 and xl[i - 1]) or (pos.side < 0 and xs[i - 1]):
                close(pos, float(bars[i]["open"]), int(times[i]), "exit rule")
                pos = None
        # 2) open at bar i's open on a signal from the closed bar i-1
        if pos is None and i < n and i >= trade_from:
            side = 1 if long_sig[i - 1] else -1 if short_sig[i - 1] else 0
            if side:
                day = int(times[i]) // 86_400_000
                if spec.max_trades_per_day and per_day.get(day, 0) >= spec.max_trades_per_day:
                    continue
                spr = float(spreads[i]) if spreads is not None else spec.spread
                entry = float(bars[i]["open"]) + side * (spr + spec.slippage)
                sl = _stop_price(spec.stop, side, entry, float(atr_v[i - 1]), float(lows[i - 1]), float(highs[i - 1]))
                if sl is None:
                    continue
                tp = _target_price(spec.target, side, entry, sl, float(atr_v[i - 1]))
                money = equity * spec.risk_pct / 100
                vol = round_volume_down(inst, money / (abs(entry - sl) * vpu)) if abs(entry - sl) > 0 else 0
                if vol + 1e-9 < inst.min_lot:
                    continue
                pos = Trade(side=side, entry_time=int(times[i]), entry=entry, sl=sl, tp=tp, volume=vol,
                            risk_money=abs(entry - sl) * vpu * vol, commission=spec.commission_per_lot * vol, spread=spr)
                per_day[day] = per_day.get(day, 0) + 1
                res.trades.append(pos)
                # the entry bar itself can already hit stop/target after the open
                hit = hit_at(i, side, sl, tp)
                if hit:
                    close(pos, hit[1], hit[2], hit[0])
                    pos = None
    if pos is not None:  # mark to market at the last close, still open
        pos.nights = rollover_nights(pos.entry_time, int(times[-1]), spec.triple_swap_weekday, spec.rollover_utc_hour)
        pos.swap = pos.nights * (spec.swap_long if pos.side > 0 else spec.swap_short) * pos.volume
        pos.pnl = (float(c[-1]) - pos.entry) * pos.side * vpu * pos.volume - pos.commission + pos.swap
        pos.r = pos.pnl / pos.risk_money if pos.risk_money else 0.0
        res.equity.append((int(times[-1]), equity + pos.pnl))
    return res
