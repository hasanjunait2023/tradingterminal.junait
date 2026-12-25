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
- Own news lock (RiskProfile.news_lock_*, tt_engine/news_lock.py): no new orders on a symbol whose currency has
  qualifying news within the window; fails open with a warning when the calendar is unavailable.
The engine is pure: it reads state and returns a decision; it never sends anything.
"""
from __future__ import annotations

import math
from typing import TYPE_CHECKING, Iterable, Optional

from pydantic import BaseModel, Field

from .models import (
    AccountConfig,
    AccountInfo,
    Instrument,
    OrderRequest,
    OrderType,
    PendingOrder,
    Position,
    PropRules,
    RiskDecision,
    Side,
    Tick,
    account_mode_mismatch,
)
from . import sizing

if TYPE_CHECKING:
    from datetime import date

    from .exposure import TradeCounts

_EPS = 1e-9
# SEC-05: a market order is sized off the tick, so its price must be seconds-fresh; a pending
# order's entry is the trader's own price, so it tolerates the older 30 s bound. A tick stamped
# in the future (beyond small clock skew) means the broker server offset is unconfirmed — the
# age maths cannot be trusted, so fail closed instead of reading it as "fresh".
MARKET_STALE_TICK_MS = 5_000
STALE_TICK_MS = 30_000
WARN_TICK_MS = 2_000
FUTURE_TICK_MS = 2_000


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
    # loss-streak pause and per-symbol cooldown, driven by closed trades (record_close)
    loss_streak: int = 0
    pause_until_ms: int = 0
    last_close_ms: int = -1
    last_close_ids: list[int] = Field(default_factory=list)  # positions already counted at last_close_ms
    cooldown_until_ms: dict[str, int] = Field(default_factory=dict)
    # the prop firm's own day (its reset time zone may differ from the broker's day)
    prop_day_key: str = ""
    prop_day_start_balance: float = 0.0
    prop_day_start_equity: float = 0.0
    # live equity guard bookkeeping, keyed "<rule>:<day>" ("prop_max" has no day): when a breach fired,
    # how many flatten attempts were made and when the last one was, and which warnings went out
    guard_fired: dict[str, int] = Field(default_factory=dict)
    guard_tries: dict[str, int] = Field(default_factory=dict)
    guard_last_try_ms: dict[str, int] = Field(default_factory=dict)
    guard_warned: dict[str, int] = Field(default_factory=dict)
    # own news lock (news_lock.plan), keyed by event: alert sent, pre-news flatten attempts and the last one
    news_warned: dict[str, int] = Field(default_factory=dict)
    news_tries: dict[str, int] = Field(default_factory=dict)
    news_last_try_ms: dict[str, int] = Field(default_factory=dict)


class NewsEvent(BaseModel):
    time_ms: int
    title: str
    symbols: list[str] = Field(default_factory=list)  # canonical symbols affected
    currency: str = ""  # the calendar's currency (USD, EUR, ...; ALL = every symbol); empty on older events
    impact: str = "high"  # high | medium | low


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
        s.guard_fired, s.guard_tries, s.guard_last_try_ms, s.guard_warned = (
            _keep_day(d, "own_", day_key) for d in (s.guard_fired, s.guard_tries, s.guard_last_try_ms, s.guard_warned))
    if s.peak_equity <= 0:
        s.peak_equity = info.equity
    s.peak_equity = max(s.peak_equity, info.equity)
    s.peak_balance = max(s.peak_balance, info.balance)
    return s


def record_close(state: RiskState, account: AccountConfig, symbol: str, net: float, close_ms: int,
                 position_id: int = 0) -> RiskState:
    """Feed one closed trade (net P/L incl. costs), in close-time order; symbol is the broker's symbol.
    A trade already seen (same close time and position) changes nothing, so a deal re-sync can't
    double-count, while two positions closed in the same millisecond (close all) both count. Pauses
    run from the trade's close time, so a streak in old history never locks the account today."""
    if close_ms < state.last_close_ms or (close_ms == state.last_close_ms and position_id in state.last_close_ids):
        return state
    if not math.isfinite(net):
        return state
    rp = account.risk
    s = state.model_copy(deep=True)
    if close_ms == s.last_close_ms:
        s.last_close_ids = s.last_close_ids + [position_id]
    else:
        s.last_close_ms, s.last_close_ids = close_ms, [position_id]
    if net < -_EPS:
        s.loss_streak += 1
        if rp.max_losses_in_row and s.loss_streak >= rp.max_losses_in_row:
            s.pause_until_ms = max(s.pause_until_ms, close_ms + rp.pause_minutes * 60_000)
        if rp.symbol_cooldown_minutes:
            s.cooldown_until_ms[symbol] = close_ms + rp.symbol_cooldown_minutes * 60_000
    elif net > _EPS:
        s.loss_streak = 0
    s.cooldown_until_ms = {k: v for k, v in s.cooldown_until_ms.items() if v > close_ms}
    return s


