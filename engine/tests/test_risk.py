import pytest

from tt_engine import risk, sizing
from tt_engine.models import (
    AccountConfig, AccountInfo, Instrument, OrderRequest, OrderType, PendingOrder, Position, PropRules, RiskProfile,
    Side, Tick,
)

GOLD = Instrument(broker_symbol="XAUUSD", canonical="XAUUSD", digits=2, tick_size=0.01, tick_value=1.0,
                  contract_size=100, min_lot=0.01, lot_step=0.01, max_lot=100)
EUR = Instrument(broker_symbol="EURUSD", canonical="EURUSD", digits=5, tick_size=0.00001, tick_value=1.0,
                 contract_size=100000, min_lot=0.01, lot_step=0.01, max_lot=100)


def ctx(bid=2650.00, ask=2650.20, others=None, time_ms=0):
    return risk.MarketContext(tick=Tick(symbol="XAUUSD", bid=bid, ask=ask, time_ms=time_ms), instrument=GOLD,
                              others=others or {})


def acct(**kw):
    return AccountConfig(id="a", name="A", platform="sim", **kw)


def info(eq=10_000.0, bal=10_000.0):
    return AccountInfo(balance=bal, equity=eq)


def state(start=10_000.0, peak=10_000.0, **kw):
    return risk.RiskState(day_key="d", day_start_balance=start, day_start_equity=start, peak_equity=peak,
                          peak_balance=peak, **kw)


def req(**kw):
    base = dict(client_order_id="test-0001", account_id="a", symbol="XAUUSD", side=Side.BUY, risk_pct=1.0,
                sl=2645.20)
    base.update(kw)
    return OrderRequest(**base)


def check(r, a=None, i=None, s=None, c=None, pos=None, pend=None, news=None, now=0):
    # fresh tick at the synthetic "now" (SEC-05: a zero/old timestamp no longer reads as fresh)
    return risk.check_order(r, a or acct(), i or info(), s or state(), c or ctx(time_ms=now),
                            pos or [], pend or [], now, news)


def test_sizing_gold_one_percent():
    # $100 risk, 5.00 stop on gold ($100 per 1.00 per lot) -> 0.20 lots
    assert sizing.volume_for_risk(GOLD, 2650.20, 2645.20, 100.0) == pytest.approx(0.20)
    assert sizing.risk_money(GOLD, 2650.20, 2645.20, 0.20) == pytest.approx(100.0)


def test_sizing_rounds_down_never_up():
    v = sizing.volume_for_risk(EUR, 1.04500, 1.04370, 100.0)  # 13 pips -> 0.769 lots
    assert v == pytest.approx(0.76)
    assert sizing.risk_money(EUR, 1.04500, 1.04370, v) <= 100.0


def test_sized_order_is_allowed_at_exactly_one_percent():
    d = check(req())
    assert d.allowed, d.reasons
    assert d.volume == pytest.approx(0.20)
    assert d.risk_pct == pytest.approx(1.0)


def test_no_stop_loss_is_blocked():
    d = check(req(sl=None, risk_pct=None, volume=0.1))
    assert not d.allowed
    assert any("stop loss" in r for r in d.reasons)


def test_sl_wrong_side_blocked():
    d = check(req(sl=2660.0))
    assert not d.allowed and any("wrong side" in r for r in d.reasons)


def test_fixed_volume_above_one_percent_blocked():
    d = check(req(risk_pct=None, volume=0.5))  # 5.00 * 100 * 0.5 = $250 = 2.5%
    assert not d.allowed and any("per-trade" in r for r in d.reasons)


def test_risk_pct_request_is_capped_at_profile():
    d = check(req(risk_pct=3.0))
    assert d.allowed and d.risk_pct <= 1.0 + 1e-9


def test_daily_limit_reached_blocks():
    d = check(req(), i=info(eq=9_500.0, bal=9_500.0))  # -5.00% today
    assert not d.allowed and any("daily loss limit" in r for r in d.reasons)


def test_worst_case_daily_blocks_when_stop_would_pass_limit():
    # -4.5% today; a 1% risk trade could make it -5.5%
    i = info(eq=9_550.0, bal=9_550.0)
    d = check(req(), i=i)
    assert not d.allowed and any("today's loss would be" in r for r in d.reasons)
    # a smaller trade that fits the remaining room is allowed
    d2 = check(req(risk_pct=0.4), i=i)
    assert d2.allowed, d2.reasons


