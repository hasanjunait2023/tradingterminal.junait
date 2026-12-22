"""News lock for own accounts (RiskProfile.news_lock_*), and optional pre-news flatten.

The prop-firm lock (PropRules.news_lock_minutes) is a firm rule; this one is the trader's own and works on
every account (demo, live, prop). Off by default: news_lock_minutes_before = news_lock_minutes_after = 0.

Events come from the economic calendar (market.py, ForexFactory's weekly feed), as risk.NewsEvent with the
event's currency, impact and UTC time (the feed's own offset is applied when it is parsed, so the broker's and
this PC's time zones never move a window). An event locks a symbol when its currency is one of the symbol's
own currencies (news_lock_currencies "symbol": a USD event locks EURUSD, XAUUSD, US30, BTCUSD; a broker suffix
such as EURUSDm or EURUSD.pro is ignored), or every symbol ("all").

Inside [event - before, event + after) the lock:
- refuses new orders on locked symbols, with the reason (risk.check_order);
- lets a modify through when it only tightens (a position's SL change that does not add risk is never checked;
  a pending order's SL/TP change that does not add risk is exempt), and refuses one that adds risk;
- never blocks a close or a cancel (those don't pass the risk check at all).
Positions and pending orders on a locked symbol get one alert per event. With news_flatten on (off by default,
never implied by anything else), at news_flatten_minutes_before ahead of the event and until the event time,
the engine cancels the pending orders and closes the positions on locked symbols through the broker's close
call with an idempotency key, logs a risk event and notifies. It is recorded in the persisted risk state per
event, so a restart never starts a second flatten for the same event; positions still open are retried at most
FLATTEN_MAX_TRIES times FLATTEN_RETRY_MS apart, then a "close by hand" alarm, like the live equity guard.

Calendar unavailable (feed blocked or no good copy for CALENDAR_MAX_AGE_S): the lock fails OPEN (no lock, no
flatten), because refusing every order for days on a network fault would be worse, and an automatic close on
missing data would be dangerous. The risk check then carries the warning CALENDAR_DOWN_TEXT, the account view
shows it (news_lock.warning), and a risk event and notification go out once per UTC day.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import hashlib
import logging
import re
from typing import Any, Callable, Iterable, Optional, Sequence

log = logging.getLogger(__name__)

CALENDAR_DOWN_TEXT = "news calendar unavailable, news lock not active"
FLATTEN_MAX_TRIES = 3
FLATTEN_RETRY_MS = 10_000
KEEP_MS = 3 * 86_400_000  # bookkeeping for older events is dropped after this

FIAT = {"USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD", "CNY", "CNH", "HKD", "SGD", "SEK", "NOK", "DKK", "PLN",
        "MXN", "ZAR", "TRY", "HUF", "CZK", "ILS", "INR", "KRW", "THB", "RUB", "BRL"}
OTHER_BASES = {"XAU", "XAG", "XPT", "XPD", "BTC", "ETH", "LTC", "XRP", "SOL", "BNB", "ADA", "DOT", "BCH", "XLM", "TRX"}
# indices and energy: the currency whose news moves them most (prefix match after suffix stripping)
INDEX_CCY = (("US30", "USD"), ("US100", "USD"), ("US500", "USD"), ("US2000", "USD"), ("USTEC", "USD"), ("NAS", "USD"),
             ("SPX", "USD"), ("SP500", "USD"), ("DJ30", "USD"), ("DOW", "USD"), ("USOIL", "USD"), ("UKOIL", "USD"),
             ("WTI", "USD"), ("BRENT", "USD"), ("XTI", "USD"), ("XBR", "USD"), ("XNG", "USD"), ("NGAS", "USD"),
             ("USDX", "USD"), ("DXY", "USD"), ("UK100", "GBP"), ("FTSE", "GBP"), ("GER", "EUR"), ("DE30", "EUR"),
             ("DE40", "EUR"), ("DAX", "EUR"), ("EU50", "EUR"), ("STOXX", "EUR"), ("FRA40", "EUR"), ("FR40", "EUR"),
             ("ESP35", "EUR"), ("IT40", "EUR"), ("JP225", "JPY"), ("JPN225", "JPY"), ("NIKKEI", "JPY"),
             ("AUS200", "AUD"), ("HK50", "HKD"), ("CHINA50", "CNY"), ("CN50", "CNY"), ("SWI20", "CHF"),
             ("GOLD", "USD"), ("SILVER", "USD"))
_IMPACT = {"low": 1, "medium": 2, "high": 3}


def symbol_currencies(symbol: str) -> set[str]:
    """Fiat currencies a symbol's price depends on, ignoring broker prefixes/suffixes (EURUSDm, EURUSD.pro,
    #EURUSD, XAUUSD_i). Metals and crypto quote against a currency, so XAUUSD and BTCUSD give {"USD"}."""
    s = re.sub(r"[^A-Z0-9]", "", str(symbol).upper())
    s = s.replace("USDT", "USD").replace("USDC", "USD")
    for off in range(0, 3):
        a, b = s[off:off + 3], s[off + 3:off + 6]
        if len(b) == 3 and (a in FIAT or a in OTHER_BASES) and (b in FIAT or b in OTHER_BASES) and (a in FIAT or b in FIAT):
            return {c for c in (a, b) if c in FIAT}
    for off in range(0, 3):
        for pre, cur in INDEX_CCY:
            if s[off:].startswith(pre):
                return {cur}
    for off in range(0, 3):  # a 4-5 letter base against a currency, e.g. DOGEUSD, SHIBUSD -> USD
        for n in (4, 5):
            base, quote = s[off:off + n], s[off + n:off + n + 3]
            if base.isalpha() and quote in FIAT:
                return {quote}
    return set()


