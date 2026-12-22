"""One worker process per account.

The MetaTrader5 package binds one terminal per Python process, so every MT5 account runs its
adapter in a child process. The engine talks to it through a pipe (request id, method, args).
If the child dies or stops answering, the worker restarts it; the account shows red until then.
A heavy backtest or an AI call in the engine can never delay another account's orders.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import functools
import multiprocessing as mp
import threading
import time
import traceback
from typing import Any, Optional

from .base import BrokerAdapter, BrokerError

KEYRING_SERVICE = "TradingTerminal"


def build_adapter(spec: dict[str, Any]) -> BrokerAdapter:
    kind = spec["platform"]
    if kind == "sim":
        from .sim import SimBroker
        return SimBroker(**spec.get("options", {}))
    if kind == "mt5":
        from .mt5 import MT5Broker
        opts = dict(spec.get("options", {}))
        ref = opts.pop("credential_ref", "")
        password = None
        if ref:
            try:
                import keyring  # Windows Credential Manager backend on Windows
                password = keyring.get_password(KEYRING_SERVICE, ref)
            except Exception:  # pragma: no cover - backend specific
                password = None
        return MT5Broker(password=password, **opts)
    if kind == "exness_api":
        from .. import secrets
        from ..config import data_dir
        from .exness_api import ExnessApiBroker, parse_credentials
        opts = dict(spec.get("options", {}))
        ref = opts.pop("credential_ref", "")
        if ref != f"exness_api:{opts.get('terminal_account_id', '')}":
            raise BrokerError("Exness API credentials must be stored under exness_api:<account id>")
        opts.pop("terminal_account_id", None)
        api_key, private_key = parse_credentials(secrets.get_secret(ref))  # OS credential store only
        tags = data_dir() / f"exness_api_tags_{opts['account_id']}.json"
        return ExnessApiBroker(api_key=api_key, private_key=private_key, tag_store_path=tags, **opts)
    raise BrokerError(f"platform {kind} is not supported yet")


def _child_main(conn: Any, spec: dict[str, Any]) -> None:  # runs in the child process
    adapter: Optional[BrokerAdapter] = None
    try:
        adapter = build_adapter(spec)
        info = adapter.connect()
        conn.send(("__ready__", True, info))
    except Exception as e:  # noqa: BLE001
        conn.send(("__ready__", False, f"{type(e).__name__}: {e}"))
        return
    while True:
        try:
            msg = conn.recv()
        except (EOFError, OSError):
            break
        req_id, method, args, kwargs = msg
        if method == "__stop__":
            break
        try:
            result = getattr(adapter, method)(*args, **kwargs)
            conn.send((req_id, True, result))
        except Exception as e:  # noqa: BLE001
            conn.send((req_id, False, f"{type(e).__name__}: {e}\n{traceback.format_exc(limit=3)}"))
    try:
        adapter.shutdown()
    except Exception:  # noqa: BLE001
        pass


class WorkerDown(BrokerError):
    pass


class ProcessWorker:
    """Runs a broker adapter in a child process and calls it over a pipe."""

    def __init__(self, spec: dict[str, Any], call_timeout_s: float = 15.0, start_timeout_s: float = 90.0) -> None:
        self.spec = spec
        self.call_timeout_s = call_timeout_s
        self.start_timeout_s = start_timeout_s
        self._ctx = mp.get_context("spawn")
        self._proc: Optional[Any] = None
        self._conn: Optional[Any] = None
        self._lock = threading.Lock()
        self._exec = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="tt-broker")
        self._seq = 0
        self.healthy = False
        self.last_error = ""
        self.info: Any = None

    def start(self) -> Any:
        parent, child = self._ctx.Pipe()
        self._proc = self._ctx.Process(target=_child_main, args=(child, self.spec), daemon=True)
        self._proc.start()
        self._conn = parent
        if not parent.poll(self.start_timeout_s):
            self.stop()
            self.last_error = "worker did not start in time"
            raise WorkerDown(self.last_error)
        tag, ok, payload = parent.recv()
        if not ok:
            self.healthy = False
            self.last_error = str(payload)
            self.stop()
            raise WorkerDown(self.last_error)
        self.healthy = True
        self.info = payload
        return payload

    def stop(self) -> None:
        try:
            if self._conn is not None:
                self._conn.send((0, "__stop__", (), {}))
        except Exception:  # noqa: BLE001
            pass
        if self._proc is not None:
            self._proc.join(timeout=3)
            if self._proc.is_alive():
                self._proc.terminate()
        self._proc = None
        self._conn = None
        self.healthy = False

    def alive(self) -> bool:
        return bool(self._proc is not None and self._proc.is_alive())

    def call(self, method: str, *args: Any, **kwargs: Any) -> Any:
        with self._lock:
            if not self.alive() or self._conn is None:
                self.healthy = False
                raise WorkerDown("account worker is not running")
            self._seq += 1
            rid = self._seq
            self._conn.send((rid, method, args, kwargs))
            deadline = time.monotonic() + self.call_timeout_s
            while True:
                left = deadline - time.monotonic()
                if left <= 0 or not self._conn.poll(left):
                    self.healthy = False
                    self.last_error = f"{method} timed out"
                    # a stuck terminal: restart cleanly next time; never resend an order blindly
                    self.stop()
                    raise WorkerDown(self.last_error)
                got_id, ok, payload = self._conn.recv()
                if got_id == rid:
                    break
            if not ok:
                raise BrokerError(str(payload))
            self.healthy = True
            return payload

    async def acall(self, method: str, *args: Any, **kwargs: Any) -> Any:
        # each terminal has its own thread: its calls are serial anyway (one pipe), and a busy
        # default thread pool (backtests, other accounts) can never delay this account's orders
        return await asyncio.get_running_loop().run_in_executor(
            self._exec, functools.partial(self.call, method, *args, **kwargs))


class InProcessWorker:
    """Same interface, adapter in this process. Used for the simulator and tests."""

    def __init__(self, adapter: BrokerAdapter) -> None:
        self.adapter = adapter
        self.healthy = False
        self.last_error = ""
        self.info: Any = None
        self._lock = threading.Lock()

    def start(self) -> Any:
        self.info = self.adapter.connect()
        self.healthy = True
        return self.info

    def stop(self) -> None:
        self.healthy = False

    def alive(self) -> bool:
        return self.healthy

    def call(self, method: str, *args: Any, **kwargs: Any) -> Any:
        with self._lock:
            return getattr(self.adapter, method)(*args, **kwargs)

    async def acall(self, method: str, *args: Any, **kwargs: Any) -> Any:
        return self.call(method, *args, **kwargs)
