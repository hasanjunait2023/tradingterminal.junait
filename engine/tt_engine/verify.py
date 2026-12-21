"""Read-only checks for the VERIFY-ON-PC list. Each prints one JSON line with "result": PASS or FAIL.

    python -m tt_engine.verify keyring
    python -m tt_engine.verify mt5 --account exness-demo-1 [--symbol XAUUSD]
    python -m tt_engine.verify feeds
    python -m tt_engine.verify orderflow --source binance-futures --symbol BTCUSDT --seconds 120
    python -m tt_engine.verify orderflow --source rithmic --symbol MGC --seconds 120

None of these place orders. Close the desktop app before `mt5` so this is the terminal's only client.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from typing import Any

from .config import data_dir, load_settings, settings_path


def _out(name: str, ok: bool, **info: Any) -> int:
    print(json.dumps({"check": name, "result": "PASS" if ok else "FAIL", **info}, default=str))
    return 0 if ok else 1


def check_keyring() -> int:
    from . import secrets
    ref, val = "tt:selftest", f"x{int(time.time())}"
    try:
        secrets.set_secret(ref, val)
        ok = secrets.get_secret(ref) == val
        secrets.delete_secret(ref)
        return _out("keyring", ok and not secrets.has_secret(ref), backend=type(secrets._kr().get_keyring()).__name__)
    except Exception as e:  # noqa: BLE001
        return _out("keyring", False, error=str(e))


def check_mt5(account: str, symbol: str) -> int:
    from .engine import default_worker_factory
    s = load_settings(settings_path(data_dir()))
    cfg = s.account(account)
    w = default_worker_factory(cfg)
    try:
        w.start()
        info = w.call("account_info")
        bsym = cfg.symbol_map.get(symbol, symbol)
        inst = w.call("instrument", bsym)
        tick = w.call("tick", bsym)
        bars = w.call("bars", bsym, "1", None, None, 5)
        now = int(time.time() * 1000)
        lag_s = (now - (bars[-1].time + 60_000)) / 1000 if bars else None
        tick_age_s = (now - tick.time_ms) / 1000
        market_open = tick_age_s < 120
        # bar times are converted to UTC by the adapter: during market hours the last M1 bar must be recent
        time_ok = (not market_open) or (lag_s is not None and -90 <= lag_s <= 180)
        ok = info.login > 0 and inst.tick_value > 0 and tick.bid > 0 and time_ok
        return _out("mt5", ok, login=info.login, server=info.server, currency=info.currency,
                    trade_mode={0: "demo", 1: "contest", 2: "REAL"}.get(info.trade_mode, info.trade_mode),
                    symbol=bsym, digits=inst.digits, tick_value=inst.tick_value, min_lot=inst.min_lot,
                    bid=tick.bid, ask=tick.ask, tick_age_s=round(tick_age_s, 1), last_m1_lag_s=lag_s,
                    market_open=market_open, note="" if market_open else "market closed: rerun the time check when it opens")
    except Exception as e:  # noqa: BLE001
        return _out("mt5", False, error=str(e))
    finally:
        try:
            w.stop()
        except Exception:  # noqa: BLE001
            pass


def check_feeds() -> int:
    from .market import MarketData

    async def main():
        m = MarketData()
        cal = await m.calendar(force=True)
        news = await m.news(force=True)
        return cal, news
    try:
        cal, news = asyncio.run(main())
        return _out("feeds", len(cal) > 0 and len(news) > 0, calendar_events=len(cal), headlines=len(news))
    except Exception as e:  # noqa: BLE001
        return _out("feeds", False, error=str(e))


def check_orderflow(source: str, symbol: str, seconds: int) -> int:
    from .orderflow import OrderFlowService
    from .orderflow.sources import make_source
    settings = load_settings(settings_path(data_dir()))
    stats = {"pushes": 0, "trades": 0, "crossed": 0, "statuses": []}

    def emit(ev: dict) -> None:
        stats["pushes"] += 1
        stats["trades"] += len(ev.get("trades", []))
        if "status" in ev:
            stats["statuses"].append(ev["status"])

    async def main():
        svc = OrderFlowService(emit, lambda k, s: make_source(k, s, settings))
        st = await svc.open(source, symbol, 60_000, None, 10)
        svc.watch(st["key"], True)
        stream = svc.streams[st["key"]]
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            await asyncio.sleep(0.5)
            b, a = stream.book.best()
            if b is not None and a is not None and b >= a:
                stats["crossed"] += 1
        final = svc.state(st["key"])
        await svc.close_all()
        return st, final
    try:
        st, final = asyncio.run(main())
        fp = final.get("footprint") or {}
        ok = final["status"] == "live" and stats["trades"] > 0 and stats["crossed"] == 0 and bool(final["book"]["bids"])
        return _out("orderflow", ok, source=source, symbol=symbol, status=final["status"], detail=final.get("detail"),
                    history_bars=len((st.get("footprint") or {}).get("bars", [])), bars=len(fp.get("bars", [])),
                    trades=stats["trades"], book_levels=len(final["book"]["bids"]) // 2, crossed_samples=stats["crossed"],
                    statuses=stats["statuses"][-5:])
    except Exception as e:  # noqa: BLE001
        return _out("orderflow", False, error=str(e))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("keyring")
    p = sub.add_parser("mt5"); p.add_argument("--account", required=True); p.add_argument("--symbol", default="XAUUSD")
    sub.add_parser("feeds")
    p = sub.add_parser("orderflow"); p.add_argument("--source", default="binance-futures")
    p.add_argument("--symbol", default="BTCUSDT"); p.add_argument("--seconds", type=int, default=120)
    a = ap.parse_args(argv)
    if a.cmd == "keyring":
        return check_keyring()
    if a.cmd == "mt5":
        return check_mt5(a.account, a.symbol)
    if a.cmd == "feeds":
        return check_feeds()
    return check_orderflow(a.source, a.symbol, a.seconds)


if __name__ == "__main__":
    sys.exit(main())
