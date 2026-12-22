"""SEC-02/03/05 (2026-12-22 audit): demo/live lock, unknown-on-None, stale-tick + spread guard."""
import asyncio
import time
from types import SimpleNamespace as NS

import pytest

from tt_engine import risk
from tt_engine.brokers.base import BrokerError, BrokerOrder
from tt_engine.brokers.mt5 import MT5Broker
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import (
    AccountConfig, AccountInfo, Instrument, OrderRequest, OrderResult, OrderType, RiskProfile, Side, Tick,
)
from tests.test_mt5_adapter import FakeMT5

GOLD = Instrument(broker_symbol="XAUUSD", canonical="XAUUSD", digits=2, tick_size=0.01, tick_value=1.0,
                  contract_size=100, min_lot=0.01, lot_step=0.01, max_lot=100)
NOW = 1_800_000_000_000


def ctx(time_ms=NOW, bid=2650.00, ask=2650.20):
    return risk.MarketContext(tick=Tick(symbol="XAUUSD", bid=bid, ask=ask, time_ms=time_ms), instrument=GOLD)


def acct(**kw):
    base = dict(id="a", name="A", platform="mt5", kind="demo", server="Exness-MT5Trial17")
    base.update(kw)
    return AccountConfig(**base)


def info(trade_mode=0, server="Exness-MT5Trial17"):
    return AccountInfo(balance=10_000.0, equity=10_000.0, server=server, trade_mode=trade_mode)


def state():
    return risk.RiskState(day_key="d", day_start_balance=10_000.0, day_start_equity=10_000.0,
                          peak_equity=10_000.0, peak_balance=10_000.0)


def req(**kw):
    base = dict(client_order_id="test-0001", account_id="a", symbol="XAUUSD", side=Side.BUY, risk_pct=1.0,
                sl=2645.20)
    base.update(kw)
    return OrderRequest(**base)


def check(r=None, a=None, i=None, c=None, now=NOW):
    return risk.check_order(r or req(), a or acct(), i or info(), state(), c or ctx(), [], [], now)


# ----- SEC-02 demo/live lock -----------------------------------------------------------------

def test_demo_kind_on_real_terminal_is_blocked():
    d = check(i=info(trade_mode=2))
    assert not d.allowed and any("REAL" in r and "demo" in r for r in d.reasons)


def test_demo_kind_on_demo_terminal_is_allowed():
    assert check().allowed


def test_live_kind_on_demo_terminal_is_blocked():
    d = check(a=acct(kind="live"), i=info(trade_mode=0))
    assert not d.allowed and any("trade_mode" in r or "demo" in r for r in d.reasons)


def test_live_kind_on_real_terminal_is_allowed():
    assert check(a=acct(kind="live"), i=info(trade_mode=2)).allowed


def test_prop_kind_allows_demo_or_real_server_but_not_contest():
    assert check(a=acct(kind="prop"), i=info(trade_mode=0)).allowed
    assert check(a=acct(kind="prop"), i=info(trade_mode=2)).allowed
    assert not check(a=acct(kind="prop"), i=info(trade_mode=1)).allowed


def test_unknown_trade_mode_on_mt5_is_blocked():
    assert not check(i=info(trade_mode=-1)).allowed


def test_server_mismatch_is_blocked():
    d = check(i=info(server="Exness-MT5Real9"))
    assert not d.allowed and any("server" in r for r in d.reasons)


def test_sim_paper_is_not_locked_by_trade_mode():
    d = check(a=acct(platform="sim", server=""), i=info(trade_mode=-1, server="Sim-Paper"))
    assert d.allowed, d.reasons


class ModeMT5(FakeMT5):
    def __init__(self, trade_mode, server="Exness-MT5Trial17"):
        super().__init__(offset_s=0)
        self._trade_mode, self._server = trade_mode, server

    def account_info(self):
        return NS(login=123, server=self._server, currency="USD", balance=1000.0, equity=1000.0, margin=0.0,
                  margin_free=1000.0, leverage=500, trade_mode=self._trade_mode)


def test_mt5_connect_refuses_real_account_labelled_demo():
    b = MT5Broker(terminal_path="", login=123, server="Exness-MT5Trial17", account_kind="demo",
                  mt5_module=ModeMT5(trade_mode=2))
    with pytest.raises(BrokerError, match="REAL"):
        b.connect()


def test_mt5_connect_refuses_server_mismatch():
    b = MT5Broker(terminal_path="", login=123, server="Exness-MT5Trial17", account_kind="demo",
                  mt5_module=ModeMT5(trade_mode=0, server="Other-Server"))
    with pytest.raises(BrokerError, match="server"):
        b.connect()


def test_mt5_connect_accepts_matching_demo():
    b = MT5Broker(terminal_path="", login=123, server="Exness-MT5Trial17", account_kind="demo",
                  mt5_module=ModeMT5(trade_mode=0))
    assert b.connect().trade_mode == 0


# ----- SEC-03 order_send None / ambiguous retcode = unknown ----------------------------------

class NoneMT5(ModeMT5):
    def order_send(self, req):
        self.sent.append(dict(req))
        return None

    def last_error(self):
        return (-10004, "no connection")


class RetcodeMT5(ModeMT5):
    def __init__(self, retcode):
        super().__init__(trade_mode=0)
        self._retcode = retcode

    def order_send(self, req):
        self.sent.append(dict(req))
        return NS(retcode=self._retcode, comment="x", order=0, deal=0, price=0, volume=0)


def _send(fake):
    b = MT5Broker(terminal_path="", login=123, server="Exness-MT5Trial17", account_kind="demo", mt5_module=fake)
    b.connect()
    return b.send(BrokerOrder(client_order_id="tt-abc", symbol="XAUUSD", side=Side.BUY, type=OrderType.MARKET,
                              volume=0.2, sl=2645.2))


