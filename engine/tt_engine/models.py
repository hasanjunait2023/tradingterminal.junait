"""Core data types shared by the engine, brokers, risk engine and API."""
from __future__ import annotations

from enum import Enum
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# Requests from outside (API, UI, AI) must never carry NaN or infinity: every comparison with NaN is
# False, so a NaN stop or price would slip past every 'block if too big' risk check.
FINITE = ConfigDict(allow_inf_nan=False)


class Side(str, Enum):
    BUY = "buy"
    SELL = "sell"

    @property
    def sign(self) -> int:
        return 1 if self is Side.BUY else -1


class OrderType(str, Enum):
    MARKET = "market"
    LIMIT = "limit"
    STOP = "stop"
    STOP_LIMIT = "stop_limit"


class OrderSource(str, Enum):
    MANUAL = "manual"
    AI_PROPOSAL = "ai_proposal"
    ALGO = "algo"


AccountKind = Literal["live", "demo", "prop"]
# Pending-order lifetime: good-till-cancelled, or expires at the end of the (broker/sim) day.
OrderExpiry = Literal["gtc", "day"]
Platform = Literal["mt5", "sim", "rithmic", "ctrader", "exness_api"]


class Instrument(BaseModel):
    """Contract facts needed to size and price an order (MT5 symbol_info equivalents)."""

    broker_symbol: str
    canonical: str
    digits: int = 5
    tick_size: float = Field(gt=0)
    tick_value: float = Field(gt=0, description="P/L in account currency per 1 tick per 1 lot (loss side)")
    contract_size: float = 1.0
    min_lot: float = 0.01
    lot_step: float = 0.01
    max_lot: float = 100.0
    stops_level_points: int = 0  # minimum SL/TP distance in points (MT5 trade_stops_level)

    @property
    def point(self) -> float:
        return 10 ** (-self.digits)


class Tick(BaseModel):
    symbol: str
    bid: float
    ask: float
    time_ms: int

    @property
    def spread(self) -> float:
        return self.ask - self.bid


class Position(BaseModel):
    ticket: int
    symbol: str
    side: Side
    volume: float
    open_price: float
    sl: Optional[float] = None
    tp: Optional[float] = None
    profit: float = 0.0  # floating P/L in account currency incl. swap
    open_time_ms: int = 0
    magic: int = 0
    comment: str = ""


class PendingOrder(BaseModel):
    ticket: int
    symbol: str
    side: Side
    type: OrderType
    volume: float
    price: float
    stop_limit_price: Optional[float] = None
    sl: Optional[float] = None
    tp: Optional[float] = None
    expiry: OrderExpiry = "gtc"
    time_ms: int = 0
    comment: str = ""


class Deal(BaseModel):
    """A broker deal (fill). Broker history is the source of truth for the journal."""

    deal_id: int
    position_id: int
    order_ticket: int
    symbol: str
    side: Side
    entry: Literal["in", "out", "inout"]
    volume: float
    price: float
    time_ms: int
    commission: float = 0.0
    swap: float = 0.0
    profit: float = 0.0
    comment: str = ""


class AccountInfo(BaseModel):
    login: int = 0
    server: str = ""
    currency: str = "USD"
    balance: float
    equity: float
    margin: float = 0.0
    margin_free: float = 0.0
    leverage: int = 0
    trade_mode: int = -1  # MT5: 0 demo, 1 contest, 2 real; -1 unknown (simulator)


_TRADE_MODE_NAMES = {0: "demo", 1: "contest", 2: "REAL"}


