"""Guard against MT5's internal MCP / AI Assistant server (SEC-01).

MT5 builds 5.0.5xxx ship an internal MCP server whose tools can send, modify and close orders,
protected only by a bearer token. Any local process holding that token trades *around* this
terminal's risk engine, kill switch and audit trail. Boss turns it off by hand in every terminal
(doctor.py has the checklist); this module is the defence in depth: probe at engine start-up and
periodically after, surface a warning banner in the desktop while it looks ON. Boss decision 2026-12-22
10:40 PM BD: WARNING ONLY — new orders are allowed, never locked by this guard.

Detection never connects to the MCP server and never speaks its protocol: a port counts as taken
when binding it fails (something is already listening there), plus a best-effort read of the
terminals' .ini files for MCP enable keys. Token/key values are never read into reasons or logs.
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import socket
import time
from pathlib import Path
from typing import Callable, Iterable, Optional

log = logging.getLogger("tt.mcp_guard")

# 22346 = terminal MCP server, 22345 = MetaEditor MCP server (doctor.MCP_DEFAULT_PORTS)
MCP_PORTS: dict[int, str] = {22346: "terminal MCP server", 22345: "MetaEditor MCP server"}
PROBE_INTERVAL_S = 60.0
FIX_STEPS = ("In every MT5 terminal: Tools > Options > MCP tab: untick \"Enable internal server\", OK; "
             "Tools > Options > AI Assistant tab: Trading = no trading; restart MT5. "
             "Orders still work here (Boss decision 2026-12-22: warning only).")
LOCK_REASON = ("MT5's internal MCP/AI server looks ON ({why}); it can trade around this app's risk "
               "engine. Warning only — orders are allowed. " + FIX_STEPS)
WARNING_REASON = "MT5 MCP/AI looks ON — warning only, orders allowed; turn it off in MT5 (Tools > Options > MCP)"

_AI_WORDS = ("mcp", "assistant", "aiagent", "ai_agent")
_PORT_RX = re.compile(r"(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(\d{2,5})(?:/mcp)?", re.I)
_TRUTHY = ("1", "true", "yes", "on")


def port_in_use(port: int, host: str = "127.0.0.1") -> bool:
    """True when something already listens on host:port. Bind probe only — no connection is made,
    so the MCP server (if that is what it is) never sees a client."""
    with socket.socket() as s:
        try:
            s.bind((host, port))
            return False
        except OSError:
            return True


def config_dirs(terminal_paths: Iterable[str], appdata: Optional[str] = None) -> list[Path]:
    """Config folders of the portable terminals in settings, plus the standard installs' data
    folders (%APPDATA%\\MetaQuotes\\Terminal\\<id>\\config)."""
    out: list[Path] = []
    for t in terminal_paths:
        if not t:
            continue
        for sub in ("Config", "config"):
            d = Path(t).parent / sub
            if d.is_dir() and d not in out:
                out.append(d)
    appdata = appdata if appdata is not None else os.environ.get("APPDATA", "")
    if appdata:
        base = Path(appdata) / "MetaQuotes" / "Terminal"
        if base.is_dir():
            for d in sorted(base.iterdir()):
                c = d / "config"
                if c.is_dir() and c not in out:
                    out.append(c)
    return out


def _read_ini(path: Path) -> str:
    raw = path.read_bytes()[:2_000_000]
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="replace")
    if b"\x00" in raw[:200]:
        return raw.decode("utf-16-le", errors="replace")
    return raw.decode("utf-8", errors="replace")


def scan_config(dirs: Iterable[Path]) -> dict:
    """Best-effort .ini scan for MCP/AI enable keys and MCP addresses. Only enable-key values are
    reported; anything key/token-like is never copied into the result."""
    enabled: list[str] = []
    ports: set[int] = set()
    files = 0
    for d in dirs:
        for f in sorted(Path(d).glob("*.ini")):
            files += 1
            try:
                text = _read_ini(f)
            except OSError:
                continue
            section = ""
            for line in text.splitlines():
                line = line.strip().strip("\ufeff")
                if line.startswith("[") and line.endswith("]"):
                    section = line[1:-1]
                    continue
                if "=" not in line:
                    continue
                key, val = (x.strip() for x in line.split("=", 1))
                where = f"{section}.{key}".lower()
                if not any(w in where for w in _AI_WORDS):
                    continue
                for m in _PORT_RX.finditer(val):
                    ports.add(int(m.group(1)))
                if ("enable" in key.lower() or "server" in key.lower()) and val.lower() in _TRUTHY:
                    enabled.append(f"{f.name}: [{section}] {key}={val}")
    return {"files": files, "enabled": enabled, "ports": sorted(ports)}


class McpGuard:
    """Stateful probe. `check()` is synchronous and cheap (two bind probes + small .ini reads);
    the engine runs it at start-up and then on a timer in a thread."""

    def __init__(self, terminal_paths: Callable[[], list[str]] = lambda: [],
                 probe: Callable[[int], bool] = port_in_use,
                 dirs_fn: Callable[[list[str]], list[Path]] = config_dirs) -> None:
        self._terminal_paths = terminal_paths
        self._probe = probe
        self._dirs_fn = dirs_fn
        self.detected = False
        self.reasons: list[str] = []
        self.checked_ms = 0
        self.config_files = 0

    def check(self) -> bool:
        """Re-probe now; returns True when the MCP server looks ON. Never raises: a probe error
        keeps the previous verdict rather than silently unlocking."""
        try:
            scan = scan_config(self._dirs_fn(self._terminal_paths()))
            ports = dict(MCP_PORTS)
            for p in scan["ports"]:
                ports.setdefault(p, "MCP address found in MT5 config")
            reasons = [f"127.0.0.1:{p} in use ({what})" for p, what in sorted(ports.items()) if self._probe(p)]
            reasons += scan["enabled"]
            self.config_files = scan["files"]
        except Exception:  # noqa: BLE001 - keep last verdict, log, never unlock on a probe error
            log.exception("MT5 MCP probe failed; keeping previous verdict (detected=%s)", self.detected)
            return self.detected
        was = self.detected
        self.detected = bool(reasons)
        self.reasons = reasons
        self.checked_ms = int(time.time() * 1000)
        if self.detected and not was:
            log.warning("MT5 internal MCP server looks ON: %s — warning only, orders allowed", "; ".join(reasons))
        elif was and not self.detected:
            log.info("MT5 internal MCP server probe clean")
        return self.detected

    def lock_reason(self) -> str:
        return LOCK_REASON.format(why="; ".join(self.reasons) or "probe positive")

    def warning_reason(self) -> str:
        return WARNING_REASON

    def status(self) -> dict:
        return {"detected": self.detected, "reasons": list(self.reasons),
                "checked_ms": self.checked_ms, "config_files": self.config_files,
                "fix_steps": FIX_STEPS, "orders_locked": False}

    async def run(self, emit: Callable[[dict], None], interval_s: float = PROBE_INTERVAL_S) -> None:
        """Periodic re-probe (an MT5 update can re-enable the server). Emits on transitions only."""
        while True:
            await asyncio.sleep(interval_s)
            was = self.detected
            await asyncio.to_thread(self.check)
            if self.detected != was:
                emit({"type": "mcp_guard", **self.status()})
