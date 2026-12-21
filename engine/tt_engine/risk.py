"""Risk engine: every order passes here before it can reach a broker.

Rules (defaults are Junait's: 1% per trade, 5% daily loss, 20% max drawdown):
- SL is required (configurable) and must be on the losing side of the entry.
- Money at risk entry->SL <= risk_per_trade_pct of equity.
- Worst case today (loss so far + every open SL hit + this trade's SL) <= daily_loss_pct.
  This is stricter than "stop when today's loss reaches 5%": the trade is refused if it
  *could* take the day past the limit.
- Worst-case drawdown from peak equity <= max_dd_pct; at the limit the account locks.
- Total open risk (open positions + pending orders + this one) <= max_open_risk_pct.
- Prop firm rules (daily / max loss, static or trailing) at buffer_fraction of the firm limit.
- News lock window for prop accounts that ban trading around events.
The engine is pure: it reads state and returns a decision; it never sends anything.
"""
from __future__ import annotations

from typing import Iterable, Optional

from pydantic import BaseModel, Field

from .models import (
    AccountConfig,
    AccountInfo,
    Instrument,
    OrderRequest,
    OrderType,
    PendingOrder,
    Position,
    RiskDecision,
    Side,
    Tick,
)
from . import sizing

_EPS = 1e-9
STALE_TICK_MS = 30_000
WARN_TICK_MS = 5_000


class RiskState(BaseModel):
    """Per-account state the engine keeps (persisted), reset at the broker day boundary."""

    day_key: str = ""  # e.g. 2026-12-21, server day
    day_start_balance: float = 0.0
    day_start_equity: float = 0.0
    peak_equity: float = 0.0
    peak_balance: float = 0.0
    locked: bool = False
    lock_reason: str = ""
    kill_switch: bool = False


class NewsEvent(BaseModel):
    time_ms: int
    title: str
    symbols: list[str] = Field(default_factory=list)  # canonical symbols affected


class MarketContext(BaseModel):
    """Everything about the market the check needs, gathered by the caller."""

    tick: Tick
    instrument: Instrument
    # (instrument, bid, ask) per symbol that has an open position or pending order
    others: dict[str, tuple[Instrument, float, float]] = Field(default_factory=dict)


def _entry_price(req: OrderRequest, tick: Tick) -> float:
    if req.type is OrderType.MARKET:
        return tick.ask if req.side is Side.BUY else tick.bid
    if req.type is OrderType.STOP_LIMIT:
        assert req.stop_limit_price is not None
        return req.stop_limit_price
    assert req.price is not None
    return req.price


def update_state(state: RiskState, info: AccountInfo, day_key: str, realized_today: float = 0.0) -> RiskState:
    """Roll the day and track peaks. Call on every account refresh.

    realized_today: closed P/L (incl. costs) since the broker's day boundary, from deal history, so
    starting the app mid-day does not hand back the part of the daily limit already lost."""
    s = state.model_copy()
    if s.day_key != day_key:
        s.day_key = day_key
        s.day_start_balance = info.balance - realized_today
        s.day_start_equity = info.equity - realized_today
        if s.lock_reason.startswith("daily"):
            s.locked = False
            s.lock_reason = ""
    if s.peak_equity <= 0:
        s.peak_equity = info.equity
    s.peak_equity = max(s.peak_equity, info.equity)
    s.peak_balance = max(s.peak_balance, info.balance)
    return s


def open_risk(
    positions: Iterable[Position],
    pendings: Iterable[PendingOrder],
    ctx: MarketContext,
) -> tuple[float, list[str]]:
    """Money lost if every open SL and every pending SL is hit. Returns (risk, symbols without SL)."""
    total = 0.0
    missing: list[str] = []
    for p in positions:
        inst, bid, ask = _lookup(ctx, p.symbol)
        r = sizing.position_risk_from_now(inst, p, bid, ask)
        if r is None:
            missing.append(p.symbol)
        else:
            total += r
    for o in pendings:
        inst, _, _ = _lookup(ctx, o.symbol)
        r = sizing.pending_risk(inst, o)
        if r is None:
            missing.append(o.symbol)
        else:
            total += r
    return total, missing


def _lookup(ctx: MarketContext, symbol: str) -> tuple[Instrument, float, float]:
    if symbol == ctx.instrument.broker_symbol:
        return ctx.instrument, ctx.tick.bid, ctx.tick.ask
    if symbol in ctx.others:
        return ctx.others[symbol]
    raise KeyError(f"no market data for {symbol}; cannot measure open risk")