def account_mode_mismatch(kind: str, trade_mode: int, cfg_server: str = "", info_server: str = "") -> Optional[str]:
    """SEC-02 demo/live lock: why the broker-reported account contradicts the configured kind,
    or None when they agree. A real account labelled demo is the dangerous direction: it would
    show blue, skip the LIVE confirm and allow one-click. Prop challenges legitimately run on
    demo servers (trade_mode 0) or real ones (2); contest (1) and unknown (-1) never trade.
    The server must also match the configured one when set, so a terminal folder repointed at
    another server (same login number) cannot slip through."""
    if cfg_server and info_server and cfg_server != info_server:
        return (f"terminal is on server {info_server}, but this account is configured for server "
                f"{cfg_server}: refusing to trade until they match")
    allowed = {"demo": {0}, "live": {2}, "prop": {0, 2}}.get(kind, set())
    if trade_mode not in allowed:
        broker = _TRADE_MODE_NAMES.get(trade_mode, f"unknown (trade_mode {trade_mode})")
        return (f"broker reports a {broker} account (trade_mode {trade_mode}) but this account is "
                f"configured as kind '{kind}': refusing to trade until the kind is corrected in Settings")
    return None


class RiskProfile(BaseModel):
    """Junait's rules as defaults: 1%/trade, 5% daily, 20% max drawdown."""

    model_config = FINITE

    risk_per_trade_pct: float = Field(1.0, gt=0, le=100)
    daily_loss_pct: float = Field(5.0, gt=0, le=100)
    max_dd_pct: float = Field(20.0, gt=0, le=100)
    max_open_risk_pct: float = Field(3.0, gt=0, le=100)
    require_sl: bool = True
    # Spread veto (SEC-05): refuse when the current spread is more than this share of the stop
    # distance — the spread alone would eat that much of the planned risk. 0 = off; the ceiling
    # check below stops the API switching it off or loosening it past the settings ceiling.
    max_spread_pct_of_stop: float = Field(12.0, ge=0, le=100)
    warn_at_fraction: float = Field(0.8, gt=0, le=1)
    close_positions_on_daily_limit: bool = False
    # Pause new orders after this many losing trades in a row (0 = off), for pause_minutes from
    # the last loss; and after a losing close, no new order on that symbol for N minutes (0 = off).
    max_losses_in_row: int = Field(0, ge=0, le=50)
    pause_minutes: int = Field(120, ge=1, le=10_080)
    symbol_cooldown_minutes: int = Field(0, ge=0, le=1_440)
    # Exposure guard (tt_engine/exposure.py), every cap 0 = off. Risk is money lost if the stops are hit, as %
    # of equity, never notional: net risk per currency (long EURUSD + long GBPUSD = USD short twice), gross risk
    # per asset class (fx, metals, indices, crypto, energy, other), risk in one direction of a correlated group
    # (built-in table and/or own groups; "-USDCHF" = moves against the group), and new entries per broker day.
    max_currency_risk_pct: float = Field(0.0, ge=0, le=100)
    asset_class_risk_pct: dict[str, float] = Field(default_factory=dict)
    max_correlated_risk_pct: float = Field(0.0, ge=0, le=100)
    use_builtin_correlation: bool = True
    correlation_groups: dict[str, list[str]] = Field(default_factory=dict)
    max_trades_per_day: int = Field(0, ge=0, le=1_000)
    max_trades_per_symbol_per_day: int = Field(0, ge=0, le=1_000)
    # Own news lock (tt_engine/news_lock.py), off while both windows are 0. Inside [event - before, event + after)
    # no new order on a symbol whose own currencies (or every symbol, "all") have news of news_lock_impact or
    # higher ("medium" = medium and high); closes always work, modifies only when they don't add risk. With
    # news_flatten (off by default), from news_flatten_minutes_before until the event the engine cancels pending
    # orders and closes positions on those symbols. Calendar unavailable: no lock, a warning (fail open).
    news_lock_minutes_before: int = Field(0, ge=0, le=240)
    news_lock_minutes_after: int = Field(0, ge=0, le=240)
    news_lock_impact: Literal["high", "medium"] = "high"
    news_lock_currencies: Literal["symbol", "all"] = "symbol"
    news_flatten: bool = False
    news_flatten_minutes_before: int = Field(2, ge=1, le=240)

    @model_validator(mode="after")
    def _news(self) -> "RiskProfile":
        if self.news_flatten and self.news_flatten_minutes_before > self.news_lock_minutes_before:
            raise ValueError("pre-news flatten needs the news lock on at least as many minutes before the event "
                             "(news_lock_minutes_before >= news_flatten_minutes_before), so nothing reopens in between")
        return self

    @field_validator("asset_class_risk_pct")
    @classmethod
    def _classes(cls, v: dict[str, float]) -> dict[str, float]:
        from .exposure import ASSET_CLASSES  # local import: exposure imports this module
        for k, x in v.items():
            if k not in ASSET_CLASSES:
                raise ValueError(f"unknown asset class {k} (use {', '.join(ASSET_CLASSES)})")
            if not (isinstance(x, (int, float)) and 0 <= x <= 100):
                raise ValueError("an asset class cap is a percent from 0 (off) to 100")
        return {k: float(x) for k, x in v.items()}

    @field_validator("correlation_groups")
    @classmethod
    def _groups(cls, v: dict[str, list[str]]) -> dict[str, list[str]]:
        import re as _re
        if len(v) > 50:
            raise ValueError("at most 50 correlation groups")
        out: dict[str, list[str]] = {}
        for name, members in v.items():
            if not _re.fullmatch(r"[A-Za-z0-9 _.-]{1,40}", name) or not (2 <= len(members) <= 30):
                raise ValueError("a correlation group needs a short name and 2 to 30 symbols")
            ms = [m.strip().upper() for m in members]
            if not all(_re.fullmatch(r"-?[A-Z0-9._]{2,20}", m) for m in ms):
                raise ValueError(f"group {name}: symbols are letters and digits, '-' in front for an inverse member")
            out[name] = ms
        return out

    def is_not_looser_than(self, ceiling: "RiskProfile") -> bool:
        streak_ok = not ceiling.max_losses_in_row or (
            0 < self.max_losses_in_row <= ceiling.max_losses_in_row and self.pause_minutes >= ceiling.pause_minutes)
        spread_ok = not ceiling.max_spread_pct_of_stop or (
            0 < self.max_spread_pct_of_stop <= ceiling.max_spread_pct_of_stop)
        return (
            streak_ok
            and spread_ok
            and self.symbol_cooldown_minutes >= ceiling.symbol_cooldown_minutes
            and self.risk_per_trade_pct <= ceiling.risk_per_trade_pct
            and self.daily_loss_pct <= ceiling.daily_loss_pct
            and self.max_dd_pct <= ceiling.max_dd_pct
            and self.max_open_risk_pct <= ceiling.max_open_risk_pct
            and (self.require_sl or not ceiling.require_sl)
            and (self.close_positions_on_daily_limit or not ceiling.close_positions_on_daily_limit)
            and self.warn_at_fraction <= ceiling.warn_at_fraction
            and self._exposure_not_looser_than(ceiling)
            and self._news_not_looser_than(ceiling)
        )

    def _news_not_looser_than(self, ceiling: "RiskProfile") -> bool:
        """A news lock the ceiling sets can't be switched off, shortened, narrowed to fewer events or symbols;
        a pre-news flatten it sets can't be switched off or moved closer to the event."""
        c = ceiling
        if c.news_lock_minutes_before or c.news_lock_minutes_after:
            if self.news_lock_minutes_before < c.news_lock_minutes_before or self.news_lock_minutes_after < c.news_lock_minutes_after:
                return False
            if c.news_lock_impact == "medium" and self.news_lock_impact != "medium":
                return False
            if c.news_lock_currencies == "all" and self.news_lock_currencies != "all":
                return False
        if c.news_flatten and not (self.news_flatten and self.news_flatten_minutes_before >= c.news_flatten_minutes_before):
            return False
        return True

    def _exposure_not_looser_than(self, ceiling: "RiskProfile") -> bool:
        """A cap the ceiling sets (above 0) must be set here too, at or below it; 0 here would switch it off."""
        def cap(mine: float, ceil: float) -> bool:
            return not ceil or 0 < mine <= ceil
        return (
            cap(self.max_currency_risk_pct, ceiling.max_currency_risk_pct)
            and cap(self.max_correlated_risk_pct, ceiling.max_correlated_risk_pct)
            and cap(self.max_trades_per_day, ceiling.max_trades_per_day)
            and cap(self.max_trades_per_symbol_per_day, ceiling.max_trades_per_symbol_per_day)
            and all(cap(self.asset_class_risk_pct.get(k, 0.0), c) for k, c in ceiling.asset_class_risk_pct.items())
            and (self.use_builtin_correlation or not (ceiling.use_builtin_correlation and ceiling.max_correlated_risk_pct))
            and all(self.correlation_groups.get(k) == g for k, g in ceiling.correlation_groups.items())
        )