def _clock(ms: int) -> str:
    import datetime as _dt
    return _dt.datetime.fromtimestamp(ms / 1000, _dt.timezone.utc).strftime("%H:%M UTC")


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
    trade_counts: Optional["TradeCounts"] = None,  # new entries today (None: per-day caps not checked, e.g. a modify)
    news_exempt: bool = False,  # a modify that does not add risk: news locks (own and prop) don't apply
) -> RiskDecision:
    rp = account.risk
    inst = ctx.instrument
    reasons: list[str] = []
    warnings: list[str] = []
    entry = _entry_price(req, ctx.tick)
    equity = info.equity
    # Fail closed: a NaN compares False with everything, so it would slip past every limit below.
    numbers = [entry, equity, ctx.tick.bid, ctx.tick.ask] + [
        v for v in (req.sl, req.tp, req.price, req.stop_limit_price, req.volume, req.risk_pct, req.max_volume) if v is not None]
    if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in numbers):
        return RiskDecision(allowed=False, reasons=["invalid number in order (NaN or infinity)"])
    # SEC-02 demo/live lock (sim paper has no broker mode to contradict): checked on every
    # preview, so even a terminal swapped after connect cannot trade under the wrong kind.
    if account.platform in ("mt5", "exness_api"):
        mismatch = account_mode_mismatch(account.kind, info.trade_mode,
                                         account.server if account.platform == "mt5" else "", info.server)
        if mismatch:
            reasons.append(mismatch)
    tick_age = now_ms - ctx.tick.time_ms
    stale_ms = MARKET_STALE_TICK_MS if req.type is OrderType.MARKET else STALE_TICK_MS
    if ctx.tick.time_ms <= 0 and now_ms > STALE_TICK_MS:
        reasons.append("price has no timestamp (feed or terminal frozen); size can't be trusted")
    elif tick_age < -FUTURE_TICK_MS:
        reasons.append(f"price timestamp is {-tick_age / 1000:.0f}s in the future (broker clock/server "
                       "offset unconfirmed); size can't be trusted")
    elif tick_age > stale_ms:
        reasons.append(f"price is {tick_age / 1000:.0f}s old (market closed or terminal frozen); size can't be trusted")
    elif tick_age > WARN_TICK_MS:
        warnings.append(f"last price is {tick_age / 1000:.1f}s old")
    # SEC-05 spread veto: spread as a share of the stop distance (only ever tightens; 0 = off
    # in the profile, and the ceiling check stops the API turning a set cap off).
    if rp.max_spread_pct_of_stop and req.sl is not None and abs(entry - req.sl) > 0:
        spread = ctx.tick.ask - ctx.tick.bid
        if spread > 0:
            spread_pct = spread / abs(entry - req.sl) * 100.0
            if spread_pct > rp.max_spread_pct_of_stop + _EPS:
                reasons.append(f"spread is {spread_pct:.1f}% of the stop distance, above the "
                               f"{rp.max_spread_pct_of_stop:g}% cap; wait for a tighter spread or a wider stop")

    if state.kill_switch:
        reasons.append("kill switch is on for this account")
    if state.locked:
        reasons.append(f"account is locked: {state.lock_reason}")
    if now_ms < state.pause_until_ms:
        reasons.append(f"{state.loss_streak} losing trades in a row: new orders paused until {_clock(state.pause_until_ms)}")
    # cooldowns are kept under the broker symbol; look up every name the order could arrive under
    cool = max(state.cooldown_until_ms.get(k, 0) for k in {req.symbol, inst.broker_symbol, inst.canonical})
    if now_ms < cool:
        reasons.append(f"{inst.canonical} cooldown after a loss: no new {inst.canonical} order until {_clock(cool)}")
    if not (equity > 0):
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
    if sl is not None and not (trade_risk <= max_trade_risk * (1 + 1e-6)):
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
    if not (total_open <= max_open * (1 + 1e-6)):
        reasons.append(
            f"total open risk {total_open / equity * 100:.2f}% would exceed {rp.max_open_risk_pct:g}%"
        )

    # Daily loss (personal rule)
    day_ref = max(state.day_start_balance, state.day_start_equity) or equity
    loss_today = max(0.0, day_ref - equity)
    daily_limit = day_ref * rp.daily_loss_pct / 100.0
    worst_day = loss_today + total_open
    if not (loss_today < daily_limit - _EPS):
        reasons.append(f"daily loss limit {rp.daily_loss_pct:g}% reached; trading stops until the next day")
    elif not (worst_day <= daily_limit + _EPS):
        reasons.append(
            f"if every stop is hit today's loss would be {worst_day / day_ref * 100:.2f}%, above {rp.daily_loss_pct:g}%"
        )
    elif worst_day > daily_limit * rp.warn_at_fraction:
        warnings.append(f"worst case today {worst_day / day_ref * 100:.2f}% is close to the daily limit")

    # Max drawdown (personal rule)
    peak = max(state.peak_equity, equity)
    dd = max(0.0, peak - equity)
    dd_limit = peak * rp.max_dd_pct / 100.0
    if not (dd < dd_limit - _EPS):
        reasons.append(f"max drawdown {rp.max_dd_pct:g}% reached; account is locked")
    elif not (dd + total_open <= dd_limit + _EPS):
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
            pref = prop_day_reference(pr, state) or equity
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
        if pr.news_lock_minutes and news is None and not news_exempt:
            warnings.append(f"news calendar unavailable, {pr.firm or 'prop'} news lock not active: check the firm's news rule yourself")
        if pr.news_lock_minutes and news and not news_exempt:
            from . import news_lock  # local import: news_lock imports nothing from here
            window = pr.news_lock_minutes * 60_000
            for ev in news:
                if (abs(ev.time_ms - now_ms) <= window and str(ev.impact).lower() == "high"
                        and news_lock.affects(ev, [inst.canonical, inst.broker_symbol, req.symbol])):
                    reasons.append(f"news lock: '{ev.title}' is within {pr.news_lock_minutes} minutes")
                    break

    # own news lock: no new orders on a symbol inside its news window (None news = calendar unavailable: warning)
    if not news_exempt:
        from . import news_lock
        news_lock.apply_check(rp, news, [inst.canonical, inst.broker_symbol, req.symbol], now_ms, reasons, warnings)

    # exposure guard: per-currency / asset-class / correlated-group caps, trades per day, prop max lots
    from . import exposure  # local import: exposure imports models only, never this module
    exposure.apply(req, account, info, ctx, positions, pendings, trade_risk, volume, now_ms, reasons, warnings, limits,
                   trade_counts)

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
        if not (s.locked and s.lock_reason.startswith(("max drawdown", "prop max"))):
            s.locked, s.lock_reason = True, f"max drawdown {rp.max_dd_pct:g}% reached"
            actions.append("lock")
    return s, actions


