"""Own news lock (RiskProfile.news_lock_*) and the optional pre-news flatten (tt_engine/news_lock.py).

Fake calendars only: the real feed is not reachable from tests."""
import asyncio

import pytest
from pydantic import ValidationError

from tt_engine import market, news_lock, risk
from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import (AccountConfig, AccountInfo, Instrument, OrderRequest, OrderType, PendingOrder, Position,
                              PropRules, RiskProfile, Side, Tick)

MIN = 60_000
T = 1_767_965_400_000  # 2026-01-09 13:30 UTC (US NFP)
GOLD = Instrument(broker_symbol="XAUUSD", canonical="XAUUSD", digits=2, tick_size=0.01, tick_value=1.0,
                  contract_size=100, min_lot=0.01, lot_step=0.01, max_lot=100)
EURM = Instrument(broker_symbol="EURUSDm", canonical="EURUSD", digits=5, tick_size=0.00001, tick_value=1.0,
                  contract_size=100000, min_lot=0.01, lot_step=0.01, max_lot=100)
LOCK = dict(news_lock_minutes_before=15, news_lock_minutes_after=5)


def ev(cur="USD", title="Non-Farm Employment Change", t=T, impact="high"):
    return risk.NewsEvent(time_ms=t, title=f"{cur} {title}", currency=cur, impact=impact)


def acct(rp=None, **kw):
    return AccountConfig(id="a", name="A", platform="sim", risk=rp or RiskProfile(), **kw)


def state():
    return risk.RiskState(day_key="d", day_start_balance=10_000, day_start_equity=10_000, peak_equity=10_000,
                          peak_balance=10_000)


def check(rp=None, news=None, now=T, inst=GOLD, symbol=None, a=None, **kw):
    bid, ask = (2650.0, 2650.2) if inst is GOLD else (1.0450, 1.0451)
    sl = 2645.2 if inst is GOLD else 1.0430
    r = OrderRequest(client_order_id="news-0001", account_id="a", symbol=symbol or inst.canonical, side=Side.BUY,
                     risk_pct=0.5, sl=sl)
    c = risk.MarketContext(tick=Tick(symbol=inst.broker_symbol, bid=bid, ask=ask, time_ms=now), instrument=inst)
    return risk.check_order(r, a or acct(rp), AccountInfo(balance=10_000, equity=10_000), state(), c, [], [], now, news,
                            **kw)


# ----- symbols and currencies -------------------------------------------------------------------------------
@pytest.mark.parametrize("sym,want", [
    ("EURUSD", {"EUR", "USD"}), ("EURUSDm", {"EUR", "USD"}), ("EURUSD.pro", {"EUR", "USD"}), ("#GBPJPY", {"GBP", "JPY"}),
    ("XAUUSD_i", {"USD"}), ("XAUUSDm", {"USD"}), ("BTCUSDT", {"USD"}), ("US30", {"USD"}), ("USTEC", {"USD"}),
    ("NAS100.cash", {"USD"}), ("GER40", {"EUR"}), ("UK100", {"GBP"}), ("JP225", {"JPY"}), ("USOIL", {"USD"}),
    ("ETHBTC", set()), ("DOGEUSD", {"USD"}), ("XAUEUR", {"EUR"}), ("GOLD", {"USD"}), ("GOLDm", {"USD"}),
])
def test_symbol_currencies_ignore_broker_suffixes(sym, want):
    assert news_lock.symbol_currencies(sym) == want


# ----- off by default ----------------------------------------------------------------------------------------
def test_off_by_default_no_lock_no_warning_no_actions():
    assert RiskProfile().news_lock_minutes_before == 0 and RiskProfile().news_flatten is False
    for news in ([ev()], None):
        d = check(RiskProfile(), news)
        assert d.allowed and not any("news" in w for w in d.warnings), (d.reasons, d.warnings)
    pos = [Position(ticket=1, symbol="XAUUSD", side=Side.BUY, volume=1, open_price=2650, sl=2600)]
    s, actions = news_lock.plan(acct(), state(), pos, [], [ev()], T - MIN)
    assert actions == [] and s == state()


# ----- window edges and impact -------------------------------------------------------------------------------
def test_window_edges_before_and_after():
    rp = RiskProfile(**LOCK)
    assert check(rp, [ev()], now=T - 15 * MIN - 1).allowed
    d = check(rp, [ev()], now=T - 15 * MIN)
    assert not d.allowed and any(r.startswith("news lock: USD Non-Farm") for r in d.reasons)
    assert "13:30 UTC" in d.reasons[0] and "13:35 UTC" in d.reasons[0]
    assert not check(rp, [ev()], now=T).allowed
    assert not check(rp, [ev()], now=T + 5 * MIN - 1).allowed
    assert check(rp, [ev()], now=T + 5 * MIN).allowed
    only_after = RiskProfile(news_lock_minutes_after=10)
    assert check(only_after, [ev()], now=T - 1).allowed and not check(only_after, [ev()], now=T).allowed


