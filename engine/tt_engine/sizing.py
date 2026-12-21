"""Lot sizing and money-at-risk maths. Pure functions, no broker calls."""
from __future__ import annotations

import math
from typing import Optional

from .models import Instrument, PendingOrder, Position, Side

_EPS = 1e-9


def money_per_price_unit(inst: Instrument, volume: float) -> float:
    """Account-currency change for a 1.0 move in price at this volume."""
    return inst.tick_value / inst.tick_size * volume


def risk_money(inst: Instrument, entry: float, sl: float, volume: float) -> float:
    """Loss in account currency if price goes from entry to sl."""
    return abs(entry - sl) * money_per_price_unit(inst, volume)


def round_volume_down(inst: Instrument, volume: float) -> float:
    steps = math.floor(volume / inst.lot_step + _EPS)
    v = steps * inst.lot_step
    decimals = max(0, -int(math.floor(math.log10(inst.lot_step)))) if inst.lot_step < 1 else 0
    return round(min(v, inst.max_lot), decimals + 2)


def volume_for_risk(inst: Instrument, entry: float, sl: float, money: float) -> float:
    """Largest valid volume whose entry->SL loss is <= money. 0.0 if even min lot is too big."""
    dist = abs(entry - sl)
    if dist <= 0 or money <= 0:
        return 0.0
    raw = money / (dist * money_per_price_unit(inst, 1.0))
    v = round_volume_down(inst, raw)
    return v if v + _EPS >= inst.min_lot else 0.0


def volume_is_valid(inst: Instrument, volume: float) -> Optional[str]:
    if volume + _EPS < inst.min_lot:
        return f"volume {volume} is below the minimum {inst.min_lot}"
    if volume - _EPS > inst.max_lot:
        return f"volume {volume} is above the maximum {inst.max_lot}"
    steps = volume / inst.lot_step
    if abs(steps - round(steps)) > 1e-6:
        return f"volume {volume} is not a multiple of the lot step {inst.lot_step}"
    return None


def position_risk_from_now(inst: Instrument, pos: Position, bid: float, ask: float) -> Optional[float]:
    """Further loss from the current price to the SL. None if the position has no SL."""
    if pos.sl is None:
        return None
    exit_now = bid if pos.side is Side.BUY else ask
    move = (exit_now - pos.sl) * pos.side.sign  # positive = price must fall (buy) to hit SL
    return max(0.0, move) * money_per_price_unit(inst, pos.volume)


def pending_risk(inst: Instrument, order: PendingOrder) -> Optional[float]:
    if order.sl is None:
        return None
    entry = order.stop_limit_price if order.stop_limit_price is not None else order.price
    return risk_money(inst, entry, order.sl, order.volume)
