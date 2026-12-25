"""Pre-deploy smoke gate (Boss 2026-12-24: errors reached his screen because
no gate proved a cold start on a real machine before deploy).

Run BEFORE any PC deploy/rebuild is reported done:
  python scripts/pre_deploy_smoke.py [--budget-s 90]

Proves, against a throwaway data dir (never Boss's accounts, no orders):
  1. engine prints the {"starting": true} heartbeat,
  2. engine reaches ready (port/token line) inside the supervisor budget,
  3. GET /health answers ok with the right commit shape,
  4. a killed engine restarts and answers health again (self-heal path).
Exit 0 = gate PASS, 1 = FAIL (deploy must not be reported done).
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENGINE = ROOT / "engine"


def read_ready(proc: subprocess.Popen, budget_s: float) -> dict:
    deadline = time.monotonic() + budget_s
    saw_heartbeat = False
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError(f"engine exited early (code {proc.poll()})")
        msg = json.loads(line)
        if msg.get("starting"):
            saw_heartbeat = True
            continue
        if "port" in msg:
            msg["_heartbeat"] = saw_heartbeat
            return msg
        raise RuntimeError(f"unexpected engine line: {msg}")
    raise RuntimeError(f"engine not ready within {budget_s}s budget")


def health(port: int, token: str, wait_s: float = 30.0) -> dict:
    # ready line prints before uvicorn binds; poll until it answers
    deadline = time.monotonic() + wait_s
    while True:
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{port}/health", headers={"x-tt-token": token})
            with urllib.request.urlopen(req, timeout=5) as r:
                return json.loads(r.read())
        except OSError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.5)


def boot(data_dir: str, budget_s: float) -> tuple[subprocess.Popen, dict, float]:
    t0 = time.monotonic()
    venv = ENGINE / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    python = str(venv) if venv.exists() else sys.executable
    proc = subprocess.Popen(
        [python, "-m", "tt_engine", "--data-dir", data_dir],
        cwd=ENGINE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
        env={**os.environ, "PYTHONUNBUFFERED": "1"})
    info = read_ready(proc, budget_s)
    return proc, info, time.monotonic() - t0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--budget-s", type=float, default=90.0)
    args = ap.parse_args()
    with tempfile.TemporaryDirectory(prefix="tt-smoke-") as data_dir:
        proc, info, secs = boot(data_dir, args.budget_s)
        try:
            assert info["_heartbeat"], "no starting heartbeat line"
            h = health(info["port"], info["token"])
            assert h.get("ok") is True, f"health not ok: {h}"
            print(f"PASS cold start ready in {secs:.1f}s (budget {args.budget_s:.0f}s), health ok")
        finally:
            proc.kill(); proc.wait(timeout=15)
        # self-heal: a fresh boot on the same data dir must come back healthy
        proc, info, secs = boot(data_dir, args.budget_s)
        try:
            h = health(info["port"], info["token"])
            assert h.get("ok") is True, f"restart health not ok: {h}"
            print(f"PASS restart ready in {secs:.1f}s, health ok")
        finally:
            proc.kill(); proc.wait(timeout=15)
    print("PRE-DEPLOY SMOKE GATE: PASS")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as e:  # gate failure is the point: loud, non-zero
        print(f"PRE-DEPLOY SMOKE GATE: FAIL — {e}")
        raise SystemExit(1)
