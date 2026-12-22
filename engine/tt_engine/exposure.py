"""Exposure guard: caps on where the account's risk sits, checked inside risk.check_order.

Every figure is RISK (money lost if every stop is hit, from the current price), as % of equity, never notional,
so a hedge or a small position never causes a false block:
- net risk per currency: long EURUSD with 1% at risk is EUR +1% and USD -1%; long GBPUSD 1% more makes USD -2%.
  The order is refused when it takes a currency's net risk past the cap AND makes that currency's net risk larger
  (an order that reduces an exposure is always allowed);
- gross risk per asset class (fx, metals, indices, crypto, energy, other);
- risk in one direction of a correlated group (built-in table below, or the trader's own groups; a member written
  "-USDCHF" moves against the group, so short USDCHF adds to long EURUSD); only risk in the new order's direction
  counts, so an offsetting trade is never blocked;
- new entries per broker day, per account and per symbol (positions opened today, pending orders placed today and
  orders sent by this engine today, each counted once);
- prop: max lots per order (PropRules.max_lots) and a warning on Friday evening when the firm forbids weekend holds.

Pure: it reads what the caller gathered and appends reasons and warnings. Caps are 0 = off and default off.
"""
from __future__ import annotations

import datetime as dt
import re
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Iterable, Optional

from . import sizing
from .models import AccountConfig, AccountInfo, Instrument, OrderRequest, PendingOrder, Position, Side

if TYPE_CHECKING:  # pragma: no cover
    from .risk import MarketContext

ASSET_CLASSES = ("fx", "metals", "indices", "crypto", "energy", "other")

FIAT = {"USD", "EUR", "GBP", "JPY", "CHF", "AUD", "NZD", "CAD", "SEK", "NOK", "DKK", "PLN", "HUF", "CZK", "TRY",
        "ZAR", "MXN", "SGD", "HKD", "CNH", "CNY", "ILS", "THB", "INR", "KRW", "RUB", "BRL"}
METALS = {"XAU", "XAG", "XPT", "XPD"}
CRYPTO3 = {"BTC", "ETH", "LTC", "XRP", "SOL", "ADA", "BNB", "DOT", "BCH", "TRX", "XLM", "UNI", "ETC"}
CRYPTO_NAMES = ("DOGE", "SHIB", "AVAX", "LINK", "MATIC", "POL", "XMR", "ATOM", "NEAR", "TON", "APT", "ARB", "PEPE")
ENERGY = ("USOIL", "UKOIL", "WTI", "BRENT", "XTI", "XBR", "XNG", "NGAS", "NATGAS", "OIL", "GASOLINE", "HEATOIL")
INDICES = ("US30", "US500", "US100", "USTEC", "NAS100", "NAS", "NDX", "SPX", "SP500", "DJ30", "DJI", "DE30", "DE40",
           "GER30", "GER40", "DAX", "UK100", "FTSE", "JP225", "JPN225", "NIKKEI", "HK50", "AUS200", "FRA40", "EU50",
           "STOXX50", "ESP35", "US2000", "RUSSELL", "CHINA50", "CN50", "IT40", "SWI20", "NETH25", "VIX")
_FUT = re.compile(r"^(M?ES|M?NQ|M?YM|M?2K|RTY|M?CL|M?NG|QM|M?GC|M?SI|HG|M?BT|MET)([FGHJKMNQUVXZ]\d{1,2})?$")
_FUT_CLASS = {"ES": "indices", "NQ": "indices", "YM": "indices", "2K": "indices", "RTY": "indices", "CL": "energy",
              "NG": "energy", "QM": "energy", "GC": "metals", "SI": "metals", "HG": "metals", "BT": "crypto",
              "ET": "crypto"}

# Strongly correlated instruments: one group per idea, a member with "-" moves the other way. Correlations change
# over time; these are the long-standing, widely quoted pairs, meant as a seat-belt, not a model.
BUILTIN_GROUPS: dict[str, list[str]] = {
    "USD majors (EUR, GBP, CHF)": ["EURUSD", "GBPUSD", "-USDCHF"],
    "Commodity dollars": ["AUDUSD", "NZDUSD"],
    "EUR and CHF": ["EURUSD", "-USDCHF"],
    "Yen crosses": ["USDJPY", "EURJPY", "GBPJPY", "AUDJPY", "CADJPY", "CHFJPY", "NZDJPY"],
    "Precious metals": ["XAUUSD", "XAGUSD", "XPTUSD"],
    "US indices": ["US30", "US500", "USTEC", "NAS100", "US100", "SPX500", "US2000"],
    "European indices": ["DE40", "GER40", "FRA40", "EU50", "STOXX50", "UK100"],
    "Crypto majors": ["BTCUSD", "ETHUSD", "SOLUSD"],
    "Oil": ["USOIL", "UKOIL", "XTIUSD", "XBRUSD", "WTI", "BRENT"],
}