# ----- firm day and live equity guard ------------------------------------------------------------------
GUARD_MAX_TRIES = 3  # flatten attempts per breach (the first plus two retries), then a "manual action" alarm
GUARD_RETRY_MS = 10_000


def _keep_day(d: dict, prefix: str, day: str) -> dict:
    """Drop keys of an earlier day for one rule family ("own_" or "prop_"); keys with no day stay."""
    return {k: v for k, v in d.items() if not k.startswith(prefix) or ":" not in k or k.split(":", 1)[1] == day}


def _nth_sunday(year: int, month: int, n: int) -> "date":
    import datetime as _dt
    if n > 0:
        d = _dt.date(year, month, 1)
        d += _dt.timedelta(days=(6 - d.weekday()) % 7)
        return d + _dt.timedelta(weeks=n - 1)
    nxt = _dt.date(year + (month == 12), month % 12 + 1, 1)
    d = nxt - _dt.timedelta(days=1)
    return d - _dt.timedelta(days=(d.weekday() - 6) % 7)


def _dst_on(kind: str, t_ms: int) -> bool:
    import datetime as _dt
    if kind == "none":
        return False
    t = _dt.datetime.fromtimestamp(t_ms / 1000, _dt.timezone.utc)
    utc = _dt.timezone.utc
    if kind == "eu":  # last Sunday of March 01:00 UTC to last Sunday of October 01:00 UTC
        start = _dt.datetime.combine(_nth_sunday(t.year, 3, -1), _dt.time(1), utc)
        end = _dt.datetime.combine(_nth_sunday(t.year, 10, -1), _dt.time(1), utc)
    else:  # us: second Sunday of March 07:00 UTC to first Sunday of November 06:00 UTC
        start = _dt.datetime.combine(_nth_sunday(t.year, 3, 2), _dt.time(7), utc)
        end = _dt.datetime.combine(_nth_sunday(t.year, 11, 1), _dt.time(6), utc)
    return start <= t < end


