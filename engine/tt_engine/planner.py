"""Trade planner: the position-size calculator behind the Calculator view.

Given the account, the instrument and a plan (side, entry, stop, targets, risk), it works out
the lot size, the money at risk and to gain, margin, break-even, where the broker would stop
the trade out, and a "what if price goes to" table. Pure maths, it never sends anything.

Margin is an estimate from contract size, price and leverage, converted to the account currency
with the instrument's tick value; the broker's own number can differ slightly (margin tiers,
hedged positions). The stop-out price counts this trade alone.
"""
from __future__ import annotations

import math
from typing import Optional, TypedDict

from pydantic import BaseModel, ConfigDict, Field, model_validator

from . import sizing
from .models import Instrument, Side


class PlanTargetRow(TypedDict):
    price: float
    pct: float
    gain: float
    r: float


class PlanTableRow(TypedDict):
    level: str
    price: float
    pnl: float
    balance_pct: float
    margin_pct: Optional[float]


class PlanResult(TypedDict, total=False):
    """plan() result; the failure form carries only ok/volume/message."""
    ok: bool
    message: str
    sized_by: str
    volume: float
    currency: str
    balance: float
    leverage: int
    risk_money: float
    risk_pct: float
    reward_money: Optional[float]
    reward_risk: Optional[float]
    targets: list[PlanTargetRow]
    commission: float
    notional: float
    margin: float
    margin_pct: float
    break_even: float
    stop_out: Optional[float]
    stop_out_beyond_sl_pct: Optional[float]
    sl_pips: float
    pip_size: float
    pip_value: float
    money_per_point: float
    table: list[PlanTableRow]
    warnings: list[str]


