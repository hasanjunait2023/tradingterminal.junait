"""MetaTrader 5 adapter (Windows only): talks to one portable MT5 terminal through the
official MetaTrader5 Python package. One adapter = one account = one terminal = one process.

Notes that only a real terminal can confirm (marked VERIFY-ON-PC in STATUS.md):
- MT5 stamps ticks, deals and bars in *server time* expressed as epoch values. We convert to
  real UTC with server_utc_offset_min (auto-detected from a fresh tick when the market is open,
  or taken from the account config). Exness servers run at UTC+0; many prop firms at UTC+2/+3.
- Filling mode is chosen from symbol_info.filling_mode and retried once on "invalid fill".
"""
from __future__ import annotations

import datetime as dt
import re
import logging
import time
from typing import Any, Optional

from ..models import (
    AccountInfo, Deal, Instrument, OrderResult, OrderType, PendingOrder, Position, Side, Tick,
    account_mode_mismatch,
)
from .base import Bar, BrokerAdapter, BrokerError, BrokerOrder, normalize_timeframe

RET_DONE = 10009
RET_PLACED = 10008
RET_DONE_PARTIAL = 10010
RET_INVALID_FILL = 10030
OK_CODES = {RET_DONE, RET_PLACED, RET_DONE_PARTIAL}
# Retcodes whose outcome cannot be proven either way (SEC-03): common error, timeout and
# no-connection may mean the request reached the trade server. The engine records these
# "unknown" and blocks the account until reconciliation; definite retcodes (requote, reject,
# invalid stops, no money...) stay plain rejections.
UNKNOWN_CODES = {10011, 10012, 10031}

log = logging.getLogger(__name__)


def _load_mt5() -> Any:
    try:
        import MetaTrader5 as mt5  # type: ignore
    except ImportError as e:  # pragma: no cover - Windows only
        raise BrokerError("MetaTrader5 package is not installed (pip install MetaTrader5, Windows only)") from e
    return mt5


def _clean_comment(s: str) -> str:
    return re.sub(r" +", " ", re.sub(r"[^A-Za-z0-9 _\-.:#]", "", s)).strip()[:31]


