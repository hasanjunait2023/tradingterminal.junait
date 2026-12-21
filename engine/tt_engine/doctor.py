"""Health check for a fresh install: python -m tt_engine.doctor [--json]

Checks what the terminal needs on this PC and prints one line per check with OK, WARN or FAIL
and what to do. Exit code 0 when nothing FAILs. It reads settings and the credential store's
*existence* flags only; it never prints a password or key.
"""
from __future__ import annotations

import argparse
import importlib
import json
import os
import shutil
import socket
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Callable

from .config import data_dir, load_settings, settings_path


@dataclass
class Check:
    name: str
    status: str  # OK | WARN | FAIL
    detail: str
    fix: str = ""


def _py() -> Check:
    v = sys.version_info
    if v < (3, 11):
        return Check("python", "FAIL", f"Python {v.major}.{v.minor}", "Install Python 3.12 (64-bit) from python.org")
    if sys.maxsize <= 2**32:
        return Check("python", "FAIL", "32-bit Python", "MetaTrader5 needs 64-bit Python 3.12")
    return Check("python", "OK", f"Python {v.major}.{v.minor}.{v.micro} 64-bit")


def _packages() -> list[Check]:
    out = []
    for mod, pip in [("fastapi", "fastapi"), ("uvicorn", "uvicorn"), ("pydantic", "pydantic"), ("httpx", "httpx"),
                     ("keyring", "keyring"), ("numpy", "numpy"), ("websockets", "websockets")]:
        try:
            m = importlib.import_module(mod)
            out.append(Check(f"pkg:{mod}", "OK", getattr(m, "__version__", "installed")))
        except Exception as e:  # noqa: BLE001
            out.append(Check(f"pkg:{mod}", "FAIL", str(e), f"pip install -r requirements.txt ({pip} missing)"))
    if sys.platform == "win32":
        try:
            m = importlib.import_module("MetaTrader5")
            out.append(Check("pkg:MetaTrader5", "OK", getattr(m, "__version__", "installed")))
        except Exception as e:  # noqa: BLE001
            out.append(Check("pkg:MetaTrader5", "FAIL", str(e), "pip install MetaTrader5 (Windows only)"))
    else:
        out.append(Check("pkg:MetaTrader5", "WARN", "not Windows: MT5 accounts cannot connect here",
                         "Run on Windows for MT5; the simulator works everywhere"))
    return out


def _keyring() -> Check:
    try:
        import keyring

        name = type(keyring.get_keyring()).__name__
        if "fail" in name.lower() or "null" in name.lower():
            return Check("credential-store", "FAIL", f"backend {name}", "On Windows this is Credential Manager; reinstall keyring")
        return Check("credential-store", "OK", f"backend {name}")
    except Exception as e:  # noqa: BLE001
        return Check("credential-store", "FAIL", str(e), "pip install keyring")


