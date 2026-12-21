"""Start the engine: python -m tt_engine [--port N] [--data-dir PATH]

Prints one JSON line {"port": ..., "token": ...} to stdout, which the desktop app reads.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import secrets
import socket
import sys
from pathlib import Path

import uvicorn

from .config import data_dir, load_settings, settings_path
from .db import Store
from .engine import Engine
from .server import create_app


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
    logging.basicConfig(filename=str(base / "engine.log"), level=logging.INFO,
                        format="%(asctime)s %(levelname)s %(name)s %(message)s")
    sfile = settings_path(base)
    settings = load_settings(sfile)
    store = Store(base / "terminal.db")
    engine = Engine(settings, store)
    token = args.token or secrets.token_urlsafe(32)
    port = args.port or settings.engine_port or free_port()
    app = create_app(engine, token, settings_file=sfile)
    sys.stdout.write(json.dumps({"port": port, "token": token, "data_dir": str(base)}) + "\n")
    sys.stdout.flush()
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning", ws_ping_interval=20)


if __name__ == "__main__":
    main()