class PropRules(BaseModel):
    firm: str = ""
    phase: str = ""
    daily_loss_pct: Optional[float] = Field(None, gt=0, le=100)
    daily_loss_basis: Literal["balance", "equity", "max_of_both"] = "max_of_both"
    max_loss_pct: Optional[float] = Field(None, gt=0, le=100)
    max_loss_type: Literal["static", "trailing"] = "static"
    initial_balance: Optional[float] = None
    profit_target_pct: Optional[float] = None
    min_trading_days: Optional[int] = None
    news_lock_minutes: int = 0
    allow_group_orders: bool = False
    buffer_fraction: float = Field(0.8, gt=0, le=1, description="block at this share of the firm limit")
    # Live equity guard: on every refresh, floating equity is compared with the firm's daily and max-loss
    # floors. At warn_at_fraction of a limit a warning goes out; at buffer_fraction pendings are cancelled,
    # positions closed and the account locked (once). Off only if the firm's rules are checked elsewhere.
    live_guard: bool = True
    warn_at_fraction: float = Field(0.6, gt=0, le=1)
    # The firm's own day reset: reset_hour local time in a zone of reset_tz_offset_min minutes from UTC
    # (standard time), plus one hour during reset_dst ("eu" for FTMO's CE(S)T, "us" for New-York-close
    # servers at UTC+2/+3). Leave reset_tz_offset_min empty to use the account's day_reset_utc_hour.
    reset_tz_offset_min: Optional[int] = Field(None, ge=-720, le=840)
    reset_dst: Literal["none", "eu", "us"] = "none"
    reset_hour: int = Field(0, ge=0, le=23)
    # Rule tracker (tt_engine/prop_presets.py) and preset bookkeeping. None = the firm has no such rule or it
    # was not checked. A preset only fills these fields in the form; nothing changes until the trader saves.
    preset_id: str = Field("", max_length=64)
    preset_checked_on: str = Field("", max_length=10)
    phase_started_on: Optional[str] = Field(None, pattern=r"^\d{4}-\d{2}-\d{2}$")  # tracker counts from this day
    best_day_max_share_pct: Optional[float] = Field(None, gt=0, le=100)  # consistency: best day <= this % of profit
    min_profitable_days: Optional[int] = Field(None, ge=0, le=100)
    profitable_day_min_pct: Optional[float] = Field(None, ge=0, le=100)  # a day counts at this % of the start balance
    max_lots: Optional[float] = Field(None, gt=0, le=10_000)  # per order; the risk check refuses a bigger one
    weekend_holding_allowed: Optional[bool] = None
    news_trading_allowed: Optional[bool] = None
    # trade copier: a prop account takes part (as master or follower) only with this on; many firms forbid copying
    allow_copy_trading: bool = False


