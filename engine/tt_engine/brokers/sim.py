"""Simulated broker: a paper account with realistic fills, used for demo mode and tests.

Prices come from a seeded random walk (or are set by hand in tests). Market orders fill at
ask/bid, SL/TP and pending orders trigger on each price update, every fill becomes a Deal,
so the journal, the risk engine and the UI work exactly as with MT5.
"""
from __future__ import annotations

import itertools
from collections import deque
import math
import random
import threading
import time
from typing import Optional

from ..models import AccountInfo, Deal, Instrument, OrderResult, OrderType, PendingOrder, Position, Side, Tick
from .base import Bar, BrokerAdapter, BrokerError, BrokerOrder, TIMEFRAME_MINUTES, normalize_timeframe

# symbol: (digits, tick_size, tick_value per lot, contract, start price, spread, vol per minute)
DEFAULT_SYMBOLS: dict[str, tuple[int, float, float, float, float, float, float]] = {
    "XAUUSD": (2, 0.01, 1.0, 100, 2650.0, 0.12, 0.0006),
    "XAGUSD": (3, 0.001, 5.0, 5000, 30.5, 0.012, 0.0008),
    "EURUSD": (5, 0.00001, 1.0, 100000, 1.0450, 0.00006, 0.00025),
    "GBPUSD": (5, 0.00001, 1.0, 100000, 1.2650, 0.00008, 0.0003),
    "USDJPY": (3, 0.001, 0.64, 100000, 156.20, 0.008, 0.0003),
    "USOIL": (3, 0.001, 1.0, 1000, 70.20, 0.02, 0.0008),
    "BTCUSD": (2, 0.01, 0.01, 1, 98000.0, 8.0, 0.0012),
    "ETHUSD": (2, 0.01, 0.01, 1, 3500.0, 0.8, 0.0014),
}

RETCODE_DONE = 10009
RETCODE_PLACED = 10008
RETCODE_INVALID = 10013
RETCODE_NO_MONEY = 10019


