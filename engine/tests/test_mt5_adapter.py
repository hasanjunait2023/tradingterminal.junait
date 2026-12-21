"""MT5 adapter against a fake MetaTrader5 module: checks the order_send requests we build.
The real terminal behaviour is verified on Windows (see STATUS.md, VERIFY-ON-PC)."""
import time
from types import SimpleNamespace as NS

import numpy as np

from tt_engine.brokers.base import BrokerOrder
from tt_engine.brokers.mt5 import MT5Broker
from tt_engine.models import OrderType, Side


class FakeMT5:
    TRADE_ACTION_DEAL, TRADE_ACTION_PENDING, TRADE_ACTION_SLTP, TRADE_ACTION_MODIFY, TRADE_ACTION_REMOVE = 1, 5, 6, 7, 8
    ORDER_TYPE_BUY, ORDER_TYPE_SELL, ORDER_TYPE_BUY_LIMIT, ORDER_TYPE_SELL_LIMIT = 0, 1, 2, 3
    ORDER_TYPE_BUY_STOP, ORDER_TYPE_SELL_STOP, ORDER_TYPE_BUY_STOP_LIMIT, ORDER_TYPE_SELL_STOP_LIMIT = 4, 5, 6, 7
    ORDER_FILLING_FOK, ORDER_FILLING_IOC, ORDER_FILLING_RETURN = 0, 1, 2
    ORDER_TIME_GTC = 0
    TIMEFRAME_M1, TIMEFRAME_H1 = 1, 16385

    def __init__(self, offset_s=7200, filling_mode=2):
        self.offset = offset_s
        self.sent = []
        self.filling_mode = filling_mode
        self.init_kwargs = None

    def initialize(self, **kw):
        self.init_kwargs = kw
        return True

    def last_error(self):
        return (0, "ok")

    def shutdown(self):
        pass

    def account_info(self):
        return NS(login=123, server="Exness-MT5Real", currency="USD", balance=1000.0, equity=1000.0, margin=0.0,
                  margin_free=1000.0, leverage=500)

    def symbol_select(self, s, on):
        return True

    def symbol_info(self, s):
        return NS(digits=2, trade_tick_size=0.01, trade_tick_value=1.0, trade_tick_value_loss=1.0,
                  trade_contract_size=100, volume_min=0.01, volume_step=0.01, volume_max=200, trade_stops_level=0,
                  filling_mode=self.filling_mode)

    def symbol_info_tick(self, s):
        now = time.time() + self.offset
        return NS(bid=2650.0, ask=2650.2, time=int(now), time_msc=int(now * 1000))

    def order_send(self, req):
        self.sent.append(dict(req))
        if req.get("type_filling") == self.ORDER_FILLING_FOK and not (self.filling_mode & 1):
            return NS(retcode=10030, comment="Unsupported filling mode", order=0, deal=0, price=0, volume=0)
        return NS(retcode=10009, comment="Request executed", order=55, deal=77, price=req.get("price", 0),
                  volume=req.get("volume", 0))

    def history_deals_get(self, *a, **kw):
        if "ticket" in kw:
            return [NS(position_id=55)]
        return []

    def positions_get(self, ticket=None):
        return [NS(ticket=55, symbol="XAUUSD", type=0, volume=0.2, price_open=2650.2, sl=2645.2, tp=0.0, profit=1.0,
                   swap=0.0, time_msc=int((time.time() + self.offset) * 1000), magic=0, comment="")]

    def orders_get(self, ticket=None):
        return []

    def copy_rates_from(self, sym, tf, end, n):
        t0 = int(time.time()) // 60 * 60 + self.offset
        rows = [(t0 - 60 * i, 1.0, 2.0, 0.5, 1.5, 10, 0, 0) for i in range(n)]
        return np.array(rows, dtype=[("time", "i8"), ("open", "f8"), ("high", "f8"), ("low", "f8"), ("close", "f8"),
                                     ("tick_volume", "i8"), ("spread", "i4"), ("real_volume", "i8")])


def broker(fake):
    b = MT5Broker(terminal_path=r"C:\MT5\exness-1\terminal64.exe", login=123, server="Exness-MT5Real",
                  password="secret", mt5_module=fake)
    b.connect()
    return b


def test_connect_uses_portable_and_detects_server_offset():
    fake = FakeMT5(offset_s=7200)
    b = broker(fake)
    assert fake.init_kwargs["portable"] is True and fake.init_kwargs["login"] == 123
    assert b.offset_ms == 7_200_000
    assert b._password is None  # dropped after connect
    pos = b.positions()[0]
    assert abs(pos.open_time_ms - time.time() * 1000) < 5_000  # converted back to real UTC


