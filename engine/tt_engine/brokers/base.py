"""The broker port. Every platform (MT5, the simulator, later cTrader/Rithmic) implements it.

Adapters are synchronous and single-account: each runs inside its own worker process
(see worker.py), because the MetaTrader5 package can only talk to one terminal per process.
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from typing import Optional

from pydantic import BaseModel

from ..models import AccountInfo, Deal, Instrument, OrderResult, OrderType, PendingOrder, Position, Side, Tick


class BrokerOrder(BaseModel):
    """An order already checked by the risk engine, in the broker's own symbol."""

    client_order_id: str
    symbol: str
    side: Side
    type: OrderType
    volume: float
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
    def close_position(self, ticket: int, volume: Optional[float] = None, deviation_points: int = 20) -> OrderResult: ...

    @abstractmethod
    def cancel_order(self, ticket: int) -> OrderResult: ...

    @abstractmethod
    def bars(self, symbol: str, timeframe: str, from_ms: Optional[int], to_ms: Optional[int], limit: int) -> list[Bar]: ...

    def ping(self) -> str:
        return "pong"
