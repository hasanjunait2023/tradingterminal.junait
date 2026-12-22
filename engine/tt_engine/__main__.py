"""Start the engine: python -m tt_engine [--port N] [--data-dir PATH]

Prints one JSON line {"port": ..., "token": ...} to stdout, which the desktop app reads.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import re
import secrets
import socket
import sys
from logging.handlers import RotatingFileHandler
from pathlib import Path

import asyncio

import uvicorn

from . import backup
from .config import data_dir, load_settings, settings_path
from .db import Store
from .engine import Engine
from .server import create_app


LOG_BYTES = 10 * 1024 * 1024
LOG_FILES = 5


# Secrets that must never reach engine.log, whatever logs them (a library, an exception text, a traceback):
# Telegram bot tokens in API URLs, AI provider and Exness keys, bearer tokens, signed-request headers.
_SECRET_PATTERNS = [
    (re.compile(r"/bot\d{3,}:[A-Za-z0-9_-]{10,}"), "/bot[redacted]"),
    (re.compile(r"\b\d{6,}:AA[A-Za-z0-9_-]{20,}"), "[redacted-bot-token]"),
    (re.compile(r"\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{16,}"), "sk-[redacted]"),
    (re.compile(r"\bexnsk-[A-Za-z0-9_-]{6,}"), "exnsk-[redacted]"),
    (re.compile(r"\b(AIza[0-9A-Za-z_-]{20,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,})"), "[redacted-key]"),
    (re.compile(r"(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]{12,}"), r"\1 [redacted]"),
    (re.compile(r"(?i)((?:x-api-key|api[_-]?key|authorization|x-tt-token|x-tt-control|exn-sign|exn-data|password|secret|token)"
                r"[\"']?\s*[:=]\s*[\"']?)[^\s\"',}]{6,}"), r"\1[redacted]"),
]


def redact(text: str) -> str:
    for rx, sub in _SECRET_PATTERNS:
        text = rx.sub(sub, text)
    return text


class RedactingFormatter(logging.Formatter):
    """Formats as usual, then removes secrets from the whole line, exception text included."""

    def format(self, record: logging.LogRecord) -> str:
        return redact(super().format(record))


# libraries that log full request URLs at INFO (httpx: "HTTP Request: POST https://api.telegram.org/bot<token>/...")
QUIET_LOGGERS = ("httpx", "httpcore", "websockets", "urllib3", "hpack")


def setup_logging(base: Path) -> None:
    """engine.log rotates at 10 MB and keeps 5 old files (engine.log.1 .. .5), so weeks of running
    never fill the disk. Request-URL loggers are held at WARNING and every line is redacted, so a bot
    token or an API key never lands in the file."""
    handler = RotatingFileHandler(str(base / "engine.log"), maxBytes=LOG_BYTES, backupCount=LOG_FILES,
                                  encoding="utf-8", delay=True)
    handler.setFormatter(RedactingFormatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
    root = logging.getLogger()
    for h in list(root.handlers):
        if isinstance(h, logging.FileHandler):
            root.removeHandler(h)
    root.addHandler(handler)
    root.setLevel(logging.INFO)
    for name in QUIET_LOGGERS:
        logging.getLogger(name).setLevel(logging.WARNING)


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--data-dir", default="")
    ap.add_argument("--token", default="", help="for development only; normally random")
    args = ap.parse_args()
    if args.data_dir:
        os.environ["TT_DATA_DIR"] = args.data_dir
    base = data_dir()
    setup_logging(base)
    lock = backup.DataDirLock(base)
    if not lock.acquire(timeout_s=10.0):
        # another engine owns this data folder: two engines would trade the same accounts twice
        msg = f"another engine is already running on {base} (close the other app window or engine first)"
        logging.getLogger(__name__).error(msg)
        sys.stdout.write(json.dumps({"error": msg}) + "\n")
        sys.stdout.flush()
        raise SystemExit(3)
    sfile = settings_path(base)
    settings = load_settings(sfile)
    db_file = base / "terminal.db"
    backup.snapshot_before_migration(db_file, sfile, backup.backups_root(base))  # an update may add columns
    store = Store(db_file)
    backup.mark_schema(store)
    engine = Engine(settings, store)
    token = args.token or secrets.token_urlsafe(32)
    port = args.port or settings.engine_port or free_port()
    app = create_app(engine, token, settings_file=sfile)
    # control: only for the Electron main process (graceful Quit), never handed to the windows (account_runtime.py)
    control = secrets.token_urlsafe(32)
    sys.stdout.write(json.dumps({"port": port, "token": token, "control": control, "data_dir": str(base)}) + "\n")
    sys.stdout.flush()
    servers = [uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", ws_ping_interval=20))]
    if settings.remote.enabled:
        from . import remote, secrets as sec
        static = Path(__file__).resolve().parents[2] / "desktop" / "dist"
        gw = remote.Gateway(app, token, store, lambda: engine.settings, sec.get_secret, engine.emit, static)
        # 127.0.0.1 only: Tailscale Serve publishes it inside Junait's tailnet (docs/REMOTE.md)
        servers.append(uvicorn.Server(uvicorn.Config(gw, host="127.0.0.1", port=settings.remote.port, log_level="warning",
                                                     lifespan="off", ws_ping_interval=20, proxy_headers=False)))
        logging.getLogger(__name__).info("remote gateway on 127.0.0.1:%s", settings.remote.port)

    # the desktop app's Quit asks for a graceful stop (POST /engine/shutdown): every server exits, the lifespan
    # runs engine.stop(). Windows has no SIGTERM for a child process, so this is the clean path there.
    app.state.tt_shutdown = lambda: [setattr(s, "should_exit", True) for s in servers]
    app.state.tt_control = control

    async def serve_all() -> None:
        await asyncio.gather(*(s.serve() for s in servers))

    try:
        asyncio.run(serve_all())
    except KeyboardInterrupt:
        pass  # Ctrl+C: uvicorn has already shut down gracefully and re-raised the signal; no traceback
    finally:
        lock.release()


if __name__ == "__main__":
    main()
