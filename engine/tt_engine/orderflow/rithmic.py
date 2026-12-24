"""Rithmic (CME futures) market data for order flow, through the open-source async_rithmic library (MIT).

Read-only: this source subscribes to trades and the order book and never sends orders.
async_rithmic is optional; install it with `pip install async_rithmic` (docs/RITHMIC.md).

Message parsing is kept in small pure functions so it is unit-tested without a Rithmic login.
Field names follow Rithmic's R|Protocol (last_trade.proto, order_book.proto). Both proto field names
and camelCase JSON names are accepted, and enums as numbers or names, because the dict shape depends
on how the library converts messages. Check on the PC: docs/RITHMIC.md, "First run".
"""
from __future__ import annotations

import asyncio
import logging
import re
import time
from typing import Any, Callable, Optional

from .core import Trade

log = logging.getLogger(__name__)

# R|Protocol enums
AGGRESSOR_BUY, AGGRESSOR_SELL = 1, 2
UPDATE_CLEAR, UPDATE_NO_BOOK = 1, 2
_UPDATE_NAMES = {"CLEAR_ORDER_BOOK": 1, "NO_BOOK": 2, "SNAPSHOT_IMAGE": 3, "BEGIN": 4, "MIDDLE": 5, "END": 6, "SOLO": 7}

DEFAULT_EXCHANGE = {
    "GC": "COMEX", "MGC": "COMEX", "SI": "COMEX", "SIL": "COMEX", "HG": "COMEX",
    "CL": "NYMEX", "MCL": "NYMEX", "NG": "NYMEX", "QM": "NYMEX",
    "ES": "CME", "MES": "CME", "NQ": "CME", "MNQ": "CME", "RTY": "CME", "M2K": "CME",
    "6E": "CME", "6B": "CME", "6J": "CME", "6A": "CME", "6C": "CME", "6S": "CME", "M6E": "CME",
    "YM": "CBOT", "MYM": "CBOT", "ZB": "CBOT", "ZN": "CBOT", "ZF": "CBOT", "ZC": "CBOT", "ZS": "CBOT", "ZW": "CBOT",
}
_MONTH = re.compile(r"^([A-Z0-9]{1,4}?)([FGHJKMNQUVXZ]\d{1,2})$")

# Exchange minimum price increment per root. The footprint/DOM/heatmap row step defaults to
# this (ATAS-style one row per tick) instead of the generic price/1000 auto step, so a Rithmic
# GC stream rows at 0.10 exactly like the same feed in ATAS. Boss can still override the row
# size in the Order flow panel; the calculation path is identical either way.
TICK_SIZE = {
    "GC": 0.1, "MGC": 0.1, "SI": 0.005, "SIL": 0.005, "HG": 0.0005,
    "CL": 0.01, "MCL": 0.01, "NG": 0.001, "QM": 0.01,
    "ES": 0.25, "MES": 0.25, "NQ": 0.25, "MNQ": 0.25, "RTY": 0.1, "M2K": 0.1,
    "YM": 1.0, "MYM": 1.0, "ZB": 0.03125, "ZN": 0.015625, "ZF": 0.0078125,
    "ZC": 0.25, "ZS": 0.25, "ZW": 0.25,
    "6E": 0.00005, "M6E": 0.0001, "6B": 0.0001, "6J": 0.0000005,
    "6A": 0.0001, "6C": 0.0001, "6S": 0.0001,
}


def parse_symbol(text: str) -> tuple[str, str, bool]:
    """'GC' -> ('GC','COMEX',front=True); 'GCG7.COMEX' -> ('GCG7','COMEX',False); 'ES' -> ('ES','CME',True)."""
    t = text.strip().upper()
    code, _, exch = t.partition(".")
    m = _MONTH.match(code)
    root = m.group(1) if m else code
    exch = exch or DEFAULT_EXCHANGE.get(root, "CME")
    return code, exch, m is None


def _g(d: dict, *names: str) -> Any:
    for n in names:
        if n in d and d[n] is not None:
            return d[n]
    return None


def _num(x: Any) -> Optional[float]:
    if isinstance(x, (list, tuple)):
        x = x[0] if x else None
    try:
        return float(x) if x is not None else None
    except (TypeError, ValueError):
        return None


def _time_ms(d: dict) -> int:
    ss = _g(d, "ssboe", "source_ssboe", "sourceSsboe")
    us = _g(d, "usecs", "source_usecs", "sourceUsecs") or 0
    if ss is None:
        return int(time.time() * 1000)
    return int(float(ss) * 1000 + float(us) / 1000)


