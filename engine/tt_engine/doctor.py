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
import re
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
    status: str  # OK | WARN | FAIL | INFO (could not be checked, nothing wrong found) | SKIP (not on this OS)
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


def _build() -> Check:
    """Which commit is installed/running, and is it the repo HEAD (audit F5/A-5)?
    Set TT_REPO_DIR (checkout) or TT_REPO_HEAD to enable the stale check."""
    from .build_info import public_build_info

    b = public_build_info(env=os.environ)  # explicit env: never the /health cache
    if not b["commit"]:
        return Check("build", "WARN", "build commit unknown (no build-info.json stamp, not a git checkout)",
                     "Rebuild the installed app: cd desktop; npm run dist (docs/PACKAGING.md)")
    detail = f"commit {b['commit_short']}"
    if b["built_at"]:
        detail += f" built {b['built_at']}"
    detail += f" ({b['source']})"
    if b["dirty"]:
        detail += " DIRTY tree"
    if b["stale"]:
        return Check("build", "WARN",
                     f"{detail} is {b['relation']} than repo HEAD {b['repo_head_short']}",
                     "Rebuild + reinstall: cd desktop; npm run dist, then run the new installer")
    if b["stale"] is False:
        detail += ", matches repo HEAD"
    return Check("build", "WARN" if b["dirty"] else "OK", detail,
                 "Commit or stash, then rebuild" if b["dirty"] else "")


def _tools() -> list[Check]:
    out = []
    for exe, why in [("node", "desktop app build"), ("npm", "desktop app build")]:
        found = shutil.which(exe)
        out.append(Check(f"tool:{exe}", "OK" if found else "FAIL", found or "not found",
                         "" if found else f"Install Node.js 22 LTS ({why})"))
    return out


# ----- MT5's own AI Assistant and MCP server (docs/AI_RESEARCH.md finding 1) -----------------------------
# MT5 builds 5.0.5xxx ship an AI Assistant and an internal MCP server whose tools can send, modify and close
# orders (trade_send_market_order, trade_modify_sl_tp, ...), protected only by a bearer token. Any local agent
# with that token trades *around* this terminal's risk engine. MetaQuotes does not document where these
# options are stored, so the check is: (1) is anything listening on the MCP addresses, (2) any MCP/AI keys we
# can recognise in the terminals' .ini files, (3) a manual checklist item Junait confirms with --ack-mt5-ai.
MCP_DEFAULT_PORTS = {22346: "terminal MCP server", 22345: "MetaEditor MCP server"}
MT5_AI_ACK = "mt5_ai_safety.json"
MT5_AI_ACK_DAYS = 30
MT5_AI_STEPS = ("in every MT5 terminal: Tools > Options > MCP tab: untick \"Enable internal server\", OK; "
                "Tools > Options > AI Assistant tab: Trading = no trading (never \"execute\"), and leave "
                "\"Dangerous shell operations\" off; restart MT5. Then run: python -m tt_engine.doctor --ack-mt5-ai")


def mt5_config_dirs(terminal_paths: list[str], appdata: str | None = None) -> list[Path]:
    """Config folders of the portable terminals in settings, plus the standard installs' data folders
    (%APPDATA%\\MetaQuotes\\Terminal\\<id>\\config)."""
    out: list[Path] = []
    for t in terminal_paths:
        if not t:
            continue
        for sub in ("Config", "config"):
            d = Path(t).parent / sub
            if d.is_dir() and d not in out:
                out.append(d)
    if appdata:
        base = Path(appdata) / "MetaQuotes" / "Terminal"
        if base.is_dir():
            for d in base.iterdir():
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


_PORT_RX = re.compile(r"(?:127\.0\.0\.1|localhost|0\.0\.0\.0):(\d{2,5})(?:/mcp)?", re.I)
_AI_WORDS = ("mcp", "assistant", "aiagent", "ai_agent")


def scan_mt5_ai_config(dirs: list[Path]) -> dict:
    """Best-effort read of MT5 .ini files for MCP / AI Assistant keys. Returns what it recognised; the
    absence of hits proves nothing (the options may live in a binary file)."""
    hits: list[str] = []
    enabled: list[str] = []
    ports: set[int] = set()
    files = 0
    for d in dirs:
        for f in sorted(d.glob("*.ini")):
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
                hits.append(f"{f.name}: [{section}] {key}={val if 'key' not in key.lower() and 'token' not in key.lower() else '***'}")
                for m in _PORT_RX.finditer(val):
                    ports.add(int(m.group(1)))
                if ("enable" in key.lower() or "server" in key.lower()) and val.lower() in ("1", "true", "yes", "on"):
                    enabled.append(f"{f.name}: [{section}] {key}={val}")
    return {"files": files, "hits": hits, "enabled": enabled, "ports": sorted(ports)}