def clean_symbol(symbol: str) -> str:
    """Upper-case letters and digits only, broker suffixes of 1-2 letters cut where a known name stays (EURUSDm)."""
    s = re.sub(r"[^A-Z0-9]", "", symbol.upper())
    return s


def currencies(symbol: str) -> Optional[tuple[str, str]]:
    """(base, quote) for a currency, metal or 3-letter crypto pair, else None. Broker suffixes are ignored."""
    s = clean_symbol(symbol)
    if len(s) >= 6:
        b, q = s[:3], s[3:6]
        known = FIAT | METALS | CRYPTO3
        if b in known and q in FIAT:
            return b, q
    for name in CRYPTO_NAMES:
        if s.startswith(name):
            rest = s[len(name):]
            if rest[:3] in FIAT:
                return name, rest[:3]
            if rest.startswith("USDT"):
                return name, "USD"
    return None


def asset_class(symbol: str) -> str:
    s = clean_symbol(symbol)
    m = _FUT.match(s)
    if m and len(s) <= 6:
        root = m.group(1).lstrip("M") if m.group(1) not in ("MET",) else "ET"
        return _FUT_CLASS.get(root, "other")
    pair = currencies(s)
    if pair:
        b, q = pair
        if b in METALS:
            return "metals"
        if b in CRYPTO3 or b in CRYPTO_NAMES:
            return "crypto"
        if b in FIAT and q in FIAT:
            return "fx"
    if s.startswith(("GOLD", "SILVER", "PLATINUM", "PALLADIUM")):
        return "metals"
    if any(s.startswith(n) for n in CRYPTO_NAMES) or s.endswith("USDT"):
        return "crypto"
    if any(s.startswith(e) for e in ENERGY):
        return "energy"
    if any(s.startswith(i) for i in INDICES):
        return "indices"
    return "other"


def _norm(symbol: str) -> str:
    """Key for group membership: the clean symbol, a currency pair cut to its 6 letters (EURUSDm -> EURUSD)."""
    s = clean_symbol(symbol)
    pair = currencies(s)
    if pair and len(pair[0]) == 3:
        return s[:6]
    for name in (*ENERGY, *INDICES):
        if s.startswith(name):
            return name if name not in ("OIL",) else s
    return s


def groups_for(account: AccountConfig) -> dict[str, dict[str, int]]:
    """Group name -> {member: +1 / -1}."""
    rp = account.risk
    raw: dict[str, list[str]] = {}
    if rp.use_builtin_correlation:
        raw.update(BUILTIN_GROUPS)
    raw.update(rp.correlation_groups)
    out: dict[str, dict[str, int]] = {}
    for name, members in raw.items():
        g: dict[str, int] = {}
        for m in members:
            sign = -1 if m.startswith("-") else 1
            g[_norm(m.lstrip("-"))] = sign
        out[name] = g
    return out


@dataclass
class TradeCounts:
    """New entries since the start of the broker day, counted once each."""
    total: int = 0
    by_symbol: dict[str, int] = field(default_factory=dict)  # by clean canonical symbol


@dataclass
class Item:
    symbol: str  # the name used for currency, class and group look-ups (canonical where known)
    side: Side
    risk: float  # money if the stop is hit (0 for an item without a stop: the base check reports those)


def _canon(inst: Instrument, broker_symbol: str) -> str:
    return inst.canonical or broker_symbol


def collect(req: OrderRequest, ctx: "MarketContext", positions: Iterable[Position], pendings: Iterable[PendingOrder],
            trade_risk: float) -> tuple[list[Item], Item]:
    """Open items with their risk from now, and the new order as an item. Symbols without market data are left
    out here: the base check already refuses the order in that case."""
    items, _ = collect_open(ctx, positions, pendings)
    new = Item(ctx.instrument.canonical or req.symbol, req.side, max(0.0, trade_risk))
    return items, new


