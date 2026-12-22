"""UX-11 engine side: pending expiry (GTC/day) and deviation bounds.

Stop-limit already existed in the engine; expiry did not: MT5 always sent
ORDER_TIME_GTC and the simulator never expired a pending order.
"""
import pytest
from pydantic import ValidationError

from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.models import OrderRequest, OrderType, Side


def req(**kw):
    base = dict(client_order_id="ticket-0001", account_id="paper", symbol="XAUUSD",
                side=Side.BUY, volume=0.1, sl=2600.0)
    return OrderRequest(**{**base, **kw})


def test_deviation_is_bounded():
    assert req(deviation_points=0).deviation_points == 0
    assert req(deviation_points=1000).deviation_points == 1000
    with pytest.raises(ValidationError):
        req(deviation_points=-1)
    with pytest.raises(ValidationError):
        req(deviation_points=1001)


def test_day_expiry_is_pending_only():
    assert req(type=OrderType.LIMIT, price=2600.0, expiry="day").expiry == "day"
    assert req().expiry == "gtc"
    with pytest.raises(ValidationError):
        req(expiry="day")  # a market order has nothing to expire
    with pytest.raises(ValidationError):
        req(type=OrderType.LIMIT, price=2600.0, expiry="week")


def _pending(sim, expiry):
    return sim.send(BrokerOrder(client_order_id="ticket-sim1", symbol="XAUUSD", side=Side.BUY,
                                type=OrderType.LIMIT, volume=0.1, price=2000.0, sl=1900.0, expiry=expiry))


def test_sim_day_pending_expires_at_utc_midnight_gtc_stays():
    # 23:00 UTC; the limit is far below the market so it never fills
    from datetime import datetime, timezone
    t0 = int(datetime(2026, 12, 22, 23, 0, tzinfo=timezone.utc).timestamp() * 1000)
    sim = SimBroker(auto_walk=False, now_ms=t0)
    assert _pending(sim, "day").ok
    assert len(sim.pending_orders()) == 1
    sim.set_time(t0 + 2 * 3_600_000)  # past UTC midnight
    assert sim.pending_orders() == []

    sim2 = SimBroker(auto_walk=False, now_ms=t0)
    assert _pending(sim2, "gtc").ok
    sim2.set_time(t0 + 2 * 3_600_000)
    assert len(sim2.pending_orders()) == 1


def test_mt5_day_expiry_pending_request():
    from test_mt5_adapter import FakeMT5, broker
    fake = FakeMT5()
    fake.ORDER_TIME_DAY = 1
    b = broker(fake)
    b.send(BrokerOrder(client_order_id="tt-day", symbol="XAUUSD", side=Side.BUY, type=OrderType.LIMIT,
                       volume=0.1, price=2600.0, sl=2550.0, expiry="day"))
    assert fake.sent[-1]["type_time"] == fake.ORDER_TIME_DAY
    b.send(BrokerOrder(client_order_id="tt-gtc", symbol="XAUUSD", side=Side.BUY, type=OrderType.LIMIT,
                       volume=0.1, price=2600.0, sl=2550.0))
    assert fake.sent[-1]["type_time"] == fake.ORDER_TIME_GTC
