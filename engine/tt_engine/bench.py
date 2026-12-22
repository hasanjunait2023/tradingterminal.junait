"""Order round-trip latency test. DEMO ACCOUNTS ONLY.

    python -m tt_engine.bench --account exness-demo-1 --orders 20 --confirm-demo

Opens and closes N minimum-lot market orders (each with a stop loss) one after another on a
demo account and reports send and close latency, slippage and retcodes. It refuses to run unless
the account is marked demo in settings.json AND, for MT5, the terminal itself reports a demo
account (trade_mode 0). Close the desktop app first, so the bench is the only client of that terminal.
"""
from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from pathlib import Path
from typing import Any

from .brokers.base import BrokerOrder
from .config import load_settings
from .engine import default_worker_factory
from .models import OrderType, Side

MAX_ORDERS = 50


class Refused(SystemExit):
    pass


def check_demo(cfg: Any, info: Any) -> None:
    """Demo only. Prop challenge accounts often report trade_mode 0 too, so the terminal must also be
    logged in to exactly the configured demo login and server (never 'whatever terminal is open')."""
    if cfg.kind != "demo":
        raise Refused(f"refused: account {cfg.id} is '{cfg.kind}', the bench runs on demo accounts only")
    if cfg.platform != "mt5":
        return
    if not cfg.login or not cfg.terminal_path:
        raise Refused(f"refused: account {cfg.id} needs its login and terminal_path set")
    if int(getattr(info, "login", 0) or 0) != int(cfg.login):
        raise Refused(f"refused: terminal is logged in to {getattr(info, 'login', None)}, not the configured demo login {cfg.login}")
    if cfg.server and str(getattr(info, "server", "")).lower() != cfg.server.lower():
        raise Refused(f"refused: terminal server {getattr(info, 'server', '')!r} is not the configured {cfg.server!r}")
    if getattr(info, "trade_mode", -1) != 0:
        raise Refused(f"refused: the MT5 terminal reports trade_mode={getattr(info, 'trade_mode', None)}, not a demo account")


def pct(xs: list[float], q: float) -> float:
    if not xs:
        return float("nan")
    s = sorted(xs)
    return s[min(len(s) - 1, int(round(q * (len(s) - 1))))]


REQUOTE_RETCODES = {10004, 10020}  # requote / price changed: retry with a fresh price


def close_with_retry(worker: Any, ticket: int, attempts: int = 5) -> tuple[Any, list[int]]:
    """Close a bench position, retrying requotes. A single requote used to abort the
    whole bench and leave the position open (2026-12-22: order 5 of 20, retcode 10004)."""
    codes: list[int] = []
    res = None
    for attempt in range(attempts):
        res = worker.call("close_position", ticket)
        codes.append(res.retcode)
        if res.ok or res.retcode not in REQUOTE_RETCODES:
            break
        time.sleep(0.3)
    return res, codes


def run(account: str, symbol: str, orders: int, settings_path: Path | None) -> dict[str, Any]:
    settings = load_settings(settings_path)
    cfg = settings.account(account)
    worker = default_worker_factory(cfg)
    worker.start()
    try:
        info = worker.call("account_info")
        check_demo(cfg, info)
        bsym = cfg.symbol_map.get(symbol, symbol)
        inst = worker.call("instrument", bsym)
        sl_points = max(inst.stops_level_points + 50, 500)
        opens, closes, slips, codes = [], [], [], []
        completed = 0
        failures = 0
        for i in range(min(orders, MAX_ORDERS)):
            check_demo(cfg, worker.call("account_info"))  # the terminal could have switched accounts
            tick = worker.call("tick", bsym)
            sl = round(tick.bid - sl_points * inst.point, inst.digits)
            order = BrokerOrder(client_order_id=f"bench-{int(time.time())}-{i}", symbol=bsym, side=Side.BUY,
                                type=OrderType.MARKET, volume=inst.min_lot, sl=sl, comment="tt-bench")
            t0 = time.perf_counter()
            res = worker.call("send", order)
            opens.append((time.perf_counter() - t0) * 1000)
            codes.append(res.retcode)
            if not res.ok or not res.position_ticket:
                failures += 1
                print(f"order {i}: not filled, retcode {res.retcode} {res.message}", file=sys.stderr)
                continue
            if res.fill_price:
                slips.append((res.fill_price - tick.ask) / inst.point)
            t1 = time.perf_counter()
            cres, ccodes = close_with_retry(worker, res.position_ticket)
            closes.append((time.perf_counter() - t1) * 1000)
            codes.extend(ccodes)
            if not cres.ok:
                failures += 1
                print(f"order {i}: CLOSE FAILED retcode {cres.retcode} {cres.message}; close ticket {res.position_ticket} by hand", file=sys.stderr)
                break
            completed += 1
            time.sleep(1.0)
        r = lambda xs: {"p50": round(pct(xs, 0.5), 1), "p95": round(pct(xs, 0.95), 1), "max": round(max(xs), 1) if xs else None}
        return {
            "account": account, "symbol": bsym, "orders": len(opens), "completed": completed,
            "failures": failures, "lot": inst.min_lot,
            "send_ms": r(opens), "close_ms": r(closes),
            "slippage_points": {"mean": round(statistics.fmean(slips), 2) if slips else None, "worst": max(slips, key=abs) if slips else None},
            "retcodes": sorted(set(codes)),
        }
    finally:
        worker.stop()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--account", required=True)
    ap.add_argument("--symbol", default="XAUUSD")
    ap.add_argument("--orders", type=int, default=20)
    ap.add_argument("--settings", type=Path, default=None)
    ap.add_argument("--confirm-demo", action="store_true", help="Junait said yes to a demo order test in this session")
    a = ap.parse_args(argv)
    if not a.confirm_demo:
        print("refused: pass --confirm-demo only after Junait has said yes to a demo order test", file=sys.stderr)
        return 2
    try:
        result = run(a.account, a.symbol, a.orders, a.settings)
        print(json.dumps(result, indent=1))
    except Refused as e:
        print(str(e), file=sys.stderr)
        return 3
    if result["failures"] or result["completed"] < min(a.orders, MAX_ORDERS):
        print("bench incomplete: not every order round-tripped", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