def test_max_drawdown_locks():
    d = check(req(), i=info(eq=8_000.0, bal=8_000.0), s=state(start=8_000.0, peak=10_000.0))
    assert not d.allowed and any("max drawdown" in r for r in d.reasons)


def test_open_risk_cap_counts_existing_positions():
    pos = [Position(ticket=1, symbol="XAUUSD", side=Side.BUY, volume=0.5, open_price=2650.0, sl=2645.4)]
    # existing: (2650.00-2645.40)*100*0.5 = $230 = 2.3%; +1% new = 3.3% > 3%
    d = check(req(), pos=pos)
    assert not d.allowed and any("total open risk" in r for r in d.reasons)


def test_existing_position_without_sl_blocks_new_orders():
    pos = [Position(ticket=1, symbol="XAUUSD", side=Side.BUY, volume=0.1, open_price=2650.0)]
    d = check(req(), pos=pos)
    assert not d.allowed and any("no stop loss" in r for r in d.reasons)


def test_pending_orders_count_as_open_risk():
    pend = [PendingOrder(ticket=9, symbol="XAUUSD", side=Side.BUY, type=OrderType.LIMIT, volume=0.45, price=2640.0,
                         sl=2635.0)]  # $225
    d = check(req(), pend=pend)
    assert not d.allowed


def test_missing_market_data_for_other_symbol_blocks():
    pos = [Position(ticket=1, symbol="EURUSD", side=Side.BUY, volume=0.1, open_price=1.04, sl=1.03)]
    d = check(req(), pos=pos)
    assert not d.allowed and any("no market data" in r for r in d.reasons)
    d2 = check(req(), pos=pos, c=ctx(others={"EURUSD": (EUR, 1.0400, 1.0401)}))
    assert d2.allowed, d2.reasons


def test_kill_switch_and_lock():
    assert not check(req(), s=state(kill_switch=True)).allowed
    assert not check(req(), s=state(locked=True, lock_reason="x")).allowed


def test_limit_and_stop_geometry():
    assert not check(req(type=OrderType.LIMIT, price=2655.0, sl=2650.0)).allowed  # buy limit above market
    assert check(req(type=OrderType.LIMIT, price=2640.0, sl=2635.0)).allowed
    assert not check(req(type=OrderType.STOP, price=2640.0, sl=2635.0)).allowed
    assert check(req(type=OrderType.STOP, price=2660.0, sl=2655.0)).allowed


def test_prop_daily_rule_with_buffer():
    prop = PropRules(firm="TestFirm", daily_loss_pct=5.0, initial_balance=10_000.0, buffer_fraction=0.8)
    a = acct(kind="prop", prop=prop)
    # firm limit 500, buffered 400; already -3.5% (350) -> +100 risk = 450 > 400
    d = check(req(), a=a, i=info(eq=9_650.0, bal=9_650.0))
    assert not d.allowed and any("TestFirm daily" in r for r in d.reasons)


def test_prop_trailing_max_loss():
    prop = PropRules(firm="T", max_loss_pct=6.0, max_loss_type="trailing", initial_balance=10_000.0, buffer_fraction=1.0)
    a = acct(kind="prop", prop=prop, risk=RiskProfile(daily_loss_pct=50, max_dd_pct=50))
    s = state(start=10_200.0, peak=10_800.0)  # floor = 10_800 - 600 = 10_200
    d = check(req(), a=a, i=info(eq=10_250.0, bal=10_250.0), s=s)
    assert not d.allowed and any("max loss rule" in r for r in d.reasons)


def test_news_lock():
    prop = PropRules(firm="T", news_lock_minutes=2)
    a = acct(kind="prop", prop=prop)
    news = [risk.NewsEvent(time_ms=60_000, title="NFP", symbols=["XAUUSD"])]
    assert not check(req(), a=a, news=news, now=0).allowed
    assert check(req(), a=a, news=news, now=10 * 60_000).allowed