class Target(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    price: float = Field(gt=0)
    pct: float = Field(100.0, gt=0, le=100, description="share of the position closed here")


class PlanRequest(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    side: Side
    entry: float = Field(gt=0)
    sl: float = Field(gt=0)
    targets: list[Target] = Field(default_factory=list, max_length=6)
    risk_pct: Optional[float] = Field(None, gt=0, le=100)
    risk_money: Optional[float] = Field(None, gt=0)
    volume: Optional[float] = Field(None, gt=0)
    balance: Optional[float] = Field(None, gt=0, description="defaults to the account balance")
    leverage: Optional[int] = Field(None, ge=1, le=5000, description="defaults to the account leverage")
    commission_per_lot: float = Field(0.0, ge=0, description="round trip, account currency per 1 lot")
    stop_out_pct: float = Field(0.0, ge=0, le=200, description="margin level % at which the broker closes trades")

    @model_validator(mode="after")
    def _check(self) -> "PlanRequest":
        if (self.entry - self.sl) * self.side.sign <= 0:
            raise ValueError("the stop loss must be below the entry for a buy and above it for a sell")
        for t in self.targets:
            if (t.price - self.entry) * self.side.sign <= 0:
                raise ValueError("each target must be above the entry for a buy and below it for a sell")
        if sum(t.pct for t in self.targets) > 100 + 1e-6:
            raise ValueError("the target shares add up to more than 100%")
        return self


def pip_size(inst: Instrument) -> float:
    """1 pip: 0.1 on gold whatever its digits (traders count a $1 move on XAUUSD as 10 pips); ten
    points on 3- and 5-digit quotes (FX, silver); one point otherwise (indices, crypto)."""
    if inst.canonical.upper().startswith("XAU"):
        return 0.1
    if inst.digits in (3, 5):
        return inst.point * 10
    return inst.point


def _conv(inst: Instrument) -> float:
    """Account-currency value of one unit of the quote currency."""
    return inst.tick_value / (inst.tick_size * inst.contract_size)


def plan(req: PlanRequest, inst: Instrument, balance: float, leverage: int, currency: str = "USD") -> PlanResult:
    bal = req.balance or balance
    if not (bal > 0):
        return {"ok": False, "volume": 0.0, "message": "the balance is zero or unknown, so nothing can be sized"}
    lev = req.leverage or leverage or 100
    sign = req.side.sign
    dist = abs(req.entry - req.sl)
    per_lot = sizing.money_per_price_unit(inst, 1.0)  # money per 1.0 price move, 1 lot
    if req.volume is not None:
        volume = req.volume
        sized_by = "volume"
    else:
        money = req.risk_money if req.risk_money is not None else bal * (req.risk_pct or 1.0) / 100
        raw = money / (dist * per_lot + req.commission_per_lot)
        volume = sizing.round_volume_down(inst, raw)
        if volume + 1e-9 < inst.min_lot:
            volume = 0.0
        sized_by = "risk"
    warnings: list[str] = []
    if volume <= 0:
        return {"ok": False, "volume": 0.0, "message": f"even the minimum lot ({inst.min_lot}) risks more than allowed"}
    bad = sizing.volume_is_valid(inst, volume)
    if bad:
        warnings.append(bad)
    mpu = per_lot * volume
    commission = req.commission_per_lot * volume
    risk_money = dist * mpu + commission
    notional = volume * inst.contract_size * req.entry * _conv(inst)
    margin = notional / lev
    if margin > bal:
        warnings.append("the margin needed is more than the balance")
    if dist < inst.stops_level_points * inst.point:
        warnings.append(f"the stop is closer than the broker's minimum of {inst.stops_level_points} points")

    targets = sorted(req.targets, key=lambda t: t.price * sign)
    rows_t: list[PlanTargetRow] = []
    reward = 0.0
    left = 100.0
    for t in targets:
        share = min(t.pct, left)
        left -= share
        gain = abs(t.price - req.entry) * mpu * share / 100
        reward += gain
        rows_t.append({"price": t.price, "pct": share, "gain": round(gain, 2),
                       "r": round(abs(t.price - req.entry) / dist, 2)})
    reward -= commission if targets else 0.0
    # break-even: the price where the trade pays its commission back
    be = req.entry + sign * (commission / mpu) if mpu else req.entry
    # stop-out: equity falls to stop_out_pct of the margin (this trade alone)
    room = bal - commission - req.stop_out_pct / 100 * margin
    stop_out = req.entry - sign * room / mpu if mpu else None
    if stop_out is not None and stop_out <= 0:
        stop_out = None
    stop_beyond = None
    if stop_out is not None:
        stop_beyond = round(abs(stop_out - req.sl) / req.entry * 100, 3)
        if (stop_out - req.sl) * sign >= 0:
            warnings.append("the broker would stop the trade out before your stop loss")
    pips = pip_size(inst)

    def at(price: float, name: str) -> PlanTableRow:
        pnl = (price - req.entry) * sign * mpu - commission
        return {"level": name, "price": round(price, inst.digits), "pnl": round(pnl, 2),
                "balance_pct": round(pnl / bal * 100, 3), "margin_pct": round(pnl / margin * 100, 2) if margin else None}

    table = [at(t["price"], f"Target {i + 1}" if len(rows_t) > 1 else "Take profit") for i, t in enumerate(rows_t)][::-1]
    table += [at(be, "Break-even"), at(req.entry, "Entry"), at(req.sl, "Stop loss")]
    if stop_out is not None:
        table.append(at(stop_out, "Stop-out"))
    table.sort(key=lambda r: -r["price"] * sign)
    return {
        "ok": True, "sized_by": sized_by, "volume": volume, "currency": currency, "balance": bal, "leverage": lev,
        "risk_money": round(risk_money, 2), "risk_pct": round(risk_money / bal * 100, 3),
        "reward_money": round(reward, 2) if targets else None,
        "reward_risk": round(reward / risk_money, 2) if targets and risk_money else None,
        "targets": rows_t, "commission": round(commission, 2),
        "notional": round(notional, 2), "margin": round(margin, 2), "margin_pct": round(margin / bal * 100, 2),
        "break_even": round(be, inst.digits), "stop_out": None if stop_out is None else round(stop_out, inst.digits),
        "stop_out_beyond_sl_pct": stop_beyond,
        "sl_pips": round(dist / pips, 1), "pip_size": pips, "pip_value": round(pips * mpu, 4),
        "money_per_point": round(inst.point * mpu, 6), "table": table, "warnings": warnings,
    }


def price_from_offset(inst: Instrument, side: Side, entry: float, kind: str, value: float, volume: float,
                      equity: float, role: str) -> float:
    """Turn an SL/TP given in pips, money or % of equity into a price.

    role 'sl' places it against the trade, 'tp' with it. Used by the order ticket's
    "SL/TP in pips / money / %" inputs.
    """
    if value <= 0:
        raise ValueError("the value must be above 0")
    toward = side.sign if role == "tp" else -side.sign
    if kind == "price":
        return value
    if kind == "pips":
        dist = value * pip_size(inst)
    else:
        if volume <= 0:
            raise ValueError("a volume is needed to place a level by money")
        if kind == "equity_pct" and not (equity > 0):
            raise ValueError("equity is zero or unknown, so a % of equity can't be placed")
        money = value if kind == "money" else equity * value / 100
        dist = money / sizing.money_per_price_unit(inst, volume)
    price = round(entry + toward * dist, inst.digits)
    if not (price > 0) or not math.isfinite(price):
        raise ValueError("that distance puts the level at or below zero")
    return price