def test_impact_levels():
    med = [ev(impact="medium")]
    assert check(RiskProfile(**LOCK), med).allowed  # default: high only
    assert not check(RiskProfile(**LOCK, news_lock_impact="medium"), med).allowed
    assert check(RiskProfile(**LOCK, news_lock_impact="medium"), [ev(impact="low")]).allowed


def test_symbol_mode_locks_only_the_symbols_own_currencies():
    rp = RiskProfile(**LOCK)
    jpy = [ev("JPY", "BoJ Policy Rate")]
    assert check(rp, jpy).allowed  # gold is not moved by the JPY event in "symbol" mode
    assert not check(RiskProfile(**LOCK, news_lock_currencies="all"), jpy).allowed
    assert not check(rp, [ev("ALL", "G20 Meetings")]).allowed  # the calendar's "All" = every symbol


def test_broker_suffix_symbol_is_locked():
    rp = RiskProfile(**LOCK)
    assert not check(rp, [ev("EUR", "CPI Flash Estimate")], inst=EURM).allowed  # EURUSDm, mapped
    unmapped = EURM.model_copy(update={"canonical": "EURUSDm"})  # no symbol map: canonical is the broker name
    assert not check(rp, [ev("EUR", "CPI Flash Estimate")], inst=unmapped, symbol="EURUSDm").allowed
    assert check(rp, [ev("GBP", "BoE Rate")], inst=EURM).allowed


def test_calendar_unavailable_fails_open_with_a_warning():
    d = check(RiskProfile(**LOCK), None)
    assert d.allowed and news_lock.CALENDAR_DOWN_TEXT in d.warnings
    st = news_lock.status(RiskProfile(**LOCK), None, T)
    assert st["enabled"] and not st["calendar_ok"] and st["warning"] == news_lock.CALENDAR_DOWN_TEXT
    s, actions = news_lock.plan(acct(RiskProfile(**LOCK, news_flatten=True)), state(), [], [], None, T)
    assert [a["kind"] for a in actions] == ["calendar_down"] and "flatten will not run" in actions[0]["message"]
    s2, again = news_lock.plan(acct(RiskProfile(**LOCK)), s, [], [], None, T + 3_600_000)
    assert again == []  # once per UTC day
    _, next_day = news_lock.plan(acct(RiskProfile(**LOCK)), s2, [], [], None, T + 86_400_000)
    assert [a["kind"] for a in next_day] == ["calendar_down"]


def test_exempt_modify_and_prop_lock_kept():
    rp = RiskProfile(**LOCK)
    assert check(rp, [ev()], news_exempt=True).allowed
    prop = acct(rp=RiskProfile(), kind="prop", prop=PropRules(firm="T", news_lock_minutes=2))
    assert not check(news=[ev()], a=prop, now=T - MIN).allowed
    assert check(news=[ev(impact="medium")], a=prop, now=T - MIN).allowed  # the firm lock is high impact only
    assert check(news=[ev("JPY", "BoJ")], a=prop, now=T - MIN).allowed
    assert check(news=[ev()], a=prop, now=T - MIN, news_exempt=True).allowed
    down = check(news=None, a=prop, now=T - MIN)
    assert down.allowed and any("T news lock not active" in w for w in down.warnings)  # prop: as before, plus a warning


def test_status_lists_active_and_next():
    rp = RiskProfile(**LOCK)
    st = news_lock.status(rp, [ev(), ev("EUR", "ECB", t=T + 3 * 3_600_000), ev("GBP", "x", impact="medium")], T - MIN)
    assert [x["currency"] for x in st["active"]] == ["USD"] and [x["currency"] for x in st["next"]] == ["EUR"]
    assert st["calendar_ok"] and st["warning"] == ""