def firm_day(account: AccountConfig, t_ms: int) -> tuple[str, int]:
    """(day key, day start in UTC ms) of the prop firm's day at t_ms. Without a firm zone this is the
    account's own broker day (day_reset_utc_hour), so older settings behave exactly as before."""
    import datetime as _dt
    pr = account.prop
    if pr is None or pr.reset_tz_offset_min is None:
        off_min, hour = 0, account.day_reset_utc_hour
    else:
        off_min = pr.reset_tz_offset_min + (60 if _dst_on(pr.reset_dst, t_ms) else 0)
        hour = pr.reset_hour
    local = _dt.datetime.fromtimestamp(t_ms / 1000, _dt.timezone.utc) + _dt.timedelta(minutes=off_min - hour * 60)
    d = local.date()
    start = _dt.datetime(d.year, d.month, d.day, tzinfo=_dt.timezone.utc) + _dt.timedelta(minutes=hour * 60 - off_min)
    return d.isoformat(), int(start.timestamp() * 1000)


def update_prop_day(state: RiskState, info: AccountInfo, day_key: str, realized_today: float = 0.0) -> RiskState:
    """Roll the firm's day: its own start balance/equity, a 'prop daily' lock ends, old guard marks go."""
    if state.prop_day_key == day_key:
        return state
    s = state.model_copy(deep=True)
    s.prop_day_key = day_key
    s.prop_day_start_balance = info.balance - realized_today
    s.prop_day_start_equity = info.equity - realized_today
    if s.lock_reason.startswith("prop daily"):
        s.locked, s.lock_reason = False, ""
    s.guard_fired, s.guard_tries, s.guard_last_try_ms, s.guard_warned = (
        _keep_day(d, "prop_", day_key) for d in (s.guard_fired, s.guard_tries, s.guard_last_try_ms, s.guard_warned))
    return s


def prop_day_reference(pr: PropRules, state: RiskState) -> float:
    """The firm's daily-loss reference for today, by its basis (balance, equity or the higher)."""
    if state.prop_day_key:
        bal, eq = state.prop_day_start_balance, state.prop_day_start_equity
    else:
        bal, eq = state.day_start_balance, state.day_start_equity
    if pr.daily_loss_basis == "balance":
        return bal
    if pr.daily_loss_basis == "equity":
        return eq
    return max(bal, eq)