class SimBroker(BrokerAdapter):
    def __init__(
        self,
        balance: float = 10_000.0,
        currency: str = "USD",
        seed: int = 7,
        history_minutes: int = 20_000,
        auto_walk: bool = True,
        leverage: int = 500,
        commission_per_lot: float = 0.0,
        now_ms: Optional[int] = None,
    ) -> None:
        self._lock = threading.RLock()
        self._rng = random.Random(seed)
        self._balance = balance
        self._currency = currency
        self._leverage = leverage
        self._commission = commission_per_lot
        self._ids = itertools.count(1000)
        self._positions: dict[int, Position] = {}
        self._pendings: dict[int, PendingOrder] = {}
        self._deals: list[Deal] = []
        self._auto = auto_walk
        self._fixed_now = now_ms
        self._inst: dict[str, Instrument] = {}
        self._quote: dict[str, tuple[float, float, int]] = {}
        self._m1: dict[str, list[list[float]]] = {}  # [t, o, h, l, c, v]
        self._ticks: dict[str, deque] = {}  # recent (t, bid) for seconds/tick charts
        self._vol: dict[str, float] = {}
        self._spread: dict[str, float] = {}
        self._last_walk_ms = self._now()
        for sym, (digits, ts, tv, cs, px, spr, vol) in DEFAULT_SYMBOLS.items():
            self._inst[sym] = Instrument(
                broker_symbol=sym, canonical=sym, digits=digits, tick_size=ts, tick_value=tv,
                contract_size=cs, min_lot=0.01, lot_step=0.01, max_lot=200.0,
            )
            self._vol[sym] = vol
            self._spread[sym] = spr
            self._seed_history(sym, px, history_minutes)

    # ----- clock and prices -------------------------------------------------
    def _now(self) -> int:
        return self._fixed_now if self._fixed_now is not None else int(time.time() * 1000)

    def set_time(self, now_ms: int) -> None:
        self._fixed_now = now_ms

    def _seed_history(self, sym: str, price: float, minutes: int) -> None:
        now_min = self._now() // 60_000 * 60_000
        start = now_min - minutes * 60_000
        vol = self._vol[sym]
        bars: list[list[float]] = []
        p = price
        for i in range(minutes + 1):
            t = start + i * 60_000
            o = p
            hi = lo = o
            for _ in range(4):
                p = p * math.exp(self._rng.gauss(0, vol / 2))
                hi, lo = max(hi, p), min(lo, p)
            bars.append([t, o, hi, lo, p, float(self._rng.randint(20, 400))])
        self._m1[sym] = bars
        self._set_quote(sym, p, self._now())

    def _round(self, sym: str, x: float) -> float:
        ts = self._inst[sym].tick_size
        return round(round(x / ts) * ts, self._inst[sym].digits)

    def _set_quote(self, sym: str, mid: float, t: int) -> None:
        half = self._spread[sym] / 2
        self._quote[sym] = (self._round(sym, mid - half), self._round(sym, mid + half), t)

    def _walk(self) -> None:
        if not self._auto:
            return
        now = self._now()
        if now - self._last_walk_ms < 200:
            return
        steps = min(50, max(1, (now - self._last_walk_ms) // 200))
        self._last_walk_ms = now
        for sym in self._inst:
            bid, ask, _ = self._quote[sym]
            mid = (bid + ask) / 2
            for _ in range(int(steps)):
                mid *= math.exp(self._rng.gauss(0, self._vol[sym] / 17))
            self._apply_price(sym, mid, now)
        self._process()

    def _apply_price(self, sym: str, mid: float, t: int) -> None:
        self._set_quote(sym, mid, t)
        bid = self._quote[sym][0]
        self._ticks.setdefault(sym, deque(maxlen=200_000)).append((t, bid))
        bars = self._m1[sym]
        bar_t = t // 60_000 * 60_000
        if bars and bars[-1][0] == bar_t:
            b = bars[-1]
            b[2], b[3], b[4] = max(b[2], bid), min(b[3], bid), bid
            b[5] += 1
        else:
            bars.append([bar_t, bid, bid, bid, bid, 1.0])

    def set_price(self, sym: str, bid: float, ask: Optional[float] = None) -> None:
        """Tests and replay: move a symbol to an exact quote and process triggers."""
        with self._lock:
            ask = ask if ask is not None else bid + self._spread[sym]
            t = self._now()
            self._quote[sym] = (bid, ask, t)
            bars = self._m1[sym]
            bar_t = t // 60_000 * 60_000
            if bars and bars[-1][0] == bar_t:
                b = bars[-1]
                b[2], b[3], b[4] = max(b[2], bid), min(b[3], bid), bid
            else:
                bars.append([bar_t, bid, bid, bid, bid, 1.0])
            self._process()

    # ----- money ------------------------------------------------------------
    def _pnl(self, p: Position, bid: float, ask: float) -> float:
        inst = self._inst[p.symbol]
        exit_px = bid if p.side is Side.BUY else ask
        return (exit_px - p.open_price) * p.side.sign * inst.tick_value / inst.tick_size * p.volume

    def _margin(self) -> float:
        m = 0.0
        for p in self._positions.values():
            inst = self._inst[p.symbol]
            m += p.open_price * inst.contract_size * p.volume / self._leverage
        return m

    def _refresh_profit(self) -> None:
        for p in self._positions.values():
            bid, ask, _ = self._quote[p.symbol]
            p.profit = round(self._pnl(p, bid, ask), 2)

    # ----- triggers -----------------------------------------------------------
    def _process(self) -> None:
        for p in list(self._positions.values()):
            bid, ask, _ = self._quote[p.symbol]
            px = bid if p.side is Side.BUY else ask
            if p.sl is not None and (px - p.sl) * p.side.sign <= 0:
                self._close(p, p.volume, px, "sl")  # fills at market: a gap through the SL slips
            elif p.tp is not None and (px - p.tp) * p.side.sign >= 0:
                self._close(p, p.volume, p.tp, "tp")  # TP is a limit: fills at its price
        for o in list(self._pendings.values()):
            bid, ask, _ = self._quote[o.symbol]
            mkt = ask if o.side is Side.BUY else bid
            hit = False
            if o.type is OrderType.LIMIT:
                hit = (o.price - mkt) * o.side.sign >= 0
            elif o.type in (OrderType.STOP, OrderType.STOP_LIMIT):
                hit = (mkt - o.price) * o.side.sign >= 0
            if hit:
                del self._pendings[o.ticket]
                if o.type is OrderType.STOP_LIMIT:
                    assert o.stop_limit_price is not None
                    self._pendings[o.ticket] = o.model_copy(update={"type": OrderType.LIMIT, "price": o.stop_limit_price, "stop_limit_price": None})
                    continue
                fill = mkt if o.type is OrderType.STOP else o.price
                self._open(o.symbol, o.side, o.volume, fill, o.sl, o.tp, o.comment, o.ticket)
        self._refresh_profit()

    def _open(self, sym: str, side: Side, vol: float, price: float, sl, tp, comment: str, order_ticket: int) -> Position:
        ticket = next(self._ids)
        t = self._now()
        pos = Position(ticket=ticket, symbol=sym, side=side, volume=vol, open_price=price, sl=sl, tp=tp, open_time_ms=t, comment=comment)
        self._positions[ticket] = pos
        comm = -self._commission * vol / 2
        self._balance += comm
        self._deals.append(Deal(deal_id=next(self._ids), position_id=ticket, order_ticket=order_ticket, symbol=sym,
                                side=side, entry="in", volume=vol, price=price, time_ms=t, commission=comm, comment=comment))
        return pos

    def _close(self, p: Position, vol: float, price: float, reason: str) -> Deal:
        inst = self._inst[p.symbol]
        profit = round((price - p.open_price) * p.side.sign * inst.tick_value / inst.tick_size * vol, 2)
        comm = -self._commission * vol / 2
        self._balance += profit + comm
        t = self._now()
        exit_side = Side.SELL if p.side is Side.BUY else Side.BUY
        d = Deal(deal_id=next(self._ids), position_id=p.ticket, order_ticket=next(self._ids), symbol=p.symbol,
                 side=exit_side, entry="out", volume=vol, price=price, time_ms=t, commission=comm, profit=profit, comment=reason)
        self._deals.append(d)
        remaining = round(p.volume - vol, 8)
        if remaining <= 1e-9:
            del self._positions[p.ticket]
        else:
            p.volume = remaining
        return d

    # ----- BrokerAdapter --------------------------------------------------------
    def connect(self) -> AccountInfo:
        return self.account_info()

    def account_info(self) -> AccountInfo:
        with self._lock:
            self._walk()
            self._refresh_profit()
            floating = sum(p.profit for p in self._positions.values())
            margin = self._margin()
            equity = self._balance + floating
            return AccountInfo(login=1, server="Sim-Paper", currency=self._currency, balance=round(self._balance, 2),
                               equity=round(equity, 2), margin=round(margin, 2), margin_free=round(equity - margin, 2),
                               leverage=self._leverage)

    def symbols(self) -> list[str]:
        return list(self._inst)

    def instrument(self, symbol: str) -> Instrument:
        if symbol not in self._inst:
            raise BrokerError(f"unknown symbol {symbol}")
        return self._inst[symbol]

    def tick(self, symbol: str) -> Tick:
        with self._lock:
            self._walk()
            if symbol not in self._quote:
                raise BrokerError(f"unknown symbol {symbol}")
            bid, ask, t = self._quote[symbol]
            return Tick(symbol=symbol, bid=bid, ask=ask, time_ms=t)

    def positions(self) -> list[Position]:
        with self._lock:
            self._walk()
            return [p.model_copy() for p in self._positions.values()]

    def pending_orders(self) -> list[PendingOrder]:
        with self._lock:
            return [o.model_copy() for o in self._pendings.values()]

    def deals(self, from_ms: int, to_ms: int) -> list[Deal]:
        with self._lock:
            return [d.model_copy() for d in self._deals if from_ms <= d.time_ms <= to_ms]

    def send(self, order: BrokerOrder) -> OrderResult:
        with self._lock:
            t0 = int(time.time() * 1000)
            if order.symbol not in self._inst:
                return OrderResult(ok=False, retcode=RETCODE_INVALID, message="unknown symbol")
            self._walk()
            bid, ask, _ = self._quote[order.symbol]
            ticket = next(self._ids)
            if order.type is OrderType.MARKET:
                price = ask if order.side is Side.BUY else bid
                inst = self._inst[order.symbol]
                need = price * inst.contract_size * order.volume / self._leverage
                if need > self.account_info().margin_free:
                    return OrderResult(ok=False, retcode=RETCODE_NO_MONEY, message="not enough free margin")
                pos = self._open(order.symbol, order.side, order.volume, price, order.sl, order.tp, order.comment, ticket)
                self._refresh_profit()
                return OrderResult(ok=True, retcode=RETCODE_DONE, message="done", order_ticket=ticket,
                                   deal_id=self._deals[-1].deal_id, position_ticket=pos.ticket, fill_price=price,
                                   volume=order.volume, t_broker_ack_ms=int(time.time() * 1000))
            assert order.price is not None
            self._pendings[ticket] = PendingOrder(ticket=ticket, symbol=order.symbol, side=order.side, type=order.type,
                                                  volume=order.volume, price=order.price,
                                                  stop_limit_price=order.stop_limit_price, sl=order.sl, tp=order.tp,
                                                  time_ms=self._now(), comment=order.comment)
            self._process()
            return OrderResult(ok=True, retcode=RETCODE_PLACED, message="placed", order_ticket=ticket,
                               volume=order.volume, t_broker_ack_ms=int(time.time() * 1000) or t0)

    def modify_position(self, ticket: int, sl: Optional[float], tp: Optional[float]) -> OrderResult:
        with self._lock:
            p = self._positions.get(ticket)
            if p is None:
                o = self._pendings.get(ticket)
                if o is None:
                    return OrderResult(ok=False, retcode=RETCODE_INVALID, message="no such position or order")
                o.sl, o.tp = sl, tp
                return OrderResult(ok=True, retcode=RETCODE_DONE, message="order modified", order_ticket=ticket)
            p.sl, p.tp = sl, tp
            self._process()
            return OrderResult(ok=True, retcode=RETCODE_DONE, message="modified", position_ticket=ticket)

    def supports_pending_move(self) -> bool:
        return True

    def move_pending(self, ticket: int, price: float, sl: Optional[float], tp: Optional[float]) -> OrderResult:
        with self._lock:
            o = self._pendings.get(ticket)
            if o is None:
                return OrderResult(ok=False, retcode=RETCODE_INVALID, message="no such pending order")
            if o.type is OrderType.STOP_LIMIT:
                return OrderResult(ok=False, retcode=RETCODE_INVALID, message="stop-limit orders can't be moved")
            o.price, o.sl, o.tp = self._round(o.symbol, price), sl, tp
            self._process()  # like a broker: a price at the market triggers (the engine refuses that before)
            return OrderResult(ok=True, retcode=RETCODE_DONE, message="order moved", order_ticket=ticket)

    def close_position(self, ticket: int, volume: Optional[float] = None, deviation_points: int = 20,
                       idempotency_key: Optional[str] = None) -> OrderResult:  # key: no meaning in the simulator
        with self._lock:
            p = self._positions.get(ticket)
            if p is None:
                return OrderResult(ok=False, retcode=RETCODE_INVALID, message="no such position")
            vol = p.volume if volume is None else min(volume, p.volume)
            bid, ask, _ = self._quote[p.symbol]
            price = bid if p.side is Side.BUY else ask
            d = self._close(p, vol, price, "manual")
            self._refresh_profit()
            return OrderResult(ok=True, retcode=RETCODE_DONE, message="closed", deal_id=d.deal_id,
                               position_ticket=ticket, fill_price=price, volume=vol,
                               t_broker_ack_ms=int(time.time() * 1000))

    def cancel_order(self, ticket: int) -> OrderResult:
        with self._lock:
            if self._pendings.pop(ticket, None) is None:
                return OrderResult(ok=False, retcode=RETCODE_INVALID, message="no such order")
            return OrderResult(ok=True, retcode=RETCODE_DONE, message="cancelled", order_ticket=ticket)

    def ticks(self, symbol: str, from_ms: int, to_ms: int, max_count: int) -> list[tuple[int, float]]:
        """Recorded ticks, preceded by ticks synthesised from M1 history (one a second along the bar's range)."""
        with self._lock:
            self._walk()
            if symbol not in self._m1:
                raise BrokerError(f"unknown symbol {symbol}")
            live = [x for x in self._ticks.get(symbol, ()) if from_ms <= x[0] <= to_ms]
            first_live = live[0][0] if live else to_ms + 1
            synth: list[tuple[int, float]] = []
            for t, o, h, lo, c, _v in self._m1[symbol]:
                t = int(t)
                if t + 60_000 < from_ms or t >= first_live or t > to_ms:
                    continue
                path = (o, lo, h, c) if c >= o else (o, h, lo, c)
                for k in range(60):  # one tick a second along open -> extreme -> extreme -> close, with noise
                    seg, f = divmod(k * 3 / 59, 1) if k < 59 else (2, 1.0)
                    a, b = path[int(seg)], path[min(3, int(seg) + 1)]
                    tt = t + k * 1_000
                    if from_ms <= tt < first_live and tt <= to_ms:
                        wiggle = (h - lo) * 0.15 * math.sin(k * 2.399 + t / 60_000)
                        px = min(h, max(lo, a + (b - a) * f + (wiggle if 0 < k < 59 else 0)))
                        synth.append((tt, self._round(symbol, px)))
            out = synth + live
            return out[-max_count:] if max_count else out

    # the simulator's spread widens around the daily rollover and in Asia, like a real broker's
    SPREAD_BY_HOUR = {20: 1.5, 21: 3.0, 22: 2.0, 23: 1.5, 0: 1.3, 1: 1.2}

    def quote_ticks(self, symbol: str, from_ms: int, to_ms: int, max_count: int) -> list[tuple[int, float, float]]:
        """Ticks with bid and ask (the local data store learns spreads from them)."""
        base = self._spread.get(symbol, 0.0)
        out = []
        for t, bid in self.ticks(symbol, from_ms, to_ms, max_count):
            f = self.SPREAD_BY_HOUR.get((t // 3_600_000) % 24, 1.0)
            out.append((t, bid, self._round(symbol, bid + base * f)))
        return out

    def bars(self, symbol: str, timeframe: str, from_ms: Optional[int], to_ms: Optional[int], limit: int) -> list[Bar]:
        with self._lock:
            self._walk()
            if symbol not in self._m1:
                raise BrokerError(f"unknown symbol {symbol}")
            tf = normalize_timeframe(timeframe)
            minutes = TIMEFRAME_MINUTES.get(tf)
            if minutes is None:
                raise BrokerError(f"unsupported timeframe {timeframe}")
            return aggregate(self._m1[symbol], minutes, from_ms, to_ms, limit)


def bucket_start(t: int, minutes: int) -> int:
    if minutes >= 43200:  # calendar month
        import datetime as _dt
        d = _dt.datetime.fromtimestamp(t / 1000, _dt.timezone.utc)
        return int(_dt.datetime(d.year, d.month, 1, tzinfo=_dt.timezone.utc).timestamp() * 1000)
    if minutes == 10080:  # week starting Monday 00:00 UTC
        day = t // 86_400_000
        monday = day - ((day + 3) % 7)  # 1970-01-01 was a Thursday
        return monday * 86_400_000
    size = minutes * 60_000
    return t // size * size


def aggregate(m1: list[list[float]], minutes: int, from_ms: Optional[int], to_ms: Optional[int], limit: int) -> list[Bar]:
    out: list[Bar] = []
    cur: Optional[list[float]] = None
    for t, o, h, lo, c, v in m1:
        b = bucket_start(int(t), minutes)
        if cur is None or cur[0] != b:
            if cur is not None:
                out.append(Bar(time=int(cur[0]), open=cur[1], high=cur[2], low=cur[3], close=cur[4], volume=cur[5]))
            cur = [b, o, h, lo, c, v]
        else:
            cur[2], cur[3], cur[4], cur[5] = max(cur[2], h), min(cur[3], lo), c, cur[5] + v
    if cur is not None:
        out.append(Bar(time=int(cur[0]), open=cur[1], high=cur[2], low=cur[3], close=cur[4], volume=cur[5]))
    if from_ms is not None:
        out = [b for b in out if b.time >= from_ms]
    if to_ms is not None:
        out = [b for b in out if b.time <= to_ms]
    return out[-limit:] if limit else out