class AccountConfig(BaseModel):
    id: str
    name: str
    color: str = "#4c8dff"
    platform: Platform = "mt5"
    kind: AccountKind = "demo"
    broker: str = ""
    server: str = ""
    login: int = 0
    terminal_path: str = ""  # portable MT5 terminal64.exe for this account
    credential_ref: str = ""  # key in the OS credential store, never the password itself
    day_reset_utc_hour: int = Field(0, ge=0, le=23)  # Exness server day = UTC 00:00
    symbol_map: dict[str, str] = Field(default_factory=dict)  # canonical -> broker symbol
    # Broker REST/WebSocket APIs (platform exness_api). `login` is the trading account number. The API key
    # and private key live in the OS credential store under credential_ref exness_api:<id>, never here.
    api_host: str = ""  # Exness: the Gateway hostname from Personal Area > API Management > DNS Hostnames
    api_environment: Literal["demo", "live"] = "demo"  # live also needs kind "live" and allow_live_trading
    allow_live_trading: bool = False
    allowed_symbols: list[str] = Field(default_factory=list)  # empty = every symbol the API offers
    risk: RiskProfile = Field(default_factory=RiskProfile)
    prop: Optional[PropRules] = None
    enabled: bool = True


class OrderRequest(BaseModel):
    model_config = FINITE

    # idempotency key and broker comment/tag: plain ASCII only, so it survives every broker and key rule
    client_order_id: str = Field(min_length=8, max_length=64, pattern=r"^[A-Za-z0-9._:-]{8,64}$")
    account_id: str
    symbol: str  # canonical (XAUUSD); mapped to broker symbol per account
    side: Side
    type: OrderType = OrderType.MARKET
    volume: Optional[float] = Field(None, gt=0)
    risk_pct: Optional[float] = Field(None, gt=0, le=100)
    max_volume: Optional[float] = Field(None, gt=0, description="with risk_pct: never size above the lot the trader saw")
    price: Optional[float] = None  # required for pending orders
    stop_limit_price: Optional[float] = None
    sl: Optional[float] = None
    tp: Optional[float] = None
    deviation_points: int = Field(20, ge=0, le=1000)  # max slippage in points; bounded, never negative
    expiry: OrderExpiry = "gtc"  # pending orders only
    comment: str = ""
    source: OrderSource = OrderSource.MANUAL
    proposal_id: Optional[str] = None
    t_ui_ms: Optional[int] = None
    # journal intent captured at entry (setup/playbook + one-line plan); never affects risk or routing
    journal_setup: str = Field("", max_length=60)
    journal_note: str = Field("", max_length=500)
    t_ui_ms: Optional[int] = None  # UI click stamp (epoch ms) for click-to-ack latency, tt_engine/latency.py

    @field_validator("symbol")
    @classmethod
    def _upper(cls, v: str) -> str:
        return v.strip()

    @model_validator(mode="after")
    def _check(self) -> "OrderRequest":
        if self.volume is None and self.risk_pct is None:
            raise ValueError("give volume or risk_pct")
        if self.type is not OrderType.MARKET and self.price is None:
            raise ValueError("pending orders need a price")
        if self.type is OrderType.STOP_LIMIT and self.stop_limit_price is None:
            raise ValueError("stop-limit needs stop_limit_price")
        if self.type is OrderType.MARKET and self.expiry != "gtc":
            raise ValueError("expiry applies to pending orders only")
        if self.source is OrderSource.AI_PROPOSAL and not self.proposal_id:
            raise ValueError("an AI order must come from an accepted proposal")
        return self