def port_listening(port: int, host: str = "127.0.0.1", timeout: float = 0.3) -> bool:
    with socket.socket() as s:
        s.settimeout(timeout)
        try:
            s.connect((host, port))
            return True
        except OSError:
            return False


def _ack_path(base: Path) -> Path:
    return base / MT5_AI_ACK


def write_mt5_ai_ack(base: Path, terminals: list[str]) -> Path:
    import time

    p = _ack_path(base)
    p.write_text(json.dumps({"checked_ms": int(time.time() * 1000), "terminals": sorted(set(terminals)),
                             "steps": MT5_AI_STEPS}, indent=1), encoding="utf-8")
    return p


def mt5_ai_checks(terminals: list[str], base: Path, dirs: list[Path], probe: Callable[[int], bool] = port_listening,
                  now_ms: int | None = None) -> list[Check]:
    import time

    scan = scan_mt5_ai_config(dirs)
    ports = dict(MCP_DEFAULT_PORTS)
    for p in scan["ports"]:
        ports.setdefault(p, "MCP address found in MT5 config")
    open_ports = [f"127.0.0.1:{p} ({what})" for p, what in sorted(ports.items()) if probe(p)]
    out: list[Check] = []
    fix = ("MT5 > Tools > Options > MCP: untick \"Enable internal server\" (and disable its endpoints), OK, restart MT5. "
           "Never connect an agent to MT5's terminal MCP: it can trade around this app's risk engine")
    if open_ports or scan["enabled"]:
        why = "; ".join(open_ports + scan["enabled"])
        out.append(Check("mt5-mcp-server", "FAIL", f"MT5's internal MCP server looks ON: {why}", fix))
    else:
        out.append(Check("mt5-mcp-server", "OK",
                         f"no MCP server listening on {', '.join(str(p) for p in sorted(ports))}"
                         f" ({scan['files']} MT5 config file(s) read; run again while MT5 is open to be sure)"))
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    ack = {}
    try:
        ack = json.loads(_ack_path(base).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    age_days = (now_ms - int(ack.get("checked_ms", 0))) / 86_400_000 if ack else None
    covered = set(ack.get("terminals", [])) >= set(t for t in terminals if t) if ack else False
    if ack and age_days is not None and age_days <= MT5_AI_ACK_DAYS and covered:
        out.append(Check("mt5-ai-trading", "OK", f"manual check confirmed {age_days:.0f} day(s) ago for {len(ack['terminals'])} terminal(s)"))
    else:
        why = ("not confirmed yet" if not ack else
               "a terminal was added since the last confirmation" if not covered else
               f"last confirmed {age_days:.0f} days ago (MT5 updates may change it)")
        out.append(Check("mt5-ai-trading", "WARN", f"MANUAL CHECK: MT5 AI Assistant trading and MCP server, {why}",
                         MT5_AI_STEPS))
    return out


def _mt5_ai() -> list[Check]:
    if sys.platform != "win32":
        return [Check("mt5-ai", "OK", "not Windows: no MT5 here (on the PC, doctor checks MT5's AI/MCP trading path)")]
    base = data_dir()
    try:
        s = load_settings(settings_path(base))
        terms = [a.terminal_path for a in s.accounts if a.platform == "mt5"]
    except Exception:  # noqa: BLE001
        terms = []
    return mt5_ai_checks(terms, base, mt5_config_dirs(terms, os.environ.get("APPDATA")))


# ----- disk encryption of the data folder (docs/PRODUCT_GAP_RESEARCH.md gap 17) -----------------------------
# terminal.db (journal, AI audit, risk state) is plain SQLite; instead of SQLCipher the drive should be
# encrypted. Read-only: Get-BitLockerVolume (locale-neutral JSON numbers) first, manage-bde -status as fallback.
# Both usually need an elevated prompt; doctor never asks for elevation. Anything it can't read for sure (no
# admin, localized text, unknown answer, tool missing, timeout) is INFO, never WARN; WARN only when Windows
# says plainly that the drive is not encrypted. Nothing here changes BitLocker.
BITLOCKER_FIX = ("Encrypt the drive that holds the data folder: Windows Pro: Settings > Privacy & security > Device "
                 "encryption, or Control Panel > BitLocker Drive Encryption > Turn on BitLocker (save the recovery key "
                 "outside this PC). Windows Home has no BitLocker: turn on Device Encryption there (Settings > Privacy & "
                 "security > Device encryption; needs a Microsoft account and a supported PC)")
BITLOCKER_ADMIN = ("couldn't check (needs an administrator prompt): run as admin to see, e.g. an elevated PowerShell: "
                   "manage-bde -status {drive}")
_DRIVE_RX = re.compile(r"^[A-Z]:$")
# Win32_EncryptableVolume / BitLockerVolume enums
_PS_VOLUME = {0: "FullyDecrypted", 1: "FullyEncrypted", 2: "EncryptionInProgress", 3: "DecryptionInProgress",
              4: "EncryptionPaused", 5: "DecryptionPaused"}
_PS_PROTECTION = {0: "Off", 1: "On", 2: "Unknown"}
_DENIED_RX = re.compile(r"access is denied|was denied|administrative rights|0x80070005|requires elevation", re.I)


def data_drive(path: str) -> str:
    """The drive letter ("C:") of a Windows path, or "" for UNC shares and paths without a drive."""
    from pathlib import PureWindowsPath

    p = PureWindowsPath(str(path))
    d = p.drive.upper()
    return d if _DRIVE_RX.match(d) else ""


def _bitlocker_state(volume: str, protection: str, pct: float | None, drive: str) -> Check:
    v, pr = volume.replace(" ", "").lower(), protection.replace(" ", "").lower()
    if v == "fullyencrypted":
        if pr in ("on", "protectionon"):
            return Check("bitlocker", "OK", f"data drive {drive} is encrypted (BitLocker / Device Encryption on)")
        return Check("bitlocker", "WARN", f"data drive {drive} is encrypted but protection is suspended (Protection Off): "
                     "the key is readable, so the data is not protected", f"Resume it: elevated PowerShell "
                     f"Resume-BitLocker -MountPoint {drive}, or Control Panel > BitLocker > Resume protection")
    if v == "fullydecrypted":
        return Check("bitlocker", "WARN", f"data drive {drive} is not encrypted: journal, AI audit and settings sit on "
                     "it in plain files", BITLOCKER_FIX)
    if v in ("encryptioninprogress", "encryptionpaused"):
        done = f" ({pct:.0f}% done)" if pct is not None else ""
        return Check("bitlocker", "INFO", f"data drive {drive}: encryption {'paused' if 'paused' in v else 'in progress'}{done}")
    if v in ("decryptioninprogress", "decryptionpaused"):
        return Check("bitlocker", "WARN", f"data drive {drive} is being decrypted", BITLOCKER_FIX)
    return Check("bitlocker", "INFO", f"data drive {drive}: couldn't read the encryption state ({volume or 'no answer'})")


def _parse_ps(out: str, drive: str) -> Check | None:
    try:
        d = json.loads(out.strip() or "null")
    except ValueError:
        return None
    if isinstance(d, list):
        d = d[0] if d else None
    if not isinstance(d, dict) or "VolumeStatus" not in d:
        return None
    vol, prot, pct = d.get("VolumeStatus"), d.get("ProtectionStatus"), d.get("EncryptionPercentage")
    vol = _PS_VOLUME.get(vol, str(vol)) if isinstance(vol, int) else str(vol or "")
    prot = _PS_PROTECTION.get(prot, str(prot)) if isinstance(prot, int) else str(prot or "")
    return _bitlocker_state(vol, prot, float(pct) if isinstance(pct, (int, float)) else None, drive)


def _parse_bde(out: str, drive: str) -> Check | None:
    """English manage-bde -status output only; other languages return None (INFO upstream)."""
    conv = re.search(r"^\s*Conversion Status:\s*(.+?)\s*$", out, re.M)
    prot = re.search(r"^\s*Protection Status:\s*(.+?)\s*$", out, re.M)
    if not conv:
        return None
    pct_m = re.search(r"^\s*Percentage Encrypted:\s*([\d.]+)\s*%", out, re.M)
    vol = {"fully encrypted": "FullyEncrypted", "fully decrypted": "FullyDecrypted",
           "encryption in progress": "EncryptionInProgress", "decryption in progress": "DecryptionInProgress",
           "encryption paused": "EncryptionPaused", "decryption paused": "DecryptionPaused"}.get(conv.group(1).lower(),
                                                                                                    conv.group(1))
    p = (prot.group(1) if prot else "").lower()
    p = "On" if "protection on" in p else "Off" if "protection off" in p else p
    return _bitlocker_state(vol, p, float(pct_m.group(1)) if pct_m else None, drive)


def bitlocker_check(path: str, run: Callable[..., "object"] | None = None, platform: str | None = None) -> Check:
    platform = platform or sys.platform
    if platform != "win32":
        return Check("bitlocker", "SKIP", "not Windows: the disk encryption check runs on the PC")
    drive = data_drive(path)
    if not drive:
        return Check("bitlocker", "INFO", f"data folder {path} is not on a local drive letter; encryption not checked")
    import subprocess

    run = run or subprocess.run
    kw: dict = {"capture_output": True, "text": True, "timeout": 20, "check": False}
    if platform == "win32" and hasattr(subprocess, "CREATE_NO_WINDOW"):
        kw["creationflags"] = subprocess.CREATE_NO_WINDOW
    denied = False
    ps = ["powershell", "-NoProfile", "-NonInteractive", "-Command",
          f"Get-BitLockerVolume -MountPoint '{drive}' -ErrorAction Stop | "
          "Select-Object ProtectionStatus,VolumeStatus,EncryptionPercentage | ConvertTo-Json -Compress"]
    for args, parse in ((ps, _parse_ps), (["manage-bde", "-status", drive], _parse_bde)):
        try:
            r = run(args, **kw)
        except (OSError, ValueError, subprocess.SubprocessError):
            continue
        out, err = str(getattr(r, "stdout", "") or ""), str(getattr(r, "stderr", "") or "")
        if _DENIED_RX.search(out + "\n" + err):
            denied = True
            continue
        got = parse(out, drive)
        if got is not None:
            return got
    if denied:
        return Check("bitlocker", "INFO", f"data drive {drive}: " + BITLOCKER_ADMIN.format(drive=drive))
    return Check("bitlocker", "INFO", f"data drive {drive}: couldn't check the encryption state (no admin rights, a "
                 "localized Windows or no BitLocker tools); run as admin to see: manage-bde -status " + drive)


def disk_space_check(path, usage=shutil.disk_usage) -> Check:
    """F4: free space on the data drive. WARN < 5 GiB, FAIL < 2 GiB (recording/backfill refused there)."""
    from . import diskguard as dg

    st = dg.disk_status(path, usage)
    free = st["free_bytes"]
    fix = ("Free space on this drive, or move the data folder / order-flow recordings to a drive with room "
           "(e.g. D:). Recording and history downloads stop below 2 GiB free; orders are never blocked")
    if st["level"] == "critical":
        return Check("disk-space", "FAIL",
                     f"only {dg.gib(free)} free where the data folder lives: recording/backfill are refused "
                     "and a full disk would break journal writes mid-trading; orders are never blocked", fix)
    if st["level"] == "warn":
        return Check("disk-space", "WARN", f"{dg.gib(free)} free where the data folder lives (warn below 5 GiB)", fix)
    if st["level"] == "unknown":
        return Check("disk-space", "INFO", "couldn't read free space for the data drive")
    return Check("disk-space", "OK", f"{dg.gib(free)} free where the data folder lives")


def _disk_space() -> Check:
    try:
        return disk_space_check(data_dir())
    except Exception as e:  # noqa: BLE001 - a health check must never crash doctor
        return Check("disk-space", "INFO", f"couldn't check free space: {e}")


def _bitlocker() -> Check:
    try:
        return bitlocker_check(str(data_dir()))
    except Exception as e:  # noqa: BLE001 - a health check must never crash doctor
        return Check("bitlocker", "INFO", f"couldn't check disk encryption: {e}")


def run() -> list[Check]:
    checks: list[Check] = [_py(), _build()]
    checks += _packages()
    checks.append(_keyring())
    checks += _settings()
    try:
        s = load_settings(settings_path(data_dir()))
        checks.append(_port(s.engine_port))
    except Exception:  # noqa: BLE001
        pass
    checks += _tools()
    checks += _mt5_ai()
    checks.append(_disk_space())
    checks.append(_bitlocker())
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
    ap.add_argument("--ack-mt5-ai", action="store_true",
                    help="record that Junait turned off MT5's internal MCP server and AI Assistant trading")
    a = ap.parse_args(argv)
    if a.data_dir:
        os.environ["TT_DATA_DIR"] = a.data_dir
    if a.ack_mt5_ai:
        base = data_dir()
        try:
            terms = [x.terminal_path for x in load_settings(settings_path(base)).accounts if x.platform == "mt5"]
        except Exception:  # noqa: BLE001
            terms = []
        print(f"recorded: {write_mt5_ai_ack(base, terms)} ({len(terms)} MT5 terminal(s)). Steps confirmed: {MT5_AI_STEPS}")
        return 0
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