def collect_open(ctx: "MarketContext", positions: Iterable[Position],
                 pendings: Iterable[PendingOrder]) -> tuple[list[Item], list[str]]:
    """Open positions and pending orders as items; also the symbols that had no market data."""
    items: list[Item] = []
    missing: list[str] = []
    for p in positions:
        got = _inst(ctx, p.symbol)
        if got is None:
            missing.append(p.symbol)
            continue
        inst, bid, ask = got
        r = sizing.position_risk_from_now(inst, p, bid, ask)
        items.append(Item(_canon(inst, p.symbol), p.side, max(0.0, r or 0.0)))
    for o in pendings:
        got = _inst(ctx, o.symbol)
        if got is None:
            missing.append(o.symbol)
            continue
        inst = got[0]
        r = sizing.pending_risk(inst, o)
        items.append(Item(_canon(inst, o.symbol), o.side, max(0.0, r or 0.0)))
    return items, missing


def _inst(ctx: "MarketContext", symbol: str) -> Optional[tuple[Instrument, float, float]]:
    if symbol == ctx.instrument.broker_symbol:
        return ctx.instrument, ctx.tick.bid, ctx.tick.ask
    return ctx.others.get(symbol)


def currency_net(items: Iterable[Item]) -> dict[str, float]:
    net: dict[str, float] = {}
    for it in items:
        pair = currencies(it.symbol)
        if not pair:
            continue
        b, q = pair
        net[b] = net.get(b, 0.0) + it.side.sign * it.risk
        net[q] = net.get(q, 0.0) - it.side.sign * it.risk
    return net


def class_gross(items: Iterable[Item]) -> dict[str, float]:
    out: dict[str, float] = {}
    for it in items:
        c = asset_class(it.symbol)
        out[c] = out.get(c, 0.0) + it.risk
    return out


def group_direction_risk(items: Iterable[Item], group: dict[str, int]) -> dict[int, float]:
    """Risk per group direction (+1 / -1)."""
    out = {1: 0.0, -1: 0.0}
    for it in items:
        sign = group.get(_norm(it.symbol))
        if sign is None:
            continue
        out[it.side.sign * sign] += it.risk
    return out


def summary(account: AccountConfig, info: AccountInfo, items: list[Item]) -> dict[str, Any]:
    """For the UI's currency exposure bar: net risk per currency and gross risk per class, in % of equity."""
    eq = info.equity if info.equity > 0 else 0.0
    pct = (lambda x: round(x / eq * 100, 3)) if eq else (lambda x: 0.0)
    groups = []
    for name, g in groups_for(account).items():
        d = group_direction_risk(items, g)
        if d[1] or d[-1]:
            groups.append({"group": name, "long": pct(d[1]), "short": pct(d[-1])})
    return {"currency": {k: pct(v) for k, v in sorted(currency_net(items).items()) if abs(v) > 1e-9},
            "asset_class": {k: pct(v) for k, v in sorted(class_gross(items).items()) if v > 1e-9},
            "groups": groups}