class GuardLevel(BaseModel):
    rule: str  # own_daily | own_dd | prop_daily | prop_max
    key: str  # rule plus the day it belongs to
    label: str
    loss: float  # money lost against the reference
    limit: float  # the full limit in money
    used: float  # loss / limit (1.0 = limit reached)
    warn_at: float
    breach_at: float  # flatten-and-lock share of the limit
    flatten: bool  # whether a breach closes positions (otherwise lock only, or warn only)
    floor_equity: float  # equity at which the breach fires


def guard_levels(account: AccountConfig, info: AccountInfo, state: RiskState) -> list[GuardLevel]:
    """Where floating equity stands against every live limit, for the guard and the UI."""
    rp = account.risk
    eq = info.equity
    out: list[GuardLevel] = []
    day_ref = max(state.day_start_balance, state.day_start_equity) or eq
    if day_ref > 0:
        lim = day_ref * rp.daily_loss_pct / 100.0
        loss = max(0.0, day_ref - eq)
        out.append(GuardLevel(rule="own_daily", key=f"own_daily:{state.day_key}", label=f"daily loss {rp.daily_loss_pct:g}%",
                              loss=loss, limit=lim, used=loss / lim if lim else 0.0, warn_at=rp.warn_at_fraction,
                              breach_at=1.0, flatten=rp.close_positions_on_daily_limit, floor_equity=day_ref - lim))
    peak = max(state.peak_equity, eq)
    if peak > 0:
        lim = peak * rp.max_dd_pct / 100.0
        loss = max(0.0, peak - eq)
        out.append(GuardLevel(rule="own_dd", key=f"own_dd:{state.day_key}", label=f"max drawdown {rp.max_dd_pct:g}%",
                              loss=loss, limit=lim, used=loss / lim if lim else 0.0, warn_at=rp.warn_at_fraction,
                              breach_at=1.0, flatten=False, floor_equity=peak - lim))
    pr = account.prop
    if pr is not None:
        firm = pr.firm or "prop"
        base = pr.initial_balance or state.day_start_balance or info.balance
        warn = min(pr.warn_at_fraction, pr.buffer_fraction)
        if pr.daily_loss_pct and base > 0:
            ref = prop_day_reference(pr, state) or eq
            lim = base * pr.daily_loss_pct / 100.0
            loss = max(0.0, ref - eq)
            out.append(GuardLevel(rule="prop_daily", key=f"prop_daily:{state.prop_day_key or state.day_key}",
                                  label=f"{firm} daily loss {pr.daily_loss_pct:g}%", loss=loss, limit=lim,
                                  used=loss / lim, warn_at=warn, breach_at=pr.buffer_fraction, flatten=pr.live_guard,
                                  floor_equity=ref - lim * pr.buffer_fraction))
        if pr.max_loss_pct and base > 0:
            lim = base * pr.max_loss_pct / 100.0
            top = max(state.peak_balance, base) if pr.max_loss_type == "trailing" else base
            loss = max(0.0, top - eq)
            out.append(GuardLevel(rule="prop_max", key="prop_max", label=f"{firm} max loss {pr.max_loss_pct:g}%",
                                  loss=loss, limit=lim, used=loss / lim, warn_at=warn, breach_at=pr.buffer_fraction,
                                  flatten=pr.live_guard, floor_equity=top - lim * pr.buffer_fraction))
    return out


_LOCK_RANK = (("prop max", 4), ("max drawdown", 3), ("prop daily", 2), ("daily", 1))


def _rank(reason: str) -> int:
    return next((r for p, r in _LOCK_RANK if reason.startswith(p)), 0 if not reason else 5)  # other locks: keep


def _lock_reason(lv: GuardLevel) -> str:
    if lv.rule == "own_daily":
        return lv.label + " reached"  # same words breach_actions uses, so the next day unlocks it
    if lv.rule == "prop_daily":
        return f"prop daily guard: {lv.label} at {lv.used:.0%} of the limit"
    return f"prop max loss guard: {lv.label} at {lv.used:.0%} of the limit"