def test_market_buy_request_and_filling_fallback():
    fake = FakeMT5(filling_mode=2)  # IOC only
    b = broker(fake)
    res = b.send(BrokerOrder(client_order_id="tt-abc", symbol="XAUUSD", side=Side.BUY, type=OrderType.MARKET,
                             volume=0.2, sl=2645.2, tp=2660.2, comment="manual ✓ ü"))
    assert res.ok and res.position_ticket == 55
    req = fake.sent[-1]
    assert req["action"] == fake.TRADE_ACTION_DEAL and req["type"] == fake.ORDER_TYPE_BUY
    assert req["price"] == 2650.2 and req["type_filling"] == fake.ORDER_FILLING_IOC
    assert req["comment"] == "manual"  # non-ASCII stripped, <= 31 chars


def test_pending_stop_limit_request():
    fake = FakeMT5()
    b = broker(fake)
    b.send(BrokerOrder(client_order_id="tt-x", symbol="XAUUSD", side=Side.SELL, type=OrderType.STOP_LIMIT,
                       volume=0.1, price=2640.0, stop_limit_price=2641.0, sl=2646.0))
    req = fake.sent[-1]
    assert req["action"] == fake.TRADE_ACTION_PENDING and req["type"] == fake.ORDER_TYPE_SELL_STOP_LIMIT
    assert req["stoplimit"] == 2641.0 and req["type_filling"] == fake.ORDER_FILLING_RETURN


def test_close_and_modify_requests():
    fake = FakeMT5()
    b = broker(fake)
    b.close_position(55)
    req = fake.sent[-1]
    assert req["position"] == 55 and req["type"] == fake.ORDER_TYPE_SELL and req["price"] == 2650.0
    b.modify_position(55, 2648.0, None)
    req = fake.sent[-1]
    assert req["action"] == fake.TRADE_ACTION_SLTP and req["sl"] == 2648.0 and req["tp"] == 0.0


def test_bars_are_utc_and_ascending():
    fake = FakeMT5(offset_s=10800)
    b = broker(fake)
    bars = b.bars("XAUUSD", "1", None, None, 5)
    assert [x.time for x in bars] == sorted(x.time for x in bars)
    assert abs(bars[-1].time - time.time() * 1000) < 120_000


def test_offset_from_tick_time_rejects_stale_and_absurd():
    now = 1_800_000_000.0
    assert MT5Broker.offset_from_tick_time(now + 7200 + 20, now) == 120  # fresh UTC+2 tick
    assert MT5Broker.offset_from_tick_time(now - 2 * 86400 + 600, now) is None  # weekend-stale tick
    assert MT5Broker.offset_from_tick_time(now + 10 * 60, now) is None  # 10 min off any 30-min step
    assert MT5Broker.offset_from_tick_time(0, now) is None


def test_offset_unknown_at_weekend_then_learned_from_live_tick():
    fake = FakeMT5(offset_s=10800)
    stale = {"on": True}
    real_tick = fake.symbol_info_tick

    def tick(s):
        t = real_tick(s)
        if stale["on"]:  # market closed: last tick is two days old
            old = t.time - 2 * 86400
            return NS(bid=t.bid, ask=t.ask, time=old, time_msc=old * 1000)
        return t

    fake.symbol_info_tick = tick
    b = MT5Broker(terminal_path="", login=123, server="x", mt5_module=fake)
    b.connect()
    assert not b.offset_known
    stale["on"] = False
    tk = b.tick("XAUUSD")
    assert b.offset_known and b.offset_ms == 10800 * 1000
    assert abs(tk.time_ms - time.time() * 1000) < 5000


def test_offset_given_in_settings_is_never_overridden():
    fake = FakeMT5(offset_s=10800)
    b = MT5Broker(terminal_path="", login=123, server="x", server_utc_offset_min=120, mt5_module=fake)
    b.connect()
    b.tick("XAUUSD")
    assert b.offset_ms == 120 * 60_000


def test_instrument_tick_value_refreshes_after_ttl():
    fake = FakeMT5()
    b = broker(fake)
    first = b.instrument("XAUUSD")
    real = fake.symbol_info
    fake.symbol_info = lambda s: NS(**{**vars(real(s)), "trade_tick_value": 1.25, "trade_tick_value_loss": 1.25})
    assert b.instrument("XAUUSD").tick_value == first.tick_value  # cached
    b._inst_cache["XAUUSD"] = (time.time() - 60, first)  # age the cache past the TTL
    assert b.instrument("XAUUSD").tick_value == 1.25