def enabled(rp: Any) -> bool:
    return bool(getattr(rp, "news_lock_minutes_before", 0) or getattr(rp, "news_lock_minutes_after", 0))


def impact_ok(rp: Any, ev: Any) -> bool:
    need = 2 if getattr(rp, "news_lock_impact", "high") == "medium" else 3
    return _IMPACT.get(str(getattr(ev, "impact", "high") or "high").lower(), 0) >= need


def affects(ev: Any, names: Iterable[str], mode: str = "symbol") -> bool:
    """Does the event move any of these names of one symbol (canonical and broker spelling)?"""
    names = [n for n in names if n]
    if mode == "all":
        return True
    cur = str(getattr(ev, "currency", "") or "").upper()
    if cur == "ALL":
        return True
    if cur and any(cur in symbol_currencies(n) for n in names):
        return True
    syms = list(getattr(ev, "symbols", None) or [])
    if syms:
        return any(n in syms for n in names)
    return not cur  # a legacy event with neither currency nor symbols applies to every symbol


def window(rp: Any, ev: Any) -> tuple[int, int]:
    return (ev.time_ms - int(rp.news_lock_minutes_before) * 60_000, ev.time_ms + int(rp.news_lock_minutes_after) * 60_000)


def clock(ms: int) -> str:
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).strftime("%a %H:%M UTC")


def event_key(ev: Any) -> str:
    h = hashlib.sha1(f"{getattr(ev, 'currency', '')}|{ev.title}".encode("utf-8")).hexdigest()[:10]
    return f"{int(ev.time_ms)}:{h}"


def active_events(rp: Any, events: Optional[Sequence[Any]], names: Iterable[str], now_ms: int) -> list[Any]:
    """Events whose lock window covers now for this symbol, earliest first."""
    if not enabled(rp) or not events:
        return []
    names = list(names)
    mode = getattr(rp, "news_lock_currencies", "symbol")
    out = []
    for ev in events:
        start, end = window(rp, ev)
        if start <= now_ms < end and impact_ok(rp, ev) and affects(ev, names, mode):
            out.append(ev)
    return sorted(out, key=lambda e: e.time_ms)


def apply_check(rp: Any, events: Optional[Sequence[Any]], names: Iterable[str], now_ms: int,
                reasons: list[str], warnings: list[str]) -> None:
    """risk.check_order's part: a reason when an own news lock window covers this symbol now."""
    if not enabled(rp):
        return
    if events is None:
        warnings.append(CALENDAR_DOWN_TEXT)
        return
    names = [n for n in names if n]
    hit = active_events(rp, events, names, now_ms)
    if hit:
        ev = hit[0]
        start, end = window(rp, ev)
        reasons.append(f"news lock: {ev.title} ({str(getattr(ev, 'impact', 'high')).lower()} impact) at {clock(ev.time_ms)}; "
                       f"no new {names[0] if names else ''} orders until {clock(end)}")


# ----- alert and pre-news flatten (pure plan; the engine carries it out) ----------------------------------------
def _book_names(p: Any, canonical: Callable[[str], str]) -> list[str]:
    return [canonical(p.symbol), p.symbol]