def live_guard(account: AccountConfig, info: AccountInfo, state: RiskState, now_ms: int,
               n_open: int) -> tuple[RiskState, list[dict]]:
    """Watch floating equity against every live limit (pure: the engine carries out the actions).

    Returns actions: {"kind": "warn"} once per rule and day at warn_at; {"kind": "breach", "flatten": bool}
    once when a flattening limit reaches breach_at (the account is locked in the returned state);
    {"kind": "retry"} when positions or orders are still open after a flatten, at most GUARD_MAX_TRIES
    attempts GUARD_RETRY_MS apart; then {"kind": "gave_up"} once, so a broker that keeps refusing
    never causes a close storm. A fired breach keeps the account locked until its day rolls."""
    if not (info.equity > 0 and math.isfinite(info.equity)):
        return state, []
    s = state.model_copy(deep=True)
    actions: list[dict] = []
    for lv in guard_levels(account, info, s):
        base = {"rule": lv.rule, "key": lv.key, "label": lv.label, "used": round(lv.used, 4), "loss": round(lv.loss, 2),
                "limit": round(lv.limit, 2), "floor_equity": round(lv.floor_equity, 2)}
        breachable = lv.flatten and lv.rule in ("own_daily", "prop_daily", "prop_max")
        if breachable and lv.key not in s.guard_fired and lv.used >= lv.breach_at - 1e-9:
            s.guard_fired[lv.key] = now_ms
            s.guard_tries[lv.key] = 1
            s.guard_last_try_ms[lv.key] = now_ms
            s.guard_warned.setdefault(lv.key, now_ms)  # a breach replaces the warning
            reason = _lock_reason(lv)
            if _rank(reason) >= _rank(s.lock_reason) or not s.locked:
                s.locked, s.lock_reason = True, reason
            actions.append({**base, "kind": "breach", "flatten": True,
                            "message": f"{lv.label}: equity {info.equity:.2f} reached the guard floor {lv.floor_equity:.2f}; "
                                       "pendings cancelled, positions closed, account locked"})
            continue
        if lv.key in s.guard_fired:
            reason = _lock_reason(lv)
            if not s.locked or _rank(reason) > _rank(s.lock_reason):
                s.locked, s.lock_reason = True, reason  # e.g. the broker day unlocked it before the firm day rolled
            tries = s.guard_tries.get(lv.key, 0)
            if n_open > 0 and tries < GUARD_MAX_TRIES and now_ms - s.guard_last_try_ms.get(lv.key, 0) >= GUARD_RETRY_MS:
                s.guard_tries[lv.key] = tries + 1
                s.guard_last_try_ms[lv.key] = now_ms
                actions.append({**base, "kind": "retry", "flatten": True, "attempt": tries + 1,
                                "message": f"{lv.label}: positions still open after the guard closed them; attempt {tries + 1}"})
            elif n_open > 0 and tries == GUARD_MAX_TRIES and now_ms - s.guard_last_try_ms.get(lv.key, 0) >= GUARD_RETRY_MS:
                s.guard_tries[lv.key] = tries + 1  # never again for this breach
                actions.append({**base, "kind": "gave_up", "flatten": False,
                                "message": f"{lv.label}: the broker did not close everything after {GUARD_MAX_TRIES} attempts; "
                                           "close the rest by hand"})
            continue
        if lv.key in s.guard_warned and lv.used < lv.warn_at * 0.8:
            del s.guard_warned[lv.key]  # equity recovered well clear of the warning: arm it again
        if lv.used >= lv.warn_at - 1e-9 and (lv.used < lv.breach_at or not breachable) and lv.key not in s.guard_warned:
            s.guard_warned[lv.key] = now_ms
            actions.append({**base, "kind": "warn", "flatten": False,
                            "message": f"{lv.label}: {lv.used:.0%} of the limit used (equity {info.equity:.2f}, "
                                       f"{'guard closes all' if breachable else 'limit'} at {lv.floor_equity:.2f})"})
    return s, actions