def test_breach_actions_lock_daily_and_unlock_next_day():
    a = acct()
    s, actions = risk.breach_actions(a, info(eq=9_490.0, bal=9_490.0), state())
    assert s.locked and "lock" in actions
    s2 = risk.update_state(s, info(eq=9_490.0, bal=9_490.0), "next-day")
    assert not s2.locked and s2.day_start_equity == 9_490.0


def test_dd_lock_survives_day_roll():
    a = acct()
    s, _ = risk.breach_actions(a, info(eq=7_900.0, bal=7_900.0), state(start=8_000.0, peak=10_000.0))
    assert s.locked and s.lock_reason.startswith("max drawdown")
    s2 = risk.update_state(s, info(eq=7_900.0, bal=7_900.0), "next-day")
    assert s2.locked


def test_ai_order_needs_proposal():
    with pytest.raises(ValueError):
        OrderRequest(client_order_id="test-0002", account_id="a", symbol="XAUUSD", side=Side.BUY, risk_pct=1,
                     sl=1.0, source="ai_proposal")


def test_profile_ceiling():
    ceiling = RiskProfile()
    assert RiskProfile(risk_per_trade_pct=0.5).is_not_looser_than(ceiling)
    assert not RiskProfile(risk_per_trade_pct=2).is_not_looser_than(ceiling)
    assert not RiskProfile(require_sl=False).is_not_looser_than(ceiling)


# ----- loss streak pause and per-symbol cooldown (off by default) ------------------------------
MIN = 60_000


def test_streak_and_cooldown_are_off_by_default():
    s = state()
    for k in range(6):
        s = risk.record_close(s, acct(), "XAUUSD", -50.0, close_ms=k * MIN)
    assert s.loss_streak == 6 and s.pause_until_ms == 0
    assert check(req(), s=s, now=7 * MIN).allowed


def test_loss_streak_pauses_then_resumes():
    a = acct(risk=RiskProfile(max_losses_in_row=3, pause_minutes=60))
    s = state()
    s = risk.record_close(s, a, "XAUUSD", -50.0, close_ms=0)
    s = risk.record_close(s, a, "EURUSD", -20.0, close_ms=MIN)
    assert check(req(), a=a, s=s, now=2 * MIN).allowed
    s = risk.record_close(s, a, "XAUUSD", -10.0, close_ms=2 * MIN)
    d = check(req(), a=a, s=s, now=3 * MIN)
    assert not d.allowed and any("3 losing trades in a row" in r for r in d.reasons)
    assert check(req(), a=a, s=s, now=2 * MIN + 61 * MIN).allowed  # pause is over
    s2 = risk.record_close(s, a, "XAUUSD", +30.0, close_ms=70 * MIN)
    assert s2.loss_streak == 0


def test_win_resets_streak_and_old_history_does_not_lock():
    a = acct(risk=RiskProfile(max_losses_in_row=2, pause_minutes=30))
    s = state()
    s = risk.record_close(s, a, "XAUUSD", -5.0, close_ms=0)
    s = risk.record_close(s, a, "XAUUSD", +5.0, close_ms=MIN)
    s = risk.record_close(s, a, "XAUUSD", -5.0, close_ms=2 * MIN)
    assert s.loss_streak == 1 and s.pause_until_ms == 0
    # replaying the same close again (a second deal sync) changes nothing
    assert risk.record_close(s, a, "XAUUSD", -5.0, close_ms=2 * MIN) == s
    # a streak from last week shows in history but its pause is long over
    s = risk.record_close(s, a, "XAUUSD", -5.0, close_ms=3 * MIN)
    assert not check(req(), a=a, s=s, now=4 * MIN).allowed
    assert check(req(), a=a, s=s, now=10_000 * MIN).allowed


def test_symbol_cooldown_after_a_loss_blocks_only_that_symbol():
    a = acct(risk=RiskProfile(symbol_cooldown_minutes=15))
    s = risk.record_close(state(), a, "XAUUSD", -40.0, close_ms=0)
    d = check(req(), a=a, s=s, now=5 * MIN)
    assert not d.allowed and any("XAUUSD" in r and "cooldown" in r for r in d.reasons)
    assert check(req(), a=a, s=s, now=16 * MIN).allowed
    s = risk.record_close(state(), a, "XAUUSD", +40.0, close_ms=0)
    assert check(req(), a=a, s=s, now=1 * MIN).allowed  # a win sets no cooldown