def check_order(
    req: OrderRequest,
    account: AccountConfig,
    info: AccountInfo,
    state: RiskState,
    ctx: MarketContext,
    positions: list[Position],
    pendings: list[PendingOrder],
    now_ms: int,
    news: Optional[list[NewsEvent]] = None,
) -> RiskDecision:
    rp = account.risk
    inst = ctx.instrument
    reasons: list[str] = []
    warnings: list[str] = []
    entry = _entry_price(req, ctx.tick)
    equity = info.equity
    tick_age = now_ms - ctx.tick.time_ms if ctx.tick.time_ms else 0
    if tick_age > STALE_TICK_MS:
        reasons.append(f"price is {tick_age / 1000:.0f}s old (market closed or terminal frozen); size can't be trusted")
    elif tick_age > WARN_TICK_MS:
        warnings.append(f"last price is {tick_age / 1000:.1f}s old")

    if state.kill_switch:
        reasons.append("kill switch is on for this account")
    if state.locked:
        reasons.append(f"account is locked: {state.lock_reason}")
    if equity <= 0:
        reasons.append("equity is zero or unknown")

    # SL / TP geometry
    sl = req.sl
    if sl is None:
        # Without an SL the money at risk can't be measured, so the 1%/5%/20% rules can't hold.
        reasons.append("an order without a stop loss is not allowed")
    else:
        if (entry - sl) * req.side.sign <= 0:
            reasons.append("stop loss is on the wrong side of the entry")
        min_dist = inst.stops_level_points * inst.point
        if min_dist and abs(entry - sl) + _EPS < min_dist:
            reasons.append(f"stop loss is closer than the broker minimum ({inst.stops_level_points} points)")
    if req.tp is not None and (req.tp - entry) * req.side.sign <= 0:
        reasons.append("take profit is on the wrong side of the entry")
    if req.type is OrderType.LIMIT:
        mkt = ctx.tick.ask if req.side is Side.BUY else ctx.tick.bid
        if (mkt - entry) * req.side.sign <= 0:
            reasons.append("a limit order must be on the better side of the market (use stop)")
    if req.type in (OrderType.STOP, OrderType.STOP_LIMIT):
        mkt = ctx.tick.ask if req.side is Side.BUY else ctx.tick.bid
        trigger = req.price or entry
        if (trigger - mkt) * req.side.sign <= 0:
            reasons.append("a stop order must be beyond the market (use limit)")

    # Size
    max_trade_risk = equity * rp.risk_per_trade_pct / 100.0
    volume = 0.0
    if req.volume is not None:
        volume = req.volume
        bad = sizing.volume_is_valid(inst, volume)
        if bad:
            reasons.append(bad)
    elif sl is not None and equity > 0:
        want_pct = min(req.risk_pct or rp.risk_per_trade_pct, rp.risk_per_trade_pct)
        volume = sizing.volume_for_risk(inst, entry, sl, equity * want_pct / 100.0)
        if req.max_volume is not None and volume > req.max_volume:
            volume = sizing.round_volume_down(inst, req.max_volume)
        if volume <= 0:
            reasons.append("even the minimum lot risks more than allowed with this stop")

    trade_risk = sizing.risk_money(inst, entry, sl, volume) if (sl is not None and volume > 0) else 0.0
    trade_risk_pct = trade_risk / equity * 100 if equity > 0 else 0.0
    if sl is not None and trade_risk > max_trade_risk * (1 + 1e-6):
        reasons.append(
            f"risk {trade_risk_pct:.2f}% is above the {rp.risk_per_trade_pct:g}% per-trade limit"
        )

    # Open risk on the account
    try:
        existing_risk, no_sl = open_risk(positions, pendings, ctx)
    except KeyError as e:
        existing_risk, no_sl = 0.0, []
        reasons.append(str(e))
    if no_sl:
        reasons.append("an open position or order has no stop loss: " + ", ".join(sorted(set(no_sl))))
    total_open = existing_risk + trade_risk
    max_open = equity * rp.max_open_risk_pct / 100.0
    if total_open > max_open * (1 + 1e-6):
        reasons.append(
            f"total open risk {total_open / equity * 100:.2f}% would exceed {rp.max_open_risk_pct:g}%"
        )

    # Daily loss (personal rule)
    day_ref = max(state.day_start_balance, state.day_start_equity) or equity
    loss_today = max(0.0, day_ref - equity)
    daily_limit = day_ref * rp.daily_loss_pct / 100.0
    worst_day = loss_today + total_open
    if loss_today >= daily_limit - _EPS:
        reasons.append(f"daily loss limit {rp.daily_loss_pct:g}% reached; trading stops until the next day")
    elif worst_day > daily_limit + _EPS:
        reasons.append(
            f"if every stop is hit today's loss would be {worst_day / day_ref * 100:.2f}%, above {rp.daily_loss_pct:g}%"
        )
    elif worst_day > daily_limit * rp.warn_at_fraction:
        warnings.append(f"worst case today {worst_day / day_ref * 100:.2f}% is close to the daily limit")

    # Max drawdown (personal rule)
    peak = max(state.peak_equity, equity)
    dd = max(0.0, peak - equity)
    dd_limit = peak * rp.max_dd_pct / 100.0
    if dd >= dd_limit - _EPS:
        reasons.append(f"max drawdown {rp.max_dd_pct:g}% reached; account is locked")
    elif dd + total_open > dd_limit + _EPS:
        reasons.append(
            f"if every stop is hit drawdown would be {(dd + total_open) / peak * 100:.2f}%, above {rp.max_dd_pct:g}%"
        )

    limits = {
        "trade_risk_max": max_trade_risk,
        "daily_room": max(0.0, daily_limit - loss_today - existing_risk),
        "dd_room": max(0.0, dd_limit - dd - existing_risk),
        "open_risk": existing_risk,
        "loss_today": loss_today,
        "drawdown": dd,
    }

    # Prop firm rules
    pr = account.prop
    if pr is not None:
        base = pr.initial_balance or state.day_start_balance or info.balance
        if pr.daily_loss_pct:
            if pr.daily_loss_basis == "balance":
                pref = state.day_start_balance
            elif pr.daily_loss_basis == "equity":
                pref = state.day_start_equity
            else:
                pref = max(state.day_start_balance, state.day_start_equity)
            pref = pref or equity
            firm_daily = base * pr.daily_loss_pct / 100.0 * pr.buffer_fraction
            firm_loss = max(0.0, pref - equity)
            if firm_loss + total_open > firm_daily + _EPS:
                reasons.append(
                    f"{pr.firm or 'prop'} daily loss rule: worst case would pass {pr.buffer_fraction:.0%} of the firm's {pr.daily_loss_pct:g}%"
                )
            limits["prop_daily_room"] = max(0.0, firm_daily - firm_loss - existing_risk)
        if pr.max_loss_pct:
            allowance = base * pr.max_loss_pct / 100.0
            if pr.max_loss_type == "trailing":
                floor = max(state.peak_balance, base) - allowance
            else:
                floor = base - allowance
            buffered_floor = floor + allowance * (1 - pr.buffer_fraction)
            if equity - total_open < buffered_floor - _EPS:
                reasons.append(
                    f"{pr.firm or 'prop'} max loss rule: worst case equity would fall below the buffered floor {buffered_floor:.2f}"
                )
            limits["prop_max_room"] = max(0.0, equity - existing_risk - buffered_floor)
        if pr.news_lock_minutes and news:
            window = pr.news_lock_minutes * 60_000
            for ev in news:
                if abs(ev.time_ms - now_ms) <= window and (not ev.symbols or inst.canonical in ev.symbols):
                    reasons.append(f"news lock: '{ev.title}' is within {pr.news_lock_minutes} minutes")
                    break

    rr = None
    if sl is not None and req.tp is not None and abs(entry - sl) > 0:
        rr = abs(req.tp - entry) / abs(entry - sl)

    return RiskDecision(
        allowed=not reasons,
        volume=volume,
        entry_price=entry,
        risk_money=round(trade_risk, 2),
        risk_pct=round(trade_risk_pct, 4),
        reward_risk=round(rr, 2) if rr is not None else None,
        reasons=reasons,
        warnings=warnings,
        limits={k: round(v, 2) for k, v in limits.items()},
    )


def breach_actions(account: AccountConfig, info: AccountInfo, state: RiskState) -> tuple[RiskState, list[str]]:
    """After an account refresh: lock on daily/DD breach. Returns new state and actions to take."""
    rp = account.risk
    s = state.model_copy()
    actions: list[str] = []
    day_ref = max(s.day_start_balance, s.day_start_equity) or info.equity
    if day_ref > 0 and day_ref - info.equity >= day_ref * rp.daily_loss_pct / 100.0 and not s.locked:
        s.locked, s.lock_reason = True, f"daily loss {rp.daily_loss_pct:g}% reached"
        actions.append("lock")
        if rp.close_positions_on_daily_limit:
            actions.append("close_all")
    peak = max(s.peak_equity, info.equity)
    if peak > 0 and peak - info.equity >= peak * rp.max_dd_pct / 100.0:
        if not (s.locked and s.lock_reason.startswith("max drawdown")):
            s.locked, s.lock_reason = True, f"max drawdown {rp.max_dd_pct:g}% reached"
            actions.append("lock")
    return s, actions
