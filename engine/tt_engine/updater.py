"""Helpers for scripts/update.ps1 and scripts/update.sh.

  python -m tt_engine.updater preflight [--force]   is the engine running, what was open last
  python -m tt_engine.updater wait-stopped [--timeout S]
  python -m tt_engine.updater record --prev SHA --target REF --backup NAME
  python -m tt_engine.updater last

The running engine writes <data_dir>/runtime/exposure.json whenever the number of open positions
or pending orders of an account changes (journal_routes wires that). An update stops the app, and
with it every engine-managed rule (trailing, break-even, OCO, the live equity guard), so preflight
refuses while anything is open unless --force: broker-side SL/TP stay, nothing else does.
Exit codes: 0 ok, 3 refused because positions or orders are open, 4 the engine did not stop.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Optional, TypedDict, cast

EXPOSURE = "exposure.json"
LAST_UPDATE = "update-last.json"


class AccountExposure(TypedDict):
    name: str
    positions: int
    pendings: int


class ExposureFile(TypedDict):
    pid: int
    updated_ms: int
    accounts: dict[str, AccountExposure]


class PreflightResult(TypedDict):
    running: bool
    pid: Optional[int]
    positions: int
    pendings: int
    open: list[str]
    as_of_ms: Optional[int]
    ok: bool
    reason: str


def runtime_dir(base: Path) -> Path:
    p = Path(base) / "runtime"
    p.mkdir(parents=True, exist_ok=True)
    return p


def write_exposure(base: Path, accounts: dict[str, AccountExposure], pid: Optional[int] = None) -> Path:
    """accounts: {id: {"name", "positions", "pendings"}}. Written atomically."""
    p = runtime_dir(base) / EXPOSURE
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps({"pid": pid or os.getpid(), "updated_ms": int(time.time() * 1000), "accounts": accounts}))
    tmp.replace(p)
    return p


def read_exposure(base: Path) -> Optional[ExposureFile]:
    p = Path(base) / "runtime" / EXPOSURE
    try:
        return cast("ExposureFile", json.loads(p.read_text()))  # written by write_exposure above
    except (OSError, ValueError):
        return None


def engine_running(base: Path) -> bool:
    """True while another process holds <data_dir>/engine.lock (the engine is up)."""
    from .backup import DataDirLock

    lock = DataDirLock(base)
    if lock.acquire(timeout_s=0.0):
        lock.release()
        return False
    return True


def preflight(base: Path, force: bool = False) -> PreflightResult:
    running = engine_running(base)
    exp = read_exposure(base)
    accs: dict[str, AccountExposure] = (exp.get("accounts") or {}) if exp else {}
    pos = sum(int(a.get("positions") or 0) for a in accs.values())
    pend = sum(int(a.get("pendings") or 0) for a in accs.values())
    open_list = [f"{a.get('name') or k}: {a.get('positions', 0)} position(s), {a.get('pendings', 0)} pending"
                 for k, a in accs.items() if a.get("positions") or a.get("pendings")]
    out: PreflightResult = {"running": running, "pid": exp.get("pid") if exp else None, "positions": pos,
                            "pendings": pend, "open": open_list,
                            "as_of_ms": exp.get("updated_ms") if exp else None, "ok": True, "reason": ""}
    if (pos or pend) and not force:
        when = "now" if running else "when the app last ran"
        out["ok"] = False
        out["reason"] = (f"{pos} open position(s) and {pend} pending order(s) {when}. Updating stops the app "
                         "and every engine-managed rule (trailing, break-even, OCO, equity guard); broker SL/TP stay. "
                         "Close them first, or run again with --force.")
    return out


def wait_stopped(base: Path, timeout_s: float) -> bool:
    end = time.monotonic() + timeout_s
    while time.monotonic() < end:
        if not engine_running(base):
            return True
        time.sleep(0.5)
    return not engine_running(base)


def record(base: Path, prev: str, target: str, backup_name: str) -> Path:
    p = runtime_dir(base) / LAST_UPDATE
    p.write_text(json.dumps({"prev": prev, "target": target, "backup": backup_name, "time_ms": int(time.time() * 1000)}))
    return p


def main(argv: Optional[list[str]] = None) -> int:
    from .config import data_dir

    ap = argparse.ArgumentParser(prog="python -m tt_engine.updater")
    ap.add_argument("--data-dir", default="")
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("preflight")
    p.add_argument("--force", action="store_true")
    w = sub.add_parser("wait-stopped")
    w.add_argument("--timeout", type=float, default=60.0)
    r = sub.add_parser("record")
    r.add_argument("--prev", required=True)
    r.add_argument("--target", required=True)
    r.add_argument("--backup", default="")
    sub.add_parser("last")
    a = ap.parse_args(argv)
    if a.data_dir:
        os.environ["TT_DATA_DIR"] = a.data_dir
    base = data_dir()
    if a.cmd == "preflight":
        out = preflight(base, a.force)
        print(json.dumps(out))
        return 0 if out["ok"] else 3
    if a.cmd == "wait-stopped":
        ok = wait_stopped(base, a.timeout)
        print(json.dumps({"stopped": ok}))
        return 0 if ok else 4
    if a.cmd == "record":
        print(json.dumps({"file": str(record(base, a.prev, a.target, a.backup))}))
        return 0
    p2 = base / "runtime" / LAST_UPDATE
    print(p2.read_text() if p2.exists() else "{}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