# ----- ceilings and validation -------------------------------------------------------------------------------
def test_ceiling_treats_off_shorter_or_narrower_as_looser():
    ceil = RiskProfile(news_lock_minutes_before=10, news_lock_minutes_after=5, news_lock_impact="medium",
                       news_flatten=True, news_flatten_minutes_before=3)
    same = ceil.model_copy()
    assert same.is_not_looser_than(ceil)
    assert RiskProfile(news_lock_minutes_before=20, news_lock_minutes_after=5, news_lock_impact="medium",
                       news_lock_currencies="all", news_flatten=True, news_flatten_minutes_before=5).is_not_looser_than(ceil)
    assert not RiskProfile().is_not_looser_than(ceil)  # switched off
    assert not same.model_copy(update={"news_lock_minutes_before": 5}).is_not_looser_than(ceil)
    assert not same.model_copy(update={"news_lock_minutes_after": 0}).is_not_looser_than(ceil)
    assert not same.model_copy(update={"news_lock_impact": "high"}).is_not_looser_than(ceil)
    assert not same.model_copy(update={"news_flatten": False}).is_not_looser_than(ceil)
    assert not same.model_copy(update={"news_flatten_minutes_before": 1}).is_not_looser_than(ceil)
    assert not RiskProfile(**LOCK).is_not_looser_than(RiskProfile(**LOCK, news_lock_currencies="all"))
    assert RiskProfile(**LOCK).is_not_looser_than(RiskProfile())  # a lock where the ceiling has none is stricter


def test_flatten_needs_the_lock_to_cover_it():
    with pytest.raises(ValidationError):
        RiskProfile(news_flatten=True)  # lock off
    with pytest.raises(ValidationError):
        RiskProfile(news_lock_minutes_before=1, news_flatten=True, news_flatten_minutes_before=2)
    assert RiskProfile(news_lock_minutes_before=2, news_flatten=True, news_flatten_minutes_before=2).news_flatten


# ----- calendar time zones -----------------------------------------------------------------------------------
def test_calendar_offsets_become_utc_and_naive_times_are_dropped():
    cal = market.parse_calendar([
        {"title": "NFP", "country": "USD", "date": "2026-01-09T08:30:00-05:00", "impact": "High"},
        {"title": "German CPI", "country": "EUR", "date": "2026-01-09T14:30:00+01:00", "impact": "Medium"},
        {"title": "US CPI (DST)", "country": "USD", "date": "2026-03-11T08:30:00-04:00", "impact": "High"},
        {"title": "No zone", "country": "GBP", "date": "2026-01-09T09:30:00", "impact": "High"},
        {"title": "Bank Holiday", "country": "JPY", "date": "2026-01-09T00:00:00-05:00", "impact": "Holiday"},
    ])
    by = {e["title"]: e["time_ms"] for e in cal}
    assert "No zone" not in by
    assert by["NFP"] == T and by["German CPI"] == T  # 08:30 New York == 14:30 Berlin == 13:30 UTC
    assert by["US CPI (DST)"] == 1_773_232_200_000  # 12:30 UTC during US daylight time
    evs = market.lock_events(cal, ["XAUUSD"])
    assert {(e.currency, e.impact) for e in evs} == {("USD", "high"), ("EUR", "medium")}
    rp = RiskProfile(**LOCK, news_lock_impact="medium")
    assert not check(rp, evs, now=T - 14 * MIN, inst=EURM).allowed  # both events: EURUSDm locked
    # the prop list keeps only high impact for the symbols watched, as before
    assert [e.title for e in market.news_events(cal, ["XAUUSD", "EURUSD"])] == ["USD NFP", "USD US CPI (DST)"]


def test_calendar_ok_tracks_the_last_good_fetch():
    m = market.MarketData()
    assert not m.calendar_ok()
    m._cal_ok_at = 1_000.0
    assert m.calendar_ok(now=1_000.0 + 3600) and not m.calendar_ok(now=1_000.0 + 13 * 3600)


# ----- plan: alert, flatten, retries ---------------------------------------------------------------------------
def book():
    pos = [Position(ticket=1, symbol="XAUUSDm", side=Side.BUY, volume=1, open_price=2650, sl=2600),
           Position(ticket=2, symbol="USDJPYm", side=Side.SELL, volume=1, open_price=156, sl=157)]
    pend = [PendingOrder(ticket=3, symbol="XAUUSDm", side=Side.BUY, type=OrderType.LIMIT, volume=1, price=2600, sl=2590)]
    return pos, pend


def canon(s):
    return s[:-1] if s.endswith("m") else s