def parse_trade(d: dict, last_price: Optional[float] = None) -> Optional[Trade]:
    """A Rithmic LastTrade dict -> Trade, or None if it carries no trade."""
    price = _num(_g(d, "trade_price", "tradePrice"))
    size = _num(_g(d, "trade_size", "tradeSize"))
    if price is None or not size or size <= 0:
        return None
    ag = _g(d, "aggressor")
    if isinstance(ag, str):
        ag = AGGRESSOR_BUY if ag.upper().startswith("B") else AGGRESSOR_SELL if ag.upper().startswith("S") else None
    if ag in (AGGRESSOR_BUY, AGGRESSOR_SELL):
        buy = ag == AGGRESSOR_BUY
    else:  # no aggressor flag: tick rule against the previous trade
        buy = last_price is None or price >= last_price
    return Trade(_time_ms(d), price, size, buy)


def _levels(prices: Any, sizes: Any) -> list[tuple[float, float]]:
    if prices is None:
        return []
    if not isinstance(prices, (list, tuple)):
        prices, sizes = [prices], [sizes]
    sizes = list(sizes or [])
    out = []
    for i, p in enumerate(prices):
        q = float(sizes[i]) if i < len(sizes) and sizes[i] is not None else 0.0
        out.append((float(p), q))
    return out


def parse_book(d: dict) -> tuple[list[tuple[float, float]], list[tuple[float, float]], bool]:
    """A Rithmic OrderBook dict -> (bids, asks, clear_first). Size 0 removes a level."""
    ut = _g(d, "update_type", "updateType")
    if isinstance(ut, str):
        ut = _UPDATE_NAMES.get(ut.upper())
    clear = ut in (UPDATE_CLEAR, UPDATE_NO_BOOK)
    bids = _levels(_g(d, "bid_price", "bidPrice"), _g(d, "bid_size", "bidSize"))
    asks = _levels(_g(d, "ask_price", "askPrice"), _g(d, "ask_size", "askSize"))
    return bids, asks, clear


class RithmicSource:
    def __init__(self, symbol: str, cfg: Any, get_secret: Callable[[str], Optional[str]]) -> None:
        self.symbol, self.exchange, self.front = parse_symbol(symbol)
        m = _MONTH.match(self.symbol)
        self.tick_size: Optional[float] = TICK_SIZE.get(m.group(1) if m else self.symbol)
        self.name = "rithmic"
        self.cfg = cfg
        self.get_secret = get_secret

    async def backfill(self, minutes: int) -> list[Trade]:
        return []  # live only for now; history needs Rithmic's history plant (docs/RITHMIC.md)

    async def run(self, on_trades, on_book, on_status, on_liq=None) -> None:
        cfg = self.cfg
        problem = None
        try:
            from async_rithmic import DataType, RithmicClient  # type: ignore
        except ImportError:
            problem = "async_rithmic is not installed (pip install async_rithmic), see docs/RITHMIC.md"
        if problem is None and not (cfg and cfg.enabled and cfg.user and cfg.app_name):
            problem = "Rithmic is not set up: Settings > Rithmic (user, system, app name)"
        password = self.get_secret(cfg.password_ref) if problem is None else None
        if problem is None and not password:
            problem = "Rithmic password is not saved: Settings > Rithmic"
        if problem:
            on_status("error", problem)
            await asyncio.Event().wait()  # stay idle until the stream is closed
        backoff = 2.0
        while True:
            client = RithmicClient(user=cfg.user, password=password, system_name=cfg.system_name,
                                   app_name=cfg.app_name, app_version=cfg.app_version, url=cfg.url)
            last: list[Optional[float]] = [None]
            logged = [False]

            async def on_tick(data: dict) -> None:
                if not logged[0]:
                    log.info("rithmic first tick fields: %s", sorted(data.keys()))
                    logged[0] = True
                tr = parse_trade(data, last[0])
                if tr is not None:
                    last[0] = tr.price
                    on_trades([tr])

            async def on_order_book(data: dict) -> None:
                bids, asks, clear = parse_book(data)
                if clear:
                    on_book([], [], True)
                if bids or asks:
                    on_book(bids, asks, False)

            try:
                on_status("connecting", f"{cfg.system_name} {cfg.url}")
                await client.connect()
                code = self.symbol
                if self.front and hasattr(client, "get_front_month_contract"):
                    code = await client.get_front_month_contract(self.symbol, self.exchange) or self.symbol
                client.on_tick += on_tick
                client.on_order_book += on_order_book
                await client.subscribe_to_market_data(code, self.exchange, DataType.LAST_TRADE | DataType.ORDER_BOOK)
                on_status("live", f"{code}.{self.exchange}")
                backoff = 2.0
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                msg = str(e)
                if password:
                    msg = msg.replace(password, "***")
                log.warning("rithmic stream error: %s", msg)
                on_status("reconnecting", msg[:200])
            finally:
                try:
                    await asyncio.wait_for(client.disconnect(), timeout=5)
                except Exception:  # noqa: BLE001
                    pass
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 60)