def plan(cfg: Any, state: Any, positions: Sequence[Any], pendings: Sequence[Any], events: Optional[Sequence[Any]],
         now_ms: int, canonical: Callable[[str], str] = lambda s: s) -> tuple[Any, list[dict[str, Any]]]:
    """What the news lock does at this refresh. Returns (new state, actions); actions are
    {"kind": "calendar_down" | "warn" | "flatten" | "retry" | "gave_up", "key", "event", "message", ...}.
    Never flattens unless cfg.risk.news_flatten is on, and only between flatten time and the event time."""
    rp = cfg.risk
    if not enabled(rp):
        return state, []
    s = state.model_copy(deep=True)
    actions: list[dict[str, Any]] = []
    cutoff = now_ms - KEEP_MS
    s.news_warned = {k: v for k, v in s.news_warned.items() if v >= cutoff}
    s.news_last_try_ms = {k: v for k, v in s.news_last_try_ms.items() if v >= cutoff}
    s.news_tries = {k: v for k, v in s.news_tries.items() if k in s.news_last_try_ms}
    if events is None:
        day = dt.datetime.fromtimestamp(now_ms / 1000, dt.timezone.utc).date().isoformat()
        key = f"calendar_down:{day}"
        if key not in s.news_warned:
            s.news_warned[key] = now_ms
            actions.append({"kind": "calendar_down", "key": key,
                            "message": f"{CALENDAR_DOWN_TEXT}: new orders are not held back around news until the "
                                       "economic calendar loads again" + (" and the pre-news flatten will not run"
                                                                          if rp.news_flatten else "")})
        return s, actions
    mode = rp.news_lock_currencies
    for ev in sorted(events, key=lambda e: e.time_ms):
        if not impact_ok(rp, ev):
            continue
        start, end = window(rp, ev)
        flat_from = ev.time_ms - int(rp.news_flatten_minutes_before) * 60_000
        in_lock = start <= now_ms < end
        in_flat = bool(rp.news_flatten) and flat_from <= now_ms <= ev.time_ms
        if not (in_lock or in_flat):
            continue
        pos = [p for p in positions if affects(ev, _book_names(p, canonical), mode)]
        pen = [o for o in pendings if affects(ev, _book_names(o, canonical), mode)]
        if not (pos or pen):
            continue
        key = event_key(ev)
        what = ", ".join(sorted({canonical(x.symbol) for x in pos + pen}))
        base = {"key": key, "event": ev, "symbols": sorted({x.symbol for x in pos + pen})}
        if in_lock and key not in s.news_warned:
            s.news_warned[key] = now_ms
            then = (f"they will be closed at {clock(flat_from)}" if rp.news_flatten and now_ms < flat_from else
                    "they are being closed now" if in_flat else
                    "they stay open (pre-news flatten is off)")
            actions.append({**base, "kind": "warn",
                            "message": f"news at {clock(ev.time_ms)}: {ev.title}. Open on {what}: {len(pos)} position(s), "
                                       f"{len(pen)} pending order(s); {then}. New {what} orders are refused until {clock(end)}"})
        if not in_flat:
            continue
        tries = s.news_tries.get(key, 0)
        last = s.news_last_try_ms.get(key, 0)
        if tries == 0:
            kind = "flatten"
        elif tries < FLATTEN_MAX_TRIES and now_ms - last >= FLATTEN_RETRY_MS:
            kind = "retry"
        elif tries == FLATTEN_MAX_TRIES and now_ms - last >= FLATTEN_RETRY_MS:
            s.news_tries[key] = tries + 1  # never again for this event
            actions.append({**base, "kind": "gave_up",
                            "message": f"pre-news flatten for {ev.title}: {what} still open after {FLATTEN_MAX_TRIES} "
                                       "attempts; close them by hand"})
            continue
        else:
            continue
        s.news_tries[key] = tries + 1
        s.news_last_try_ms[key] = now_ms
        actions.append({**base, "kind": kind, "attempt": tries + 1,
                        "message": f"pre-news flatten: {ev.title} at {clock(ev.time_ms)}; cancelling {len(pen)} pending "
                                   f"order(s) and closing {len(pos)} position(s) on {what}"
                                   + (f" (attempt {tries + 1})" if tries else "")})
    return s, actions


def status(rp: Any, events: Optional[Sequence[Any]], now_ms: int, horizon_ms: int = 24 * 3_600_000) -> dict[str, Any]:
    """For the account view / risk panel: is the lock on, is the calendar there, what is locked now, what's next."""
    on = enabled(rp)
    out: dict[str, Any] = {
        "enabled": on, "calendar_ok": events is not None, "warning": CALENDAR_DOWN_TEXT if (on and events is None) else "",
        "flatten": bool(on and rp.news_flatten), "flatten_minutes_before": int(rp.news_flatten_minutes_before),
        "minutes_before": int(rp.news_lock_minutes_before), "minutes_after": int(rp.news_lock_minutes_after),
        "impact": rp.news_lock_impact, "currencies": rp.news_lock_currencies, "active": [], "next": [],
    }
    if not on or not events:
        return out
    for ev in sorted(events, key=lambda e: e.time_ms):
        if not impact_ok(rp, ev):
            continue
        start, end = window(rp, ev)
        row = {"title": ev.title, "currency": getattr(ev, "currency", ""), "impact": getattr(ev, "impact", "high"),
               "time_ms": ev.time_ms, "lock_from_ms": start, "lock_until_ms": end}
        if start <= now_ms < end:
            out["active"].append(row)
        elif now_ms < start <= now_ms + horizon_ms and len(out["next"]) < 5:
            out["next"].append(row)
    return out