def test_plan_alerts_once_and_never_flattens_without_the_setting():
    pos, pend = book()
    a = acct(RiskProfile(**LOCK))
    s, acts = news_lock.plan(a, state(), pos, pend, [ev("JPY", "BoJ")], T - 10 * MIN, canon)
    assert [x["kind"] for x in acts] == ["warn"] and x_syms(acts[0]) == ["USDJPYm"]
    assert "stay open" in acts[0]["message"]
    s, acts = news_lock.plan(a, s, pos, pend, [ev("JPY", "BoJ")], T - MIN, canon)
    assert acts == []
    s, acts = news_lock.plan(a, s, pos, pend, [ev("JPY", "BoJ")], T - 20 * MIN, canon)
    assert acts == []  # outside the window


def x_syms(action):
    return action["symbols"]


def test_plan_flatten_window_retries_and_gives_up():
    pos, pend = book()
    a = acct(RiskProfile(**LOCK, news_flatten=True, news_flatten_minutes_before=2))
    s, acts = news_lock.plan(a, state(), pos, pend, [ev()], T - 10 * MIN, canon)
    assert [x["kind"] for x in acts] == ["warn"] and "closed at" in acts[0]["message"]
    s, acts = news_lock.plan(a, s, pos, pend, [ev()], T - 2 * MIN - 1, canon)
    assert acts == []
    s, acts = news_lock.plan(a, s, pos, pend, [ev()], T - 2 * MIN, canon)
    assert [x["kind"] for x in acts] == ["flatten"] and set(acts[0]["symbols"]) == {"XAUUSDm", "USDJPYm"}
    s, acts = news_lock.plan(a, s, pos, pend, [ev()], T - 2 * MIN + 1_000, canon)
    assert acts == []  # retry only after FLATTEN_RETRY_MS
    t = T - 2 * MIN
    kinds = []
    for i in range(1, 6):
        s, acts = news_lock.plan(a, s, pos, pend, [ev()], t + i * news_lock.FLATTEN_RETRY_MS, canon)
        kinds += [x["kind"] for x in acts]
    assert kinds == ["retry", "retry", "gave_up"]
    # nothing left open: nothing to do, ever
    s2, acts = news_lock.plan(a, state(), [], [], [ev()], T - MIN, canon)
    assert acts == []


def test_plan_does_not_flatten_after_the_release_or_unaffected_symbols():
    pos, pend = book()
    a = acct(RiskProfile(**LOCK, news_flatten=True))
    _, acts = news_lock.plan(a, state(), pos, pend, [ev()], T + 1, canon)
    assert [x["kind"] for x in acts] == ["warn"]  # lock still on after the release, but no close
    _, acts = news_lock.plan(a, state(), pos, pend, [ev("GBP", "BoE")], T - MIN, canon)
    assert acts == []  # no GBP symbol open


# ----- engine (simulator) ----------------------------------------------------------------------------------------
class KeySim(SimBroker):
    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.keys = []

    def close_position(self, ticket, volume=None, deviation_points=20, idempotency_key=None):
        self.keys.append((ticket, idempotency_key))
        return super().close_position(ticket, volume, deviation_points, idempotency_key)


LOOSE = dict(daily_loss_pct=50, max_dd_pct=50, max_open_risk_pct=50, risk_per_trade_pct=5)


def make(rp, store=None, sim=None):
    sim = sim or KeySim(auto_walk=False, now_ms=now_ms(), history_minutes=60, seed=3)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    sim.set_price("EURUSD", 1.0450, 1.0451)
    a = AccountConfig(id="n", name="N", platform="sim", kind="demo", risk=rp)
    eng = Engine(Settings(accounts=[a]), store or Store(":memory:"), lambda cfg: InProcessWorker(sim))
    return eng, sim


def outside(sim, sym="XAUUSD", cid="outside-1", sl=2500.0, **kw):
    return sim.send(BrokerOrder(client_order_id=cid, symbol=sym, side=Side.BUY, type=kw.pop("type", OrderType.MARKET),
                                volume=kw.pop("volume", 0.1), sl=sl, **kw))


def rows(eng, action=None):
    r = eng.store.query("SELECT rule, action, detail FROM risk_events ORDER BY id")
    return [x for x in r if action is None or x["action"] == action]


def run(c):
    return asyncio.run(c)