class MT5Broker(BrokerAdapter):
    def __init__(
        self,
        terminal_path: str,
        login: int,
        server: str,
        password: Optional[str] = None,
        server_utc_offset_min: Optional[int] = None,
        timeout_ms: int = 60_000,
        mt5_module: Any = None,
        account_kind: str = "",
    ) -> None:
        self.path = terminal_path
        self.login = login
        self.server = server
        self.account_kind = account_kind  # configured kind for the SEC-02 demo/live lock ("" = not checked)
        self._password = password
        self._offset_min = server_utc_offset_min
        self._timeout = timeout_ms
        self.mt5 = mt5_module or _load_mt5()
        self._inst_cache: dict[str, tuple[float, Instrument]] = {}
        # offset given in settings is trusted; a detected one is re-checked from live ticks
        self._offset_fixed = server_utc_offset_min is not None
        self._offset_checked_at = 0.0

    # ----- connection --------------------------------------------------------
    def connect(self) -> AccountInfo:
        kw: dict[str, Any] = {"timeout": self._timeout}
        if self.path:
            kw["path"] = self.path
            kw["portable"] = True
        if self.login:
            kw["login"] = int(self.login)
        if self.server:
            kw["server"] = self.server
        if self._password:
            kw["password"] = self._password
        if not self.mt5.initialize(**kw):
            code, msg = self.mt5.last_error()
            raise BrokerError(f"MT5 initialize failed ({code}): {msg}")
        self._password = None  # drop it from memory once the terminal has it
        info = self.account_info()
        if self.login and info.login != int(self.login):
            raise BrokerError(f"terminal is logged into {info.login}, expected {self.login}")
        # SEC-02 demo/live lock: refuse the connection itself when the terminal's real
        # trade_mode/server contradicts the configured kind (risk.check_order re-checks on
        # every preview in case the terminal is swapped later).
        if self.account_kind:
            mismatch = account_mode_mismatch(self.account_kind, info.trade_mode, self.server, info.server)
            if mismatch:
                raise BrokerError(mismatch)
        if not self._offset_fixed:
            found = self._detect_offset()
            if found is not None:
                self._offset_min, self._offset_checked_at = found, time.time()
        return info

    def shutdown(self) -> None:
        self.mt5.shutdown()

    OFFSET_RECHECK_S = 3600.0  # DST switches move prop-firm servers between UTC+2 and UTC+3

    @staticmethod
    def offset_from_tick_time(tick_time_s: float, now_s: float) -> Optional[int]:
        """Server-minus-UTC in minutes from one tick, or None when the tick is not fresh.

        A fresh tick sits within 3 minutes of a 30-minute multiple of real UTC, and server
        offsets lie within UTC-12..UTC+14. A stale weekend tick fails one of the two tests.
        """
        if not tick_time_s:
            return None
        diff_min = (tick_time_s - now_s) / 60.0
        rounded = int(round(diff_min / 30.0) * 30)
        if abs(diff_min - rounded) >= 3 or not (-12 * 60 <= rounded <= 14 * 60):
            return None
        return rounded

    def _detect_offset(self) -> Optional[int]:
        """Server time minus UTC from a fresh tick of a liquid symbol; None when the market is closed."""
        for sym in ("EURUSD", "EURUSDm", "XAUUSD", "XAUUSDm", "BTCUSD", "BTCUSDm"):
            t = self.mt5.symbol_info_tick(sym)
            if t is None:
                continue
            found = self.offset_from_tick_time(float(t.time), time.time())
            if found is not None:
                return found
        return None

    def _recheck_offset(self, tick_time_s: float) -> None:
        if self._offset_fixed:
            return
        now = time.time()
        if self._offset_min is not None and now - self._offset_checked_at < self.OFFSET_RECHECK_S:
            return
        found = self.offset_from_tick_time(tick_time_s, now)
        if found is not None:
            if self._offset_min is not None and found != self._offset_min:
                log.warning("MT5 server offset changed %s -> %s min", self._offset_min, found)
            self._offset_min, self._offset_checked_at = found, now

    @property
    def offset_known(self) -> bool:
        return self._offset_fixed or self._offset_min is not None

    @property
    def offset_ms(self) -> int:
        return int(self._offset_min or 0) * 60_000

    # ----- reads ---------------------------------------------------------------
    def account_info(self) -> AccountInfo:
        a = self.mt5.account_info()
        if a is None:
            raise BrokerError("MT5 account_info is empty (terminal disconnected?)")
        return AccountInfo(login=a.login, server=a.server, currency=a.currency, balance=a.balance, equity=a.equity,
                           margin=a.margin, margin_free=a.margin_free, leverage=a.leverage,
                           trade_mode=int(getattr(a, "trade_mode", -1)))

    def symbols(self) -> list[str]:
        return [s.name for s in (self.mt5.symbols_get() or [])]

    TICK_VALUE_TTL_S = 30.0  # tick_value moves with price on crosses and non-USD accounts

    def instrument(self, symbol: str) -> Instrument:
        hit = self._inst_cache.get(symbol)
        if hit and time.time() - hit[0] < self.TICK_VALUE_TTL_S:
            return hit[1]
        if not self.mt5.symbol_select(symbol, True):
            raise BrokerError(f"symbol {symbol} is not available on this account")
        s = self.mt5.symbol_info(symbol)
        if s is None:
            raise BrokerError(f"no symbol_info for {symbol}")
        loss_tv = getattr(s, "trade_tick_value_loss", 0) or s.trade_tick_value
        inst = Instrument(
            broker_symbol=symbol, canonical=symbol, digits=s.digits, tick_size=s.trade_tick_size,
            tick_value=max(loss_tv, s.trade_tick_value), contract_size=s.trade_contract_size,
            min_lot=s.volume_min, lot_step=s.volume_step, max_lot=s.volume_max,
            stops_level_points=int(getattr(s, "trade_stops_level", 0) or 0),
        )
        self._inst_cache[symbol] = (time.time(), inst)
        return inst

    def tick(self, symbol: str) -> Tick:
        t = self.mt5.symbol_info_tick(symbol)
        if t is None:
            self.mt5.symbol_select(symbol, True)
            t = self.mt5.symbol_info_tick(symbol)
        if t is None:
            raise BrokerError(f"no tick for {symbol}")
        self._recheck_offset(float(t.time))
        return Tick(symbol=symbol, bid=t.bid, ask=t.ask, time_ms=int(t.time_msc) - self.offset_ms)

    RES_S_OK = 1

    def _list_or_raise(self, got: Any, what: str) -> Any:
        """positions_get/orders_get answer None on a failed call (terminal busy, IPC lost) and an empty tuple when
        there is nothing. None must never read as "no positions": the copier would close every copy, the risk
        check would see no open risk and the exposure file would say all is flat. VERIFY-ON-PC."""
        if got is not None:
            return got
        try:
            code, msg = self.mt5.last_error()
        except Exception:  # noqa: BLE001
            code, msg = -1, "unknown"
        if code == self.RES_S_OK:
            return ()
        raise BrokerError(f"MT5 could not read {what}: {code} {msg}")

    def positions(self) -> list[Position]:
        out = []
        for p in self._list_or_raise(self.mt5.positions_get(), "positions"):
            out.append(Position(
                ticket=p.ticket, symbol=p.symbol, side=Side.BUY if p.type == 0 else Side.SELL, volume=p.volume,
                open_price=p.price_open, sl=p.sl or None, tp=p.tp or None, profit=p.profit + p.swap,
                open_time_ms=int(p.time_msc) - self.offset_ms, magic=p.magic, comment=p.comment,
            ))
        return out

    _PENDING_TYPES = {
        2: (Side.BUY, OrderType.LIMIT), 3: (Side.SELL, OrderType.LIMIT),
        4: (Side.BUY, OrderType.STOP), 5: (Side.SELL, OrderType.STOP),
        6: (Side.BUY, OrderType.STOP_LIMIT), 7: (Side.SELL, OrderType.STOP_LIMIT),
    }

    def pending_orders(self) -> list[PendingOrder]:
        out = []
        for o in self._list_or_raise(self.mt5.orders_get(), "pending orders"):
            if o.type not in self._PENDING_TYPES:
                continue
            side, typ = self._PENDING_TYPES[o.type]
            out.append(PendingOrder(
                ticket=o.ticket, symbol=o.symbol, side=side, type=typ, volume=o.volume_current,
                price=o.price_open, stop_limit_price=o.price_stoplimit or None, sl=o.sl or None, tp=o.tp or None,
                expiry="day" if getattr(o, "type_time", 0) == getattr(self.mt5, "ORDER_TIME_DAY", 1) else "gtc",
                time_ms=int(o.time_setup_msc) - self.offset_ms, comment=o.comment,
            ))
        return out

    def deals(self, from_ms: int, to_ms: int) -> list[Deal]:
        f = dt.datetime.fromtimestamp((from_ms + self.offset_ms) / 1000, dt.timezone.utc)
        t = dt.datetime.fromtimestamp((to_ms + self.offset_ms) / 1000, dt.timezone.utc)
        out = []
        entry_map = {0: "in", 1: "out", 2: "inout", 3: "out"}
        for d in self.mt5.history_deals_get(f, t) or []:
            if d.type not in (0, 1):  # skip balance, credit, commission rows
                continue
            out.append(Deal(
                deal_id=d.ticket, position_id=d.position_id, order_ticket=d.order, symbol=d.symbol,
                side=Side.BUY if d.type == 0 else Side.SELL, entry=entry_map.get(d.entry, "in"), volume=d.volume,
                price=d.price, time_ms=int(d.time_msc) - self.offset_ms, commission=d.commission, swap=d.swap,
                profit=d.profit, comment=d.comment,
            ))
        return out

    # ----- writes ------------------------------------------------------------------
    def _filling(self, symbol: str) -> list[int]:
        m = self.mt5
        s = m.symbol_info(symbol)
        mode = getattr(s, "filling_mode", 0) if s else 0
        order = []
        if mode & 1:
            order.append(m.ORDER_FILLING_FOK)
        if mode & 2:
            order.append(m.ORDER_FILLING_IOC)
        order.append(m.ORDER_FILLING_RETURN)
        return order

    def _send(self, req: dict[str, Any], try_fills: Optional[list[int]] = None) -> OrderResult:
        m = self.mt5
        # Pre-send AlgoTrading check (Boss 2026-12-24 "AutoTrading disabled by
        # client" obstructed execution): detect before sending, plain status,
        # Boss clicks Algo Trading in MT5 (agents never click MT5), then retry.
        try:
            ti = m.terminal_info()
            if ti is not None and not getattr(ti, "trade_allowed", True):
                return OrderResult(ok=False, retcode=10027,
                    message="AlgoTrading is OFF in MT5 — click the Algo Trading button in the MT5 toolbar to turn it ON, then press Confirm again. Nothing was sent.",
                    t_engine_ms=int(time.time() * 1000))
        except Exception:
            pass  # detection only; order_send result remains authority
        fills = try_fills or [req.get("type_filling", m.ORDER_FILLING_RETURN)]
        t0 = int(time.time() * 1000)
        res = None
        for f in fills:
            req["type_filling"] = f
            res = m.order_send(req)
            if res is None:
                # SEC-03: the call itself failed; we cannot prove the request never reached the
                # trade server, so this is UNKNOWN, not a definite rejection.
                code, msg = m.last_error()
                return OrderResult(ok=False, unknown=True, retcode=code,
                                   message=f"order_send returned nothing (outcome unknown): {msg}", t_engine_ms=t0)
            if res.retcode != RET_INVALID_FILL:
                break
        assert res is not None
        t1 = int(time.time() * 1000)
        ok = res.retcode in OK_CODES
        if res.retcode in (10026, 10027):  # autotrading disabled server/client
            return OrderResult(ok=False, retcode=res.retcode,
                message="AlgoTrading is OFF in MT5 — click the Algo Trading button in the MT5 toolbar to turn it ON, then press Confirm again. Nothing was sent.",
                t_engine_ms=t0)
        filled: Optional[float] = None
        partial = False
        if ok and req.get("action") == m.TRADE_ACTION_DEAL:
            # res.volume is what actually filled; less than requested (retcode 10010) is a partial
            # fill, never a full one (SEC-04)
            filled = float(res.volume) if res.volume else None
            requested = float(req.get("volume") or 0.0)
            partial = res.retcode == RET_DONE_PARTIAL or (
                filled is not None and requested > 0 and filled < requested - 1e-9)
        elif ok and req.get("action") == m.TRADE_ACTION_PENDING:
            filled = 0.0  # placed, nothing filled yet
        return OrderResult(
            ok=ok, unknown=res.retcode in UNKNOWN_CODES,
            retcode=res.retcode, message=res.comment, order_ticket=res.order or None,
            deal_id=res.deal or None, fill_price=res.price or None, volume=res.volume or None,
            filled_volume=filled, partial=partial,
            t_engine_ms=t0, t_broker_ack_ms=t1,
        )

    def send(self, order: BrokerOrder) -> OrderResult:
        m = self.mt5
        tick = m.symbol_info_tick(order.symbol)
        if tick is None:
            raise BrokerError(f"no tick for {order.symbol}")
        req: dict[str, Any] = {
            "symbol": order.symbol, "volume": float(order.volume), "sl": float(order.sl or 0.0),
            "tp": float(order.tp or 0.0), "deviation": int(order.deviation_points), "magic": int(order.magic),
            "comment": _clean_comment(order.comment or order.client_order_id), "type_time": m.ORDER_TIME_GTC,
        }
        if order.type is OrderType.MARKET:
            req.update(action=m.TRADE_ACTION_DEAL,
                       type=m.ORDER_TYPE_BUY if order.side is Side.BUY else m.ORDER_TYPE_SELL,
                       price=tick.ask if order.side is Side.BUY else tick.bid)
            res = self._send(req, self._filling(order.symbol))
        else:
            types = {
                (Side.BUY, OrderType.LIMIT): m.ORDER_TYPE_BUY_LIMIT, (Side.SELL, OrderType.LIMIT): m.ORDER_TYPE_SELL_LIMIT,
                (Side.BUY, OrderType.STOP): m.ORDER_TYPE_BUY_STOP, (Side.SELL, OrderType.STOP): m.ORDER_TYPE_SELL_STOP,
                (Side.BUY, OrderType.STOP_LIMIT): m.ORDER_TYPE_BUY_STOP_LIMIT,
                (Side.SELL, OrderType.STOP_LIMIT): m.ORDER_TYPE_SELL_STOP_LIMIT,
            }
            req.update(action=m.TRADE_ACTION_PENDING, type=types[(order.side, order.type)], price=float(order.price or 0),
                       type_time=m.ORDER_TIME_DAY if order.expiry == "day" else m.ORDER_TIME_GTC)
            if order.type is OrderType.STOP_LIMIT:
                req["stoplimit"] = float(order.stop_limit_price or 0)
            fills = [m.ORDER_FILLING_RETURN] + [f for f in self._filling(order.symbol) if f != m.ORDER_FILLING_RETURN]
            res = self._send(req, fills)
        if res.ok and order.type is OrderType.MARKET and res.deal_id:
            res.position_ticket = self._position_of_deal(res.deal_id) or res.order_ticket
        return res

    def _position_of_deal(self, deal_id: int) -> Optional[int]:
        deals = self.mt5.history_deals_get(ticket=deal_id)
        return deals[0].position_id if deals else None

    def modify_position(self, ticket: int, sl: Optional[float], tp: Optional[float]) -> OrderResult:
        m = self.mt5
        pos = m.positions_get(ticket=ticket)
        if pos:
            req = {"action": m.TRADE_ACTION_SLTP, "position": ticket, "symbol": pos[0].symbol,
                   "sl": float(sl or 0.0), "tp": float(tp or 0.0)}
            return self._send(req)
        orders = m.orders_get(ticket=ticket)
        if orders:
            o = orders[0]
            req = {"action": m.TRADE_ACTION_MODIFY, "order": ticket, "symbol": o.symbol, "price": o.price_open,
                   "sl": float(sl or 0.0), "tp": float(tp or 0.0), "type_time": m.ORDER_TIME_GTC}
            if getattr(o, "price_stoplimit", 0):
                req["stoplimit"] = o.price_stoplimit
            return self._send(req)
        return OrderResult(ok=False, message="no such position or order")

    def close_position(self, ticket: int, volume: Optional[float] = None, deviation_points: int = 20,
                       idempotency_key: Optional[str] = None) -> OrderResult:  # MT5 has no idempotency keys
        m = self.mt5
        pos = m.positions_get(ticket=ticket)
        if not pos:
            return OrderResult(ok=False, message="no such position")
        p = pos[0]
        tick = m.symbol_info_tick(p.symbol)
        is_buy = p.type == 0
        req = {
            "action": m.TRADE_ACTION_DEAL, "symbol": p.symbol, "position": ticket,
            "volume": float(volume or p.volume), "type": m.ORDER_TYPE_SELL if is_buy else m.ORDER_TYPE_BUY,
            "price": tick.bid if is_buy else tick.ask, "deviation": deviation_points, "magic": p.magic,
            "comment": "close", "type_time": m.ORDER_TIME_GTC,
        }
        res = self._send(req, self._filling(p.symbol))
        res.position_ticket = ticket
        return res

    def cancel_order(self, ticket: int) -> OrderResult:
        m = self.mt5
        return self._send({"action": m.TRADE_ACTION_REMOVE, "order": ticket})

    _TF = {
        "1": "TIMEFRAME_M1", "2": "TIMEFRAME_M2", "3": "TIMEFRAME_M3", "4": "TIMEFRAME_M4", "5": "TIMEFRAME_M5",
        "6": "TIMEFRAME_M6", "10": "TIMEFRAME_M10", "12": "TIMEFRAME_M12", "15": "TIMEFRAME_M15",
        "20": "TIMEFRAME_M20", "30": "TIMEFRAME_M30", "60": "TIMEFRAME_H1", "120": "TIMEFRAME_H2",
        "180": "TIMEFRAME_H3", "240": "TIMEFRAME_H4", "360": "TIMEFRAME_H6", "480": "TIMEFRAME_H8",
        "720": "TIMEFRAME_H12", "D": "TIMEFRAME_D1", "W": "TIMEFRAME_W1", "M": "TIMEFRAME_MN1",
    }

    def ticks(self, symbol: str, from_ms: int, to_ms: int, max_count: int) -> list[tuple[int, float]]:
        m = self.mt5
        m.symbol_select(symbol, True)
        start = dt.datetime.fromtimestamp((from_ms + self.offset_ms) / 1000, dt.timezone.utc)
        end = dt.datetime.fromtimestamp((to_ms + self.offset_ms) / 1000, dt.timezone.utc)
        rows = m.copy_ticks_range(symbol, start, end, getattr(m, "COPY_TICKS_INFO", 1))
        if rows is None:
            return []
        out = [(int(r["time_msc"]) - self.offset_ms, float(r["bid"])) for r in rows if float(r["bid"]) > 0]
        return out[-max_count:] if max_count else out

    def quote_ticks(self, symbol: str, from_ms: int, to_ms: int, max_count: int) -> list[tuple[int, float, float]]:
        """Ticks with bid and ask (copy_ticks_range ALL), for the local data store's spread history."""
        m = self.mt5
        m.symbol_select(symbol, True)
        start = dt.datetime.fromtimestamp((from_ms + self.offset_ms) / 1000, dt.timezone.utc)
        end = dt.datetime.fromtimestamp((to_ms + self.offset_ms) / 1000, dt.timezone.utc)
        rows = m.copy_ticks_range(symbol, start, end, getattr(m, "COPY_TICKS_ALL", -1))
        if rows is None:
            return []
        out = [(int(r["time_msc"]) - self.offset_ms, float(r["bid"]), float(r["ask"])) for r in rows
               if float(r["bid"]) > 0 and float(r["ask"]) >= float(r["bid"])]
        return out[-max_count:] if max_count else out

    def bars(self, symbol: str, timeframe: str, from_ms: Optional[int], to_ms: Optional[int], limit: int) -> list[Bar]:
        m = self.mt5
        name = self._TF.get(normalize_timeframe(timeframe))
        if name is None:
            raise BrokerError(f"MT5 has no timeframe {timeframe}")
        tf = getattr(m, name)
        m.symbol_select(symbol, True)
        end = to_ms if to_ms is not None else int(time.time() * 1000)
        end_dt = dt.datetime.fromtimestamp((end + self.offset_ms) / 1000, dt.timezone.utc)
        if from_ms is not None:
            start_dt = dt.datetime.fromtimestamp((from_ms + self.offset_ms) / 1000, dt.timezone.utc)
            rates = m.copy_rates_range(symbol, tf, start_dt, end_dt)
        else:
            rates = m.copy_rates_from(symbol, tf, end_dt, int(limit or 1000))
        if rates is None:
            return []
        out = [Bar(time=int(r["time"]) * 1000 - self.offset_ms, open=float(r["open"]), high=float(r["high"]),
                   low=float(r["low"]), close=float(r["close"]), volume=float(r["tick_volume"])) for r in rates]
        out.sort(key=lambda b: b.time)
        return out[-limit:] if limit else out