# ----- engine side ---------------------------------------------------------------------------------------------
def close_key(key: str, ticket: int, attempt: int) -> str:
    """Stable per event, ticket and attempt: a re-send of the same close is executed at most once by a broker
    that honours idempotency keys (Exness); a later attempt is a new close of what is still open."""
    return f"newsflat-{key.replace(':', '-')}-{ticket}-{attempt}"


async def on_refresh(engine: Any, rt: Any) -> None:
    """Called by Engine.refresh after the live guard. Plans under the account's state lock, acts after it."""
    rp = rt.cfg.risk
    if not enabled(rp):
        return
    from .db import now_ms

    acc = rt.cfg.id
    async with engine._state_locks[acc]:
        new_state, actions = plan(rt.cfg, rt.state, rt.positions, rt.pendings, engine.news, now_ms(), rt.canonical)
        if new_state != rt.state:
            rt.state = new_state
            engine._save_state(rt)
    for a in actions:
        try:
            await _act(engine, rt, a)
        except Exception as e:  # noqa: BLE001 - one failed action must not stop the refresh
            log.warning("news lock action %s on %s failed: %s", a.get("kind"), acc, e)


async def _act(engine: Any, rt: Any, a: dict[str, Any]) -> None:
    acc, kind, msg = rt.cfg.id, a["kind"], a["message"]
    if kind == "calendar_down":
        engine._risk_event(acc, "news lock", "calendar_unavailable", msg)
        engine.notifier.notify("news", f"{acc}:news:{a['key']}", msg, acc, "warning")
        return
    ev = a["event"]
    rule = f"news lock: {ev.title}"
    if kind == "warn":
        engine._risk_event(acc, rule, "news_warn", msg)
        engine.notifier.notify("news", f"{acc}:news_warn:{a['key']}", msg, acc, "warning")
        return
    if kind == "gave_up":
        engine._risk_event(acc, rule, "news_flatten_gave_up", msg)
        engine.notifier.notify("news", f"{acc}:news_gave_up:{a['key']}", msg, acc, "critical", force=True)
        return
    engine._risk_event(acc, rule, "news_flatten" if kind == "flatten" else "news_flatten_retry", msg)
    if kind == "flatten":
        engine.notifier.notify("news", f"{acc}:news_flatten:{a['key']}", msg, acc, "critical", force=True)
    await _flatten_symbols(engine, rt, a)


async def _flatten_symbols(engine: Any, rt: Any, a: dict[str, Any]) -> None:
    """Cancel pendings and close positions the event locks, under the order lock (like Engine._flatten)."""
    acc, ev, attempt = rt.cfg.id, a["event"], int(a.get("attempt", 1))
    mode = rt.cfg.risk.news_lock_currencies
    lock = engine._order_locks.get(acc)
    held = False
    if lock is not None and engine._order_lock_owner.get(acc) is not asyncio.current_task():
        held = await engine._acquire_within(lock, engine.FLATTEN_LOCK_WAIT_S)
    try:
        try:  # the book as it is now (an order may have just finished)
            rt.positions = await engine._call(rt, "positions")
            rt.pendings = await engine._call(rt, "pending_orders")
        except Exception as e:  # noqa: BLE001 - act on what is known
            log.warning("re-read before news flatten on %s failed: %s", acc, e)
        out: list[dict[str, Any]] = []
        for o in [o for o in rt.pendings if affects(ev, _book_names(o, rt.canonical), mode)]:
            try:
                out.append((await engine._call(rt, "cancel_order", o.ticket)).model_dump())
            except Exception as e:  # noqa: BLE001
                out.append({"ok": False, "ticket": o.ticket, "message": str(e)})
        for p in [p for p in rt.positions if affects(ev, _book_names(p, rt.canonical), mode)]:
            try:
                res = await engine._call(rt, "close_position", p.ticket, None,
                                         idempotency_key=close_key(a["key"], p.ticket, attempt))
                out.append(res.model_dump())
            except Exception as e:  # noqa: BLE001
                out.append({"ok": False, "ticket": p.ticket, "message": str(e)})
        failed = [r for r in out if not r.get("ok")]
        engine._risk_event(acc, f"news lock: {ev.title}", "close_symbols",
                           f"{len(out) - len(failed)} of {len(out)} closed or cancelled"
                           + (f"; refused: {'; '.join(str(r.get('message', ''))[:80] for r in failed)}" if failed else ""))
        try:
            rt.positions = await engine._call(rt, "positions")
            rt.pendings = await engine._call(rt, "pending_orders")
        except Exception as e:  # noqa: BLE001
            log.warning("re-read after news flatten on %s failed: %s", acc, e)
        engine._emit_account(rt)
    finally:
        if held and lock is not None:
            lock.release()
