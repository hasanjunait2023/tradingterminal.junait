"""market_clock: what time it is for a trader, computed in code (no model arithmetic with time zones).

Sessions use each centre's local business hours with its own daylight-saving rules (written out here, so the
result is the same on a Windows PC without the tzdata package): Sydney 07-16, Tokyo 09-18, London 08-17 and
New York 08-17 local time. Killzones are the common ICT windows in New York time: Asia 20:00-00:00,
London 02:00-05:00, New York AM 07:00-10:00, London close 10:00-12:00.
Forex/metals/index CFDs: the week opens Sunday 17:00 and closes Friday 17:00 New York time, with a daily
break 17:00-18:00 New York (generic CFD hours; a broker's symbol specification can differ). Crypto is 24/7.
"""
from __future__ import annotations

import datetime as dt
from typing import Any, Optional, Sequence

UTC = dt.timezone.utc
DHAKA = dt.timezone(dt.timedelta(hours=6), "Asia/Dhaka")  # no DST
CRYPTO = ("BTC", "ETH", "LTC", "XRP", "SOL", "ADA", "DOGE", "BNB", "DOT", "AVAX", "LINK", "TRX", "XLM", "BCH", "TON")


def _nth_weekday(year: int, month: int, weekday: int, n: int) -> dt.date:
    """n-th (1-based) weekday of a month; n = -1 is the last one. weekday: Monday 0 ... Sunday 6."""
    if n > 0:
        d = dt.date(year, month, 1)
        d += dt.timedelta(days=(weekday - d.weekday()) % 7)
        return d + dt.timedelta(weeks=n - 1)
    nxt = dt.date(year + (month == 12), month % 12 + 1, 1)
    d = nxt - dt.timedelta(days=1)
    return d - dt.timedelta(days=(d.weekday() - weekday) % 7)


def us_dst(t: dt.datetime) -> bool:
    """US: second Sunday of March 02:00 local standard (07:00 UTC) to first Sunday of November 02:00 local DST (06:00 UTC)."""
    y = t.year
    start = dt.datetime.combine(_nth_weekday(y, 3, 6, 2), dt.time(7), UTC)
    end = dt.datetime.combine(_nth_weekday(y, 11, 6, 1), dt.time(6), UTC)
    return start <= t < end


def eu_dst(t: dt.datetime) -> bool:
    """EU/UK: last Sunday of March 01:00 UTC to last Sunday of October 01:00 UTC."""
    y = t.year
    start = dt.datetime.combine(_nth_weekday(y, 3, 6, -1), dt.time(1), UTC)
    end = dt.datetime.combine(_nth_weekday(y, 10, 6, -1), dt.time(1), UTC)
    return start <= t < end


def au_dst(t: dt.datetime) -> bool:
    """Sydney: first Sunday of October 02:00 AEST (16:00 UTC Saturday) to first Sunday of April 03:00 AEDT (16:00 UTC Saturday)."""
    y = t.year
    end = dt.datetime.combine(_nth_weekday(y, 4, 6, 1) - dt.timedelta(days=1), dt.time(16), UTC)
    start = dt.datetime.combine(_nth_weekday(y, 10, 6, 1) - dt.timedelta(days=1), dt.time(16), UTC)
    return t < end or t >= start


def offsets(t: dt.datetime) -> dict[str, int]:
    """UTC offset in hours of each centre at instant t."""
    return {"sydney": 11 if au_dst(t) else 10, "tokyo": 9, "london": 1 if eu_dst(t) else 0,
            "newyork": -4 if us_dst(t) else -5}


SESSIONS = [("sydney", 7, 16), ("tokyo", 9, 18), ("london", 8, 17), ("newyork", 8, 17)]  # local hours
KILLZONES = [("asia", 20, 24), ("london", 2, 5), ("newyork_am", 7, 10), ("london_close", 10, 12)]  # New York hours


def _local_window(t: dt.datetime, off_h: int, h0: int, h1: int, day_shift: int = 0) -> tuple[dt.datetime, dt.datetime]:
    local = t + dt.timedelta(hours=off_h)
    day = local.date() + dt.timedelta(days=day_shift)
    start = dt.datetime.combine(day, dt.time(0), UTC) + dt.timedelta(hours=h0 - off_h)
    end = dt.datetime.combine(day, dt.time(0), UTC) + dt.timedelta(hours=h1 - off_h)
    return start, end


def asset_class(symbol: str) -> str:
    s = (symbol or "").upper()
    if any(s.startswith(c) for c in CRYPTO):
        return "crypto"
    if s.startswith(("XAU", "XAG", "XPT", "XPD")):
        return "metal"
    if any(k in s for k in ("OIL", "WTI", "BRENT", "NGAS", "USOIL", "UKOIL")):
        return "energy"
    if any(k in s for k in ("US30", "US500", "US100", "NAS", "SPX", "GER", "DE40", "UK100", "JP225", "HK50", "AUS200", "STOXX")):
        return "index"
    return "forex"