class OrderResult(BaseModel):
    ok: bool
    # True when the send outcome cannot be proven either way (order_send returned nothing, timeout,
    # no connection): the engine records the order "unknown" and blocks new orders on the account
    # until reconciliation, instead of "rejected" which would invite a blind re-send (SEC-03).
    unknown: bool = False
    retcode: int = 0
    message: str = ""
    order_ticket: Optional[int] = None
    deal_id: Optional[int] = None
    position_ticket: Optional[int] = None
    fill_price: Optional[float] = None
    volume: Optional[float] = None  # legacy alias of filled_volume on a fill/close
    filled_volume: Optional[float] = None  # volume the broker actually filled (None = not reported)
    partial: bool = False  # the broker filled less than was requested (e.g. MT5 retcode 10010)
    t_engine_ms: Optional[int] = None
    t_broker_ack_ms: Optional[int] = None


class RiskDecision(BaseModel):
    allowed: bool
    volume: float = 0.0
    entry_price: Optional[float] = None
    risk_money: float = 0.0
    risk_pct: float = 0.0
    reward_risk: Optional[float] = None
    reasons: list[str] = Field(default_factory=list)  # why blocked
    warnings: list[str] = Field(default_factory=list)
    limits: dict[str, float] = Field(default_factory=dict)  # remaining room, for the top bar
