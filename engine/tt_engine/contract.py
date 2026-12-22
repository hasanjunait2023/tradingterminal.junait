"""Typed engine<->desktop contract for the core trading surface (audit A-2).

These response models are the single source of truth for the order/risk/account
routes. `scripts/gen_contract_types.py` turns them (plus the request models in
models.py and the request bodies in server.py) into
`desktop/src/lib/contract.generated.ts`, so renaming a field here and
regenerating breaks the desktop typecheck instead of failing at runtime in
market hours. Bump CONTRACT_VERSION when a core shape changes incompatibly;
the desktop checks it against /health at connect.
"""
from __future__ import annotations

from typing import Any, Optional

from pydantic import BaseModel, Field

from .models import (AccountInfo, AccountKind, Instrument, OrderResult, PendingOrder,
                     Platform, Position, PropRules, RiskDecision, RiskProfile)

CONTRACT_VERSION = 1


class HealthResponse(BaseModel):
    ok: bool
    time_ms: int
    contract_version: int = CONTRACT_VERSION
    build: dict[str, Any] = Field(default_factory=dict)  # packaging build stamp (F5/A-5)


class AccountView(BaseModel):
    """One account as the top bar / positions header sees it (Engine.account_view).
    Money fields are absent until the account has connected once."""

    id: str
    name: str
    color: str
    kind: AccountKind
    platform: Platform
    broker: str = ""
    status: str
    error: str = ""
    locked: bool = False
    lock_reason: str = ""
    kill_switch: bool = False
    loss_streak: int = 0
    paused_until_ms: int = 0
    cooldowns: dict[str, int] = Field(default_factory=dict)
    risk: RiskProfile
    prop: Optional[PropRules] = None
    latency_ms_p50: Optional[float] = None
    latency_ms_p95: Optional[float] = None
    latency_ms_p99: Optional[float] = None
    latency: dict[str, Any] = Field(default_factory=dict)  # click-to-ack summary (latency.py)
    click_to_ack_ms_p50: Optional[float] = None
    click_to_ack_ms_p95: Optional[float] = None
    click_to_ack_ms_p99: Optional[float] = None
    guard: list[dict[str, Any]] = Field(default_factory=list)  # live equity guard levels (engine-built)
    news_lock: dict[str, Any] = Field(default_factory=dict)  # news_lock.status()
    clock_ok: Optional[bool] = None
    day_start_provisional: bool = False
    managed: int = 0
    currency: Optional[str] = None
    balance: Optional[float] = None
    equity: Optional[float] = None
    margin: Optional[float] = None
    leverage: Optional[int] = None
    margin_level: Optional[float] = None
    margin_free: Optional[float] = None
    pnl_today: Optional[float] = None
    daily_loss_used_pct: Optional[float] = None
    daily_loss_limit_pct: Optional[float] = None
    drawdown_pct: Optional[float] = None
    max_dd_pct: Optional[float] = None
    positions: Optional[int] = None
    pendings: Optional[int] = None


class PositionsResponse(BaseModel):
    positions: list[Position]
    pendings: list[PendingOrder]


class PlaceOrderResponse(BaseModel):
    """POST /orders: exactly one of the shapes Engine.place returns.
    duplicate: the client_order_id was already used, `order` is the stored row.
    ok=False + decision: blocked by risk. status=unknown: broker outcome unknown,
    never resend. Otherwise ok/status/result/decision describe the send."""

    ok: Optional[bool] = None
    duplicate: Optional[bool] = None
    status: Optional[str] = None
    message: Optional[str] = None
    decision: Optional[RiskDecision] = None
    result: Optional[OrderResult] = None
    order: Optional[dict[str, Any]] = None
    partial: Optional[bool] = None  # SEC-04 partial fill
    filled_volume: Optional[float] = None
    requested_volume: Optional[float] = None
    latency: Optional[dict[str, Any]] = None  # click-to-ack stamps (latency.py)


class GroupOrderResult(PlaceOrderResponse):
    account_id: str
    message: Optional[str] = None


class KillResponse(BaseModel):
    ok: bool
    kill_switch: bool
    results: list[dict[str, Any]] = Field(default_factory=list)
    remaining: list[int] = Field(default_factory=list)
    message: Optional[str] = None


class InstrumentInfoResponse(BaseModel):
    instrument: Instrument
    point: float
    pip_size: float
    bid: float
    ask: float
    time_ms: int
    balance: Optional[float] = None
    equity: Optional[float] = None
    leverage: Optional[int] = None
    currency: str = "USD"


class LevelPriceResponse(BaseModel):
    price: float


class OkResponse(BaseModel):
    ok: bool


# Re-exported so the generator (and readers) find the whole core surface in one place.
__all__ = [
    "CONTRACT_VERSION", "HealthResponse", "AccountView", "PositionsResponse",
    "PlaceOrderResponse", "GroupOrderResult", "KillResponse",
    "InstrumentInfoResponse", "LevelPriceResponse", "OkResponse",
    "AccountInfo", "Instrument", "OrderResult", "PendingOrder", "Position",
    "PropRules", "RiskDecision", "RiskProfile",
]