def _settings() -> list[Check]:
    base = data_dir()
    out = [Check("data-dir", "OK", str(base))]
    try:
        s = load_settings(settings_path(base))
    except Exception as e:  # noqa: BLE001
        return out + [Check("settings", "FAIL", f"settings.json unreadable: {e}", "Fix or delete settings.json; defaults are recreated")]
    out.append(Check("settings", "OK", f"{len(s.accounts)} account(s), {len(s.ai.providers)} AI provider(s)"))
    from .secrets import has_secret

    for a in s.accounts:
        if a.platform != "mt5":
            continue
        tp = Path(a.terminal_path) if a.terminal_path else None
        if not tp or not tp.exists():
            out.append(Check(f"account:{a.id}", "FAIL", f"terminal not found: {a.terminal_path or '(empty)'}",
                             "Point terminal_path at a portable terminal64.exe (see docs/PC_SETUP_AGENT.md step 5)"))
            continue
        if not (tp.parent / "Config").exists() and not (tp.parent / "config").exists():
            out.append(Check(f"account:{a.id}", "WARN", "terminal folder has no Config: was it started once with /portable?",
                             f'Run "{tp}" /portable once and log in'))
        ref = a.credential_ref or f"mt5:{a.id}"
        if not has_secret(ref):
            out.append(Check(f"account:{a.id}", "WARN", "no password stored", "Junait enters it in the app: ⚙ > account > password"))
        else:
            out.append(Check(f"account:{a.id}", "OK", f"{a.broker or 'MT5'} login {a.login} terminal ok, password stored"))
    for p in s.ai.providers:
        if p.kind == "cli":
            exe = (p.command.split() or [""])[0]
            out.append(Check(f"ai:{p.id}", "OK" if shutil.which(exe) else "WARN",
                             f"CLI {exe} {'found' if shutil.which(exe) else 'not on PATH'}",
                             "" if shutil.which(exe) else f"Install {exe} or ignore this provider"))
        elif p.key_ref:
            out.append(Check(f"ai:{p.id}", "OK" if has_secret(p.key_ref) else "WARN",
                             "key stored" if has_secret(p.key_ref) else "no key stored",
                             "" if has_secret(p.key_ref) else "Junait pastes the key in ⚙ > AI keys"))
    r = s.rithmic
    if r.enabled:
        try:
            importlib.import_module("async_rithmic")
            lib = True
        except ImportError:
            lib = False
        if not lib:
            out.append(Check("rithmic", "WARN", "enabled but async_rithmic is not installed",
                             "Ask Junait, then: engine\\.venv\\Scripts\\pip install async_rithmic (docs/RITHMIC.md)"))
        elif not (r.user and r.app_name):
            out.append(Check("rithmic", "WARN", "user or app name missing", "Junait fills ⚙ > Rithmic"))
        elif not has_secret(r.password_ref):
            out.append(Check("rithmic", "WARN", "no password stored", "Junait types it in ⚙ > Rithmic"))
        else:
            out.append(Check("rithmic", "OK", f"{r.system_name} via {r.url}, password stored"))
    if s.remote.enabled:
        if not has_secret("remote:totp"):
            out.append(Check("remote", "WARN", "enabled but no authenticator set", "Junait: ⚙ > Remote access > Set up authenticator"))
        else:
            out.append(Check("remote", "OK", f"gateway on 127.0.0.1:{s.remote.port}, trading {'allowed' if s.remote.allow_trading else 'off'}"))
    if not has_secret("telegram:bot"):
        out.append(Check("telegram", "OK", "no bot token (Telegram alerts off; optional)"))
    return out


def _port(port: int) -> Check:
    if not port:
        return Check("port", "OK", "engine picks a free port at start")
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
            return Check("port", "OK", f"{port} free")
        except OSError:
            return Check("port", "WARN", f"{port} in use (engine already running?)", "Close the other engine or set engine_port 0")


def _tools() -> list[Check]:
    out = []
    for exe, why in [("node", "desktop app build"), ("npm", "desktop app build")]:
        found = shutil.which(exe)
        out.append(Check(f"tool:{exe}", "OK" if found else "FAIL", found or "not found",
                         "" if found else f"Install Node.js 22 LTS ({why})"))
    return out


def run() -> list[Check]:
    checks: list[Check] = [_py()]
    checks += _packages()
    checks.append(_keyring())
    checks += _settings()
    try:
        s = load_settings(settings_path(data_dir()))
        checks.append(_port(s.engine_port))
    except Exception:  # noqa: BLE001
        pass
    checks += _tools()
    return checks


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:  # noqa: BLE001
                pass
    ap = argparse.ArgumentParser()
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--data-dir", default="")
    a = ap.parse_args(argv)
    if a.data_dir:
        os.environ["TT_DATA_DIR"] = a.data_dir
    checks = run()
    if a.json:
        print(json.dumps([asdict(c) for c in checks], ensure_ascii=False, indent=1))
    else:
        for c in checks:
            line = f"[{c.status:4}] {c.name}: {c.detail}"
            if c.fix:
                line += f"  -> {c.fix}"
            print(line)
    return 1 if any(c.status == "FAIL" for c in checks) else 0


if __name__ == "__main__":
    raise SystemExit(main())