def market_status(t: dt.datetime, symbol: str = "") -> dict[str, Any]:
    cls = asset_class(symbol)
    if cls == "crypto":
        return {"asset_class": cls, "open": True, "reason": "crypto trades 24/7"}
    ny_off = offsets(t)["newyork"]
    ny = t + dt.timedelta(hours=ny_off)
    wd, h = ny.weekday(), ny.hour  # Monday 0 ... Sunday 6, New York local
    if wd == 5 or (wd == 4 and h >= 17) or (wd == 6 and h < 17):
        days = (6 - wd) % 7
        reopen_local = dt.datetime.combine(ny.date() + dt.timedelta(days=days), dt.time(17))
        reopen = (reopen_local - dt.timedelta(hours=ny_off)).replace(tzinfo=UTC)
        return {"asset_class": cls, "open": False, "reason": "weekend: closed from Friday 17:00 to Sunday 17:00 New York",
                "reopens_utc": reopen.strftime("%Y-%m-%d %H:%M"), "minutes_to_open": int((reopen - t).total_seconds() // 60)}
    if cls != "forex" and h == 17:
        reopen = t.replace(minute=0, second=0, microsecond=0) + dt.timedelta(hours=1)
        return {"asset_class": cls, "open": False, "reason": "daily break 17:00-18:00 New York (typical CFD hours)",
                "reopens_utc": reopen.strftime("%Y-%m-%d %H:%M"), "minutes_to_open": int((reopen - t).total_seconds() // 60)}
    return {"asset_class": cls, "open": True, "reason": "within the trading week"}


def _fmt(t: dt.datetime, tz: dt.tzinfo) -> str:
    return t.astimezone(tz).strftime("%a %Y-%m-%d %H:%M")


def market_clock(now: dt.datetime, symbol: str = "", calendar: Optional[Sequence[dict[str, Any]]] = None,
                 currencies: Optional[Sequence[str]] = None) -> dict[str, Any]:
    now = now.astimezone(UTC).replace(second=0, microsecond=0)
    offs = offsets(now)
    status = market_status(now, symbol)
    weekend = not status["open"] and status["asset_class"] != "crypto" and status["reason"].startswith("weekend")
    sessions, upcoming = [], []
    for name, h0, h1 in SESSIONS:
        for shift in (-1, 0, 1, 2, 3):
            s, e = _local_window(now, offs[name], h0, h1, shift)
            if s <= now < e and not weekend:
                sessions.append({"name": name, "open": True, "opened_utc": s.strftime("%H:%M"), "closes_utc": e.strftime("%H:%M"),
                                 "minutes_left": int((e - now).total_seconds() // 60)})
                break
    for name, h0, h1 in SESSIONS:
        for shift in (0, 1, 2, 3, 4):
            s, e = _local_window(now, offs[name], h0, h1, shift)
            local = s + dt.timedelta(hours=offs[name])
            if s > now and local.weekday() < 5 and market_status(e - dt.timedelta(minutes=1), symbol or "EURUSD")["open"]:
                upcoming.append({"name": name, "opens_utc": s.strftime("%Y-%m-%d %H:%M"), "opens_dhaka": _fmt(s, DHAKA),
                                 "minutes_to_open": int((s - now).total_seconds() // 60)})
                break
    upcoming.sort(key=lambda x: x["minutes_to_open"])
    killzones = []
    for name, h0, h1 in KILLZONES:
        for shift in (-1, 0, 1):
            s, e = _local_window(now, offs["newyork"], h0, h1, shift)
            if s <= now < e:
                killzones.append({"name": name, "active": not weekend, "ends_utc": e.strftime("%H:%M"),
                                  "minutes_left": int((e - now).total_seconds() // 60)})
    out: dict[str, Any] = {
        "utc": _fmt(now, UTC), "dhaka": _fmt(now, DHAKA), "new_york": _fmt(now, dt.timezone(dt.timedelta(hours=offs["newyork"]))),
        "london": _fmt(now, dt.timezone(dt.timedelta(hours=offs["london"]))),
        "dst": {"us": us_dst(now), "uk_eu": eu_dst(now), "sydney": au_dst(now)},
        "symbol": symbol or None, "market": status, "weekend": weekend,
        "open_sessions": [s["name"] for s in sessions], "sessions": sessions, "next_session": upcoming[0] if upcoming else None,
        "killzones_now": [k for k in killzones if k["active"]],
        "killzone_windows_new_york_time": {n: f"{h0:02d}:00-{h1 % 24:02d}:00" for n, h0, h1 in KILLZONES},
        "note": "generic CFD hours; the broker's own symbol schedule can differ",
    }
    if calendar is not None:
        curs = [c.upper() for c in (currencies or []) if c]
        nxt = None
        for e in calendar:
            if str(e.get("impact", "")).lower() != "high" or e.get("time_ms", 0) <= now.timestamp() * 1000:
                continue
            if curs and str(e.get("currency", "")).upper() not in curs:
                continue
            nxt = e
            break
        if nxt:
            t = dt.datetime.fromtimestamp(nxt["time_ms"] / 1000, UTC)
            out["next_high_impact"] = {"currency": nxt.get("currency"), "title": str(nxt.get("title", ""))[:120],
                                       "time_utc": t.strftime("%Y-%m-%d %H:%M"), "time_dhaka": _fmt(t, DHAKA),
                                       "minutes_until": int((t - now).total_seconds() // 60)}
        else:
            out["next_high_impact"] = None
    return out


def symbol_currencies(symbol: str) -> list[str]:
    """Currencies whose news moves a symbol (gold, oil, US indices and crypto: USD)."""
    s = (symbol or "").upper()
    known = ["USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF", "CNY"]
    curs = [c for c in known if c in s]
    if asset_class(s) in ("metal", "energy", "crypto") or any(k in s for k in ("US30", "US500", "US100", "NAS", "SPX")):
        curs.append("USD")
    if any(k in s for k in ("GER", "DE40", "STOXX")):
        curs.append("EUR")
    if "UK100" in s:
        curs.append("GBP")
    if "JP225" in s:
        curs.append("JPY")
    return sorted(set(curs))
