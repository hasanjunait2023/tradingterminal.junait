"""The broker port. Every platform (MT5, the simulator, later cTrader/Rithmic) implements it.

Adapters are synchronous and single-account: each runs inside its own worker process
(see worker.py), because the MetaTrader5 package can only talk to one terminal per process.
"""
from __future__ import annotations

import re

from abc import ABC, abstractmethod
from typing import Optional

from pydantic import BaseModel, ConfigDict, Field

from ..models import AccountInfo, Deal, Instrument, OrderResult, OrderType, PendingOrder, Position, Side, Tick


class BrokerOrder(BaseModel):
    """An order already checked by the risk engine, in the broker's own symbol."""

    model_config = ConfigDict(allow_inf_nan=False)

    client_order_id: str
    symbol: str
    side: Side
    type: OrderType
    volume: float = Field(gt=0)
    price: Optional[float] = None
    stop_limit_price: Optional[float] = None
    sl: Optional[float] = None
    tp: Optional[float] = None
    deviation_points: int = 20
    comment: str = ""
    magic: int = 0


class Bar(BaseModel):
    time: int  # open time, epoch ms UTC
    open: float
    high: float
    low: float
    close: float
    volume: float = 0.0


# Vela timeframe strings -> minutes (D/W/M handled separately)
TIMEFRAME_MINUTES = {
    "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "10": 10, "12": 12, "15": 15, "20": 20, "30": 30,
    "60": 60, "120": 120, "180": 180, "240": 240, "360": 360, "480": 480, "720": 720,
    "D": 1440, "1D": 1440, "W": 10080, "1W": 10080, "M": 43200, "1M": 43200,
}


def normalize_timeframe(tf: str) -> str:
    t = tf.strip()
    low = t.lower()
    if low.endswith("m") and low[:-1].isdigit():
        return str(int(low[:-1]))
    if low.endswith("h") and low[:-1].isdigit():
        return str(int(low[:-1]) * 60)
    if low in ("d", "1d"):
        return "D"
    if low in ("w", "1w"):
        return "W"
    if t in ("M", "1M"):
        return "M"
    return t


def sub_minute(tf: str) -> Optional[tuple[str, int]]:
    """'5S' -> ('S', 5) seconds bars, '100T' -> ('T', 100) tick bars, anything else -> None."""
    m = re.fullmatch(r"(\d+)([STst])", tf.strip())
    if not m or int(m.group(1)) < 1:
        return None
    return m.group(2).upper(), int(m.group(1))


def bars_from_ticks(ticks: list[tuple[int, float]], kind: str, n: int) -> list["Bar"]:
    """Seconds bars ('S', n) or tick bars ('T', n) from (time_ms, bid) ticks in time order.
    Volume is the tick count, like MT5's tick volume. Tick bars get strictly increasing times."""
    out: list[Bar] = []
    cur: Optional[list[float]] = None  # [t, o, h, l, c, count]
    size = n * 1000
    for t, p in ticks:
        if kind == "S":
            b = t - t % size
            if cur is None or b != cur[0]:
                if cur is not None:
                    out.append(Bar(time=int(cur[0]), open=cur[1], high=cur[2], low=cur[3], close=cur[4], volume=cur[5]))
                cur = [b, p, p, p, p, 0]
        elif cur is None or cur[5] >= n:
            if cur is not None:
                out.append(Bar(time=int(cur[0]), open=cur[1], high=cur[2], low=cur[3], close=cur[4], volume=cur[5]))
            b = t if not out or t > out[-1].time else out[-1].time + 1
            cur = [b, p, p, p, p, 0]
        cur[2], cur[3], cur[4] = max(cur[2], p), min(cur[3], p), p
        cur[5] += 1
    if cur is not None:
        out.append(Bar(time=int(cur[0]), open=cur[1], high=cur[2], low=cur[3], close=cur[4], volume=cur[5]))
    return out


class BrokerError(RuntimeError):
    pass


class BrokerAdapter(ABC):
    @abstractmethod
    def connect(self) -> AccountInfo: ...

    def shutdown(self) -> None:  # pragma: no cover - optional
        pass

    @abstractmethod
    def account_info(self) -> AccountInfo: ...

    @abstractmethod
    def symbols(self) -> list[str]: ...

    @abstractmethod
    def instrument(self, symbol: str) -> Instrument: ...

    @abstractmethod
    def tick(self, symbol: str) -> Tick: ...

    @abstractmethod
    def positions(self) -> list[Position]: ...

    @abstractmethod
    def pending_orders(self) -> list[PendingOrder]: ...

    @abstractmethod
    def deals(self, from_ms: int, to_ms: int) -> list[Deal]: ...

    @abstractmethod
    def send(self, order: BrokerOrder) -> OrderResult: ...

    @abstractmethod
    def modify_position(self, ticket: int, sl: Optional[float], tp: Optional[float]) -> OrderResult: ...

    @abstractmethod
    def close_position(self, ticket: int, volume: Optional[float] = None, deviation_points: int = 20,
                       idempotency_key: Optional[str] = None) -> OrderResult:
        """idempotency_key: the same key for a re-send of the same close (an unknown outcome); a broker
        that honours keys executes it at most once. Adapters without keys ignore it."""

    @abstractmethod
    def cancel_order(self, ticket: int) -> OrderResult: ...

    def supports_pending_move(self) -> bool:
        """True when move_pending can change a pending order's entry (activation) price in place."""
        return False

    def move_pending(self, ticket: int, price: float, sl: Optional[float], tp: Optional[float]) -> OrderResult:
        """Change a pending order's entry price, and set its SL / TP to the given values (pass the current ones to
        keep them). The order keeps its ticket. Only called after the engine re-ran the full risk check."""
        raise BrokerError("this broker can't change a pending order's price")

    @abstractmethod
    def bars(self, symbol: str, timeframe: str, from_ms: Optional[int], to_ms: Optional[int], limit: int) -> list[Bar]: ...

    def ticks(self, symbol: str, from_ms: int, to_ms: int, max_count: int) -> list[tuple[int, float]]:
        """(time_ms UTC, bid) ticks in time order, for seconds and tick charts."""
        raise BrokerError("this broker has no tick history")

    def ping(self) -> str:
        return "pong"