def test_order_send_none_is_unknown_not_rejected():
    res = _send(NoneMT5(trade_mode=0))
    assert not res.ok and res.unknown


@pytest.mark.parametrize("retcode", [10011, 10012, 10031])  # error / timeout / no connection: outcome unproven
def test_ambiguous_retcodes_are_unknown(retcode):
    res = _send(RetcodeMT5(retcode))
    assert not res.ok and res.unknown


@pytest.mark.parametrize("retcode", [10004, 10006, 10016, 10019])  # requote/reject/invalid stops/no money: definite
def test_definite_retcodes_stay_rejected(retcode):
    res = _send(RetcodeMT5(retcode))
    assert not res.ok and not res.unknown


def test_engine_marks_unknown_result_and_blocks_next_order():
    class UnknownSim(SimBroker):
        def send(self, order):
            return OrderResult(ok=False, unknown=True, message="order_send returned nothing")

    async def go():
        t0 = int(time.time() * 1000)
        sim = UnknownSim(auto_walk=False, now_ms=t0, history_minutes=60, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        cfg = AccountConfig(id="a0", name="A0", platform="sim")
        eng = Engine(Settings(accounts=[cfg]), Store(":memory:"), lambda c: InProcessWorker(sim))
        await eng.start(poll=False)
        r = await eng.place(OrderRequest(client_order_id="unk-00000001", account_id="a0", symbol="XAUUSD",
                                         side=Side.BUY, risk_pct=1.0, sl=2645.20))
        assert not r["ok"] and r["status"] == "unknown", r
        row = eng.store.one("SELECT status FROM orders WHERE client_order_id='unk-00000001'")
        assert row["status"] == "unknown"
        r2 = await eng.place(OrderRequest(client_order_id="unk-00000002", account_id="a0", symbol="XAUUSD",
                                          side=Side.BUY, risk_pct=1.0, sl=2645.20))
        assert not r2["ok"] and any("unknown" in x for x in r2["decision"]["reasons"])

    asyncio.run(go())


# ----- SEC-05 stale tick + spread -------------------------------------------------------------

def test_missing_tick_timestamp_is_blocked():
    d = check(c=ctx(time_ms=0))
    assert not d.allowed and any("timestamp" in r or "old" in r for r in d.reasons)


def test_future_tick_is_blocked():
    d = check(c=ctx(time_ms=NOW + 60_000))
    assert not d.allowed and any("future" in r for r in d.reasons)


def test_small_clock_skew_is_allowed():
    assert check(c=ctx(time_ms=NOW + 1_000)).allowed


def test_market_order_tick_older_than_5s_is_blocked():
    d = check(c=ctx(time_ms=NOW - 6_000))
    assert not d.allowed and any("old" in r for r in d.reasons)


def test_pending_order_tick_up_to_30s_is_allowed_but_31s_blocked():
    pend = req(type=OrderType.LIMIT, price=2640.0, sl=2635.0)
    assert check(r=pend, c=ctx(time_ms=NOW - 20_000)).allowed
    assert not check(r=pend, c=ctx(time_ms=NOW - 31_000)).allowed


def test_spread_above_cap_of_stop_is_blocked():
    # spread 0.60, stop distance 5.00 -> 12% is the cap; 0.70 spread = 14% must block
    d = check(c=ctx(bid=2649.50, ask=2650.20))
    assert not d.allowed and any("spread" in r for r in d.reasons)


def test_spread_within_cap_is_allowed_and_cap_is_tightenable():
    assert check().allowed  # 0.20 / 5.00 = 4%
    tight = acct(risk=RiskProfile(max_spread_pct_of_stop=3.0))
    assert not check(a=tight).allowed


def test_spread_cap_cannot_be_loosened_past_ceiling():
    ceiling = RiskProfile()  # default cap
    assert RiskProfile(max_spread_pct_of_stop=6.0).is_not_looser_than(ceiling)
    assert not RiskProfile(max_spread_pct_of_stop=50.0).is_not_looser_than(ceiling)
    assert not RiskProfile(max_spread_pct_of_stop=0.0).is_not_looser_than(ceiling)  # 0 = off = looser


def test_queue_full_send_is_rejected_not_unknown():
    """Worker queue full/timeout = provably never sent: plain rejection, no unknown block."""
    from tt_engine.brokers.worker import WorkerQueueTimeout

    class QueueSim(SimBroker):
        def send(self, order):
            raise WorkerQueueTimeout("send waited in the account queue and was dropped; not executed")

    async def go():
        t0 = int(time.time() * 1000)
        sim = QueueSim(auto_walk=False, now_ms=t0, history_minutes=60, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        cfg = AccountConfig(id="a0", name="A0", platform="sim")
        eng = Engine(Settings(accounts=[cfg]), Store(":memory:"), lambda c: InProcessWorker(sim))
        await eng.start(poll=False)
        r = await eng.place(OrderRequest(client_order_id="qf-000000001", account_id="a0", symbol="XAUUSD",
                                         side=Side.BUY, risk_pct=1.0, sl=2645.20))
        assert not r["ok"] and r["status"] == "rejected", r
        row = eng.store.one("SELECT status FROM orders WHERE client_order_id='qf-000000001'")
        assert row["status"] == "rejected"
        # no unknown-order block: the next preview is not refused for that reason
        d = await eng.preview(OrderRequest(client_order_id="qf-000000002", account_id="a0", symbol="XAUUSD",
                                           side=Side.BUY, risk_pct=1.0, sl=2645.20))
        assert not any("unknown" in x for x in d.reasons), d.reasons

    asyncio.run(go())