def apply(req: OrderRequest, account: AccountConfig, info: AccountInfo, ctx: "MarketContext",
          positions: list[Position], pendings: list[PendingOrder], trade_risk: float, volume: float, now_ms: int,
          reasons: list[str], warnings: list[str], limits: dict[str, float],
          counts: Optional[TradeCounts] = None) -> None:
    """The hook risk.check_order calls. Appends to reasons / warnings / limits in place."""
    rp = account.risk
    equity = info.equity
    pr = account.prop
    if pr is not None and pr.max_lots and volume > pr.max_lots + 1e-9:
        reasons.append(f"{pr.firm or 'prop'} allows at most {pr.max_lots:g} lots per order ({volume:g} asked)")
    if pr is not None and pr.weekend_holding_allowed is False:
        t = dt.datetime.fromtimestamp(now_ms / 1000, dt.timezone.utc)
        if t.weekday() == 4 and t.hour >= 18:
            warnings.append(f"{pr.firm or 'the firm'} does not allow holding over the weekend: close before the Friday close")

    if counts is not None:
        sym = clean_symbol(ctx.instrument.canonical or req.symbol)
        if rp.max_trades_per_day and counts.total >= rp.max_trades_per_day:
            reasons.append(f"{counts.total} trades opened today: the limit is {rp.max_trades_per_day} per day")
        n_sym = counts.by_symbol.get(sym, 0)
        if rp.max_trades_per_symbol_per_day and n_sym >= rp.max_trades_per_symbol_per_day:
            reasons.append(f"{n_sym} {sym} trades opened today: the limit is {rp.max_trades_per_symbol_per_day} per symbol per day")
        if rp.max_trades_per_day:
            limits["trades_left_today"] = max(0, rp.max_trades_per_day - counts.total)

    caps_on = rp.max_currency_risk_pct or any(v > 0 for v in rp.asset_class_risk_pct.values()) or rp.max_correlated_risk_pct
    if not caps_on or not (equity > 0):
        return
    items, new = collect(req, ctx, positions, pendings, trade_risk)
    after = items + [new]

    if rp.max_currency_risk_pct:
        cap = equity * rp.max_currency_risk_pct / 100.0
        before_n, after_n = currency_net(items), currency_net(after)
        for cur, v in sorted(after_n.items()):
            if abs(v) > cap + 1e-6 and abs(v) > abs(before_n.get(cur, 0.0)) + 1e-9:
                side = "long" if v > 0 else "short"
                reasons.append(f"{cur} exposure would be {side} {abs(v) / equity * 100:.2f}% at risk, above the "
                               f"{rp.max_currency_risk_pct:g}% per-currency cap")
        pair = currencies(new.symbol)
        if pair:
            limits["currency_room"] = round(max(0.0, min(cap - abs(before_n.get(c, 0.0)) for c in pair)), 2)

    cls = asset_class(new.symbol)
    ccap_pct = rp.asset_class_risk_pct.get(cls, 0.0)
    if ccap_pct > 0:
        ccap = equity * ccap_pct / 100.0
        g_after = class_gross(after).get(cls, 0.0)
        if g_after > ccap + 1e-6:
            reasons.append(f"{cls} risk would be {g_after / equity * 100:.2f}%, above the {ccap_pct:g}% cap for {cls}")
        limits["class_room"] = round(max(0.0, ccap - class_gross(items).get(cls, 0.0)), 2)

    if rp.max_correlated_risk_pct:
        gcap = equity * rp.max_correlated_risk_pct / 100.0
        for name, g in groups_for(account).items():
            sign = g.get(_norm(new.symbol))
            if sign is None:
                continue
            direction = new.side.sign * sign
            before = group_direction_risk(items, g)[direction]
            total = before + new.risk
            if total > gcap + 1e-6 and before > 0:
                reasons.append(f"correlated group '{name}': {total / equity * 100:.2f}% at risk in one direction, "
                               f"above the {rp.max_correlated_risk_pct:g}% cap")


# ----- trade counting (engine side; reads the store) -------------------------------------------------------------
ENTRY_STATUSES = ("filled", "partially_filled", "placed", "sending", "unknown")


def count_today(store: Any, rt: Any, day_start: int) -> TradeCounts:
    """Entries since day_start: journal trades and live positions opened since then, pending orders placed since
    then, and this engine's orders sent since then that are not one of those positions yet."""
    acc = rt.cfg.id
    seen_pos: dict[int, str] = {}
    for r in store.query("SELECT position_id, symbol FROM trades WHERE account_id=? AND open_ms>=?", (acc, day_start)):
        seen_pos[int(r["position_id"])] = rt.canonical(r["symbol"])
    for p in rt.positions:
        if p.open_time_ms and p.open_time_ms >= day_start:
            seen_pos.setdefault(p.ticket, rt.canonical(p.symbol))
    entries: list[str] = list(seen_pos.values())
    pend_tickets = set()
    for o in rt.pendings:
        if o.time_ms and o.time_ms >= day_start and o.ticket not in seen_pos:
            entries.append(rt.canonical(o.symbol))
            pend_tickets.add(o.ticket)
    q = ("SELECT symbol, broker_ticket, position_ticket FROM orders WHERE account_id=? AND created_ms>=? AND status IN "
         f"({','.join('?' * len(ENTRY_STATUSES))})")
    for r in store.query(q, (acc, day_start, *ENTRY_STATUSES)):
        tickets = {t for t in (r["broker_ticket"], r["position_ticket"]) if t}
        if tickets & (set(seen_pos) | pend_tickets):
            continue
        entries.append(r["symbol"])
    by: dict[str, int] = {}
    for s in entries:
        k = clean_symbol(s)
        by[k] = by.get(k, 0) + 1
    return TradeCounts(total=len(entries), by_symbol=by)


def counts_for(engine: Any, rt: Any) -> Optional[TradeCounts]:
    """None unless a per-day cap is on (no database read on every preview otherwise)."""
    rp = rt.cfg.risk
    if not (rp.max_trades_per_day or rp.max_trades_per_symbol_per_day):
        return None
    from .db import now_ms
    from .engine import day_start_ms
    return count_today(engine.store, rt, day_start_ms(rt.cfg, now_ms()))