def test_engine_flattens_affected_symbols_once_with_keys_and_survives_restart(tmp_path):
    async def go():
        rp = RiskProfile(**LOOSE, **LOCK, news_flatten=True, news_flatten_minutes_before=2)
        store = Store(str(tmp_path / "t.db"))
        eng, sim = make(rp, store)
        await eng.start(poll=False)
        outside(sim, "XAUUSD", "outside-1")
        outside(sim, "EURUSD", "outside-2", sl=1.0300)
        outside(sim, "XAUUSD", "outside-3", type=OrderType.LIMIT, price=2600.0, sl=2590.0)
        t = now_ms()
        # a EUR event: EURUSD is flattened, gold (USD only) and its pending order stay
        eng.news = [risk.NewsEvent(time_ms=t + MIN, title="EUR CPI", currency="EUR")]
        await eng.refresh("n")
        rt = eng.rt("n")
        assert [p.symbol for p in rt.positions] == ["XAUUSD"] and len(rt.pendings) == 1  # gold and its order stay
        assert len(rows(eng, "news_flatten")) == 1 and len(rows(eng, "news_warn")) == 1
        assert sim.keys and all(k and k.startswith("newsflat-") for _, k in sim.keys)
        for _ in range(3):
            await eng.refresh("n")
        assert len(rows(eng, "news_flatten")) == 1 and rows(eng, "news_flatten_retry") == []
        await eng.stop()
        # restart on the same store: the same event never starts a second flatten or alert
        eng2, _ = make(rp, Store(str(tmp_path / "t.db")), sim)
        await eng2.start(poll=False)
        eng2.news = [risk.NewsEvent(time_ms=t + MIN, title="EUR CPI", currency="EUR")]
        outside(sim, "EURUSD", "outside-4", sl=1.0300)  # reopened outside the terminal right after the restart
        await eng2.refresh("n")
        assert len(rows(eng2, "news_flatten")) == 1 and len(rows(eng2, "news_warn")) == 1
        key = news_lock.event_key(eng2.news[0])
        assert eng2.rt("n").state.news_tries[key] == 1  # persisted: the next try is a bounded retry, not a new run
        await eng2.stop()
    run(go())


def test_engine_lock_refuses_entries_allows_close_and_tightening():
    async def go():
        rp = RiskProfile(**LOOSE, **LOCK)  # lock on, flatten off
        eng, sim = make(rp)
        await eng.start(poll=False)
        outside(sim, "XAUUSD", "outside-1")
        outside(sim, "XAUUSD", "outside-2", type=OrderType.LIMIT, price=2600.0, sl=2590.0)
        eng.news = [risk.NewsEvent(time_ms=now_ms() + MIN, title="USD NFP", currency="USD")]
        await eng.refresh("n")
        rt = eng.rt("n")
        assert len(rt.positions) == 1 and rows(eng, "news_flatten") == []  # never closes without the setting
        assert len(rows(eng, "news_warn")) == 1
        r = await eng.place(OrderRequest(client_order_id="news-entry-1", account_id="n", symbol="XAUUSD",
                                         side=Side.BUY, risk_pct=0.5, sl=2640.0))
        assert not r["ok"] and any(x.startswith("news lock: USD NFP") for x in r["decision"]["reasons"])
        pos, pend = rt.positions[0], rt.pendings[0]
        assert (await eng.modify("n", pos.ticket, sl=2600.0))["ok"]  # tighter: allowed
        assert not (await eng.modify("n", pos.ticket, sl=2400.0))["ok"]  # looser: refused
        assert (await eng.modify("n", pend.ticket, sl=2595.0))["ok"]  # pending tightened: allowed
        bad = await eng.modify("n", pend.ticket, sl=2500.0)
        assert not bad["ok"] and "news lock" in bad["message"]
        assert (await eng.close("n", pos.ticket))["ok"]  # closes always work
        view = eng.account_view(rt)
        assert view["news_lock"]["enabled"] and view["news_lock"]["active"][0]["title"] == "USD NFP"
        await eng.stop()
    run(go())


def test_engine_calendar_down_fails_open_with_flag():
    async def go():
        rp = RiskProfile(**LOOSE, **LOCK, news_flatten=True)
        eng, sim = make(rp)
        await eng.start(poll=False)
        assert eng.news is None  # nothing loaded yet = unavailable
        outside(sim, "XAUUSD", "outside-1")
        await eng.refresh("n")
        rt = eng.rt("n")
        assert len(rt.positions) == 1 and rows(eng, "news_flatten") == []
        assert len(rows(eng, "calendar_unavailable")) == 1
        d = await eng.preview(OrderRequest(client_order_id="news-entry-2", account_id="n", symbol="XAUUSD",
                                           side=Side.BUY, risk_pct=0.5, sl=2640.0))
        assert d.allowed and news_lock.CALENDAR_DOWN_TEXT in d.warnings
        assert eng.account_view(rt)["news_lock"]["warning"] == news_lock.CALENDAR_DOWN_TEXT
        await eng.refresh("n")
        assert len(rows(eng, "calendar_unavailable")) == 1
        await eng.stop()
    run(go())
