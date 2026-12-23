"""One worker process per account.

The MetaTrader5 package binds one terminal per Python process, so every MT5 account runs its
adapter in a child process. The engine talks to it through a pipe (request id, method, args).
If the child dies or stops answering, the worker restarts it; the account shows red until then.
A heavy backtest or an AI call in the engine can never delay another account's orders.
"""
from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import multiprocessing as mp
import threading
import time
import traceback
from typing import Any, Optional

from .base import BrokerAdapter, BrokerError

KEYRING_SERVICE = "TradingTerminal"

log = logging.getLogger(__name__)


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


class WorkerQueueFull(BrokerError):
    """The bounded per-account queue was full; the call was NOT executed (never sent)."""


class WorkerQueueTimeout(BrokerError):
    """The call waited too long in the queue and was dropped before it started; NOT executed.

    Distinct from an execution timeout, where the broker may already have acted and the
    outcome is unknown: a queue timeout is safe to retry because nothing was sent.
    """


# Priority lanes on the one serial pipe per account (MT5 is serial per terminal, so
# this is scheduling, not parallelism). Permanent chart-hang fix (2026-12-22 night):
# chart bars used to share the normal lane FIFO with 45 watchlist tick polls, the
# 30s screener burst (45 x daily bars) and account refresh, so a symbol switch
# (USOIL 1m+15m) hung blank while watchlist/equity stayed live.
#   0 trade            -- orders jump everything, always
#   1 chart            -- bars for a visible chart (engine.bars default)
#   2 account refresh  -- account_info/positions/pending/instrument (guard reads)
#   3 tick polls       -- watchlist + chart ticks (coalesced per symbol)
#   4 bulk             -- screener/alert/backtest bars (priority="bulk"), tick history
TRADE_METHODS = frozenset({"send", "modify_position", "close_position", "cancel_order"})
CHART_METHODS = frozenset({"bars"})
REFRESH_METHODS = frozenset({"account_info", "positions", "pending_orders", "instrument",
                             "deals", "history_deals", "symbols"})
BULK_METHODS = frozenset({"ticks", "quote_ticks"})
PRIORITY_NAMES = {"trade": 0, "chart": 1, "refresh": 2, "tick": 3, "bulk": 4}


def method_priority(method: str) -> int:
    if method in TRADE_METHODS:
        return 0
    if method in CHART_METHODS:
        return 1
    if method in REFRESH_METHODS:
        return 2
    if method == "tick":
        return 3
    if method in BULK_METHODS:
        return 4
    return 2


class _Job:
    __slots__ = ("method", "args", "kwargs", "priority", "seq", "enqueued_at", "deadline",
                 "state", "future", "coalesce_key")

    def __init__(self, method: str, args: tuple, kwargs: dict, seq: int, deadline: float,
                 priority: Optional[int] = None) -> None:
        self.method = method
        self.args = args
        self.kwargs = kwargs
        self.priority = method_priority(method) if priority is None else priority
        self.seq = seq
        self.enqueued_at = time.monotonic()
        self.deadline = deadline
        self.state = "queued"  # queued -> running -> done | cancelled (never ran)
        self.future: concurrent.futures.Future = concurrent.futures.Future()
        # queued tick requests for one symbol share a single broker call
        self.coalesce_key = None
        if method == "tick":
            symbol = args[0] if args else kwargs.get("symbol")
            if symbol is not None:
                self.coalesce_key = ("tick", symbol)


class _PriorityLane:
    """One dispatcher thread per account: calls still execute strictly one at a time
    (per-account process isolation and pipe order are unchanged), but queued trade
    calls are picked before queued polls/ticks/history. The queue is bounded; a call
    that cannot start in time fails honestly as not-executed instead of running stale.
    """

    def __init__(self, execute: Any, *, max_pending: int = 128, queue_timeout_s: float = 15.0,
                 tick_queue_timeout_s: float = 5.0, aging_s: float = 5.0) -> None:
        self._execute = execute
        self.max_pending = max(1, max_pending)
        self.queue_timeout_s = queue_timeout_s
        self.tick_queue_timeout_s = min(queue_timeout_s, tick_queue_timeout_s)
        self.aging_s = aging_s
        self._cond = threading.Condition()
        self._queue: list[_Job] = []
        self._seq = 0
        self._accepting = False
        self._thread: Optional[threading.Thread] = None
        self.last_queue_wait_ms: Optional[float] = None
        self.last_trade_queue_wait_ms: Optional[float] = None

    # ----- lifecycle ---------------------------------------------------------------
    def resume(self) -> None:
        with self._cond:
            self._accepting = True
            if self._thread is None or not self._thread.is_alive():
                self._thread = threading.Thread(target=self._dispatch, name="tt-broker-lane", daemon=True)
                self._thread.start()
            self._cond.notify_all()

    def suspend(self, reason: str = "account worker stopped") -> None:
        """Fail every queued call as not-executed; a running call is left to finish/time out."""
        with self._cond:
            self._accepting = False
            queued, self._queue = self._queue, []
            for job in queued:
                job.state = "cancelled"
                job.future.set_exception(
                    WorkerDown(f"{reason} before {job.method} ran; not executed"))
            self._cond.notify_all()

    def queued_count(self) -> int:
        with self._cond:
            return len(self._queue)

    # ----- submission --------------------------------------------------------------
    def submit(self, method: str, args: tuple, kwargs: dict,
               priority: Optional[int] = None) -> _Job:
        timeout = (self.tick_queue_timeout_s if method == "tick"
                   else max(self.queue_timeout_s, 60.0) if method == "bars"  # MT5 history sync can be slow first time
                   else self.queue_timeout_s)
        with self._cond:
            if not self._accepting:
                raise WorkerDown(f"account worker is not running; {method} not executed")
            if method == "tick":
                symbol = args[0] if args else kwargs.get("symbol")
                for job in self._queue:
                    if job.coalesce_key == ("tick", symbol):
                        return job  # coalesce: share the queued tick call for this symbol
            if len(self._queue) >= self.max_pending:
                self._make_room(method, priority)  # trade/chart may evict queued lower work
            self._seq += 1
            job = _Job(method, args, kwargs, self._seq, time.monotonic() + timeout, priority)
            self._queue.append(job)
            self._cond.notify_all()
            return job

    def _make_room(self, method: str, priority: Optional[int] = None) -> None:
        """Caller holds the condition and the queue is full."""
        prio = method_priority(method) if priority is None else priority
        if prio <= 1:
            # trade evicts anything lower; chart bars evict tick/bulk, never refresh
            floor = prio if prio == 0 else 2
            evictable = [j for j in self._queue if j.priority > floor]
            if evictable:
                # oldest of the lowest lane goes; it fails honestly, never runs late
                victim = max(evictable, key=lambda j: (j.priority, -j.seq))
                self._queue.remove(victim)
                victim.state = "cancelled"
                victim.future.set_exception(WorkerQueueFull(
                    f"account queue full: queued {victim.method} dropped for a {method} call; not executed"))
                return
        raise WorkerQueueFull(
            f"account queue full ({self.max_pending} pending); {method} not executed")

    def expire(self, job: _Job) -> bool:
        """Drop a still-queued job past its queue deadline. False if it already started
        (then the execution timeout, not this, decides the outcome)."""
        with self._cond:
            if job.state != "queued" or job not in self._queue:
                return False
            self._queue.remove(job)
            job.state = "cancelled"
            waited = time.monotonic() - job.enqueued_at
            job.future.set_exception(WorkerQueueTimeout(
                f"{job.method} waited {waited:.1f}s in the account queue and was dropped; not executed"))
            return True

    # ----- dispatch ------------------------------------------------------------------
    def _effective_priority(self, job: _Job, now: float) -> int:
        # tick/bulk work ages up so it cannot starve forever, but never into the
        # chart or trade lanes: a stale screener bar set must not delay a chart.
        if job.priority > 2 and now - job.enqueued_at >= self.aging_s:
            return max(2, job.priority - 1)
        return job.priority

    def _dispatch(self) -> None:
        while True:
            with self._cond:
                while not self._queue:
                    self._cond.wait()
                now = time.monotonic()
                job = min(self._queue, key=lambda j: (self._effective_priority(j, now), j.seq))
                self._queue.remove(job)
                if now >= job.deadline:
                    job.state = "cancelled"
                    job.future.set_exception(WorkerQueueTimeout(
                        f"{job.method} waited {now - job.enqueued_at:.1f}s in the account queue "
                        "and was dropped; not executed"))
                    continue
                job.state = "running"
                wait_ms = (now - job.enqueued_at) * 1000.0
                self.last_queue_wait_ms = wait_ms
                if job.priority == 0:
                    self.last_trade_queue_wait_ms = wait_ms
                    if wait_ms > 50.0:
                        log.warning("trade call %s waited %.0f ms in the account queue", job.method, wait_ms)
                    else:
                        log.debug("trade call %s queue-wait %.1f ms", job.method, wait_ms)
            try:
                result = self._execute(job.method, job.args, job.kwargs)
            except BaseException as e:  # noqa: BLE001 - delivered to the waiter as-is
                job.state = "done"
                job.future.set_exception(e)
            else:
                job.state = "done"
                job.future.set_result(result)


def _pop_priority(kwargs: dict) -> Optional[int]:
    """Internal scheduling hint (never sent to the broker): _priority="bulk" etc."""
    raw = kwargs.pop("_priority", None)
    if raw is None:
        return None
    if isinstance(raw, int):
        return raw
    return PRIORITY_NAMES.get(str(raw))


class _WorkerBase:
    """call/acall through the priority lane; subclasses provide _execute/start/stop/alive."""

    def __init__(self, *, max_pending: int = 128, queue_timeout_s: float = 15.0,
                 tick_queue_timeout_s: float = 5.0, aging_s: float = 5.0) -> None:
        self._lane = _PriorityLane(self._execute, max_pending=max_pending,
                                   queue_timeout_s=queue_timeout_s,
                                   tick_queue_timeout_s=tick_queue_timeout_s, aging_s=aging_s)
        self.healthy = False
        self.last_error = ""
        self.info: Any = None

    def _execute(self, method: str, args: tuple, kwargs: dict) -> Any:  # pragma: no cover
        raise NotImplementedError

    def queued_count(self) -> int:
        return self._lane.queued_count()

    @property
    def last_queue_wait_ms(self) -> Optional[float]:
        return self._lane.last_queue_wait_ms

    @property
    def last_trade_queue_wait_ms(self) -> Optional[float]:
        return self._lane.last_trade_queue_wait_ms

    def call(self, method: str, *args: Any, **kwargs: Any) -> Any:
        priority = _pop_priority(kwargs)
        job = self._lane.submit(method, args, kwargs, priority)
        try:
            return job.future.result(timeout=max(0.0, job.deadline - time.monotonic()))
        except concurrent.futures.TimeoutError:
            if self._lane.expire(job):
                return job.future.result()  # raises the honest queue-timeout
            return job.future.result()  # already running: execution timeout decides

    async def acall(self, method: str, *args: Any, **kwargs: Any) -> Any:
        # each terminal has its own lane thread: its calls are serial anyway (one pipe), and a
        # busy default thread pool (backtests, other accounts) can never delay this account's orders
        priority = _pop_priority(kwargs)
        job = self._lane.submit(method, args, kwargs, priority)
        loop = asyncio.get_running_loop()
        timer = loop.call_later(max(0.0, job.deadline - time.monotonic()), self._lane.expire, job)
        try:
            # shield: cancelling the awaiting task must not cancel a queued/running trade call
            return await asyncio.shield(asyncio.wrap_future(job.future))
        finally:
            timer.cancel()


class ProcessWorker(_WorkerBase):
    """Runs a broker adapter in a child process and calls it over a pipe."""

    def __init__(self, spec: dict[str, Any], call_timeout_s: float = 15.0, start_timeout_s: float = 90.0,
                 max_pending: int = 128, queue_timeout_s: Optional[float] = None) -> None:
        # queue wait defaults to the execution timeout: a trade call that has not even
        # started by then is dropped unsent rather than executed stale
        super().__init__(max_pending=max_pending,
                         queue_timeout_s=call_timeout_s if queue_timeout_s is None else queue_timeout_s)
        self.spec = spec
        self.call_timeout_s = call_timeout_s
        self.start_timeout_s = start_timeout_s
        self._ctx = mp.get_context("spawn")
        self._proc: Optional[Any] = None
        self._conn: Optional[Any] = None
        self._seq = 0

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
        self._lane.resume()
        return payload

    def stop(self) -> None:
        self._lane.suspend()  # queued calls fail as not-executed, never hang or run late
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

    def _execute(self, method: str, args: tuple, kwargs: dict) -> Any:
        # runs on the lane thread only: one pipe round-trip at a time, as before
        if not self.alive() or self._conn is None:
            self.healthy = False
            raise WorkerDown(f"account worker is not running; {method} not executed")
        self._seq += 1
        rid = self._seq
        self._conn.send((rid, method, args, kwargs))
        # MT5 first history sync can take >15s; killing the worker then made every
        # chart blank. Bars/tick-history get a longer execution budget; trade and
        # refresh keep the tight timeout so a stuck terminal is caught fast.
        exec_timeout = max(self.call_timeout_s, 45.0) if method in ("bars", "ticks", "quote_ticks") else self.call_timeout_s
        deadline = time.monotonic() + exec_timeout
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


class InProcessWorker(_WorkerBase):
    """Same interface, adapter in this process. Used for the simulator and tests."""

    def __init__(self, adapter: BrokerAdapter, max_pending: int = 128,
                 queue_timeout_s: float = 15.0, tick_queue_timeout_s: float = 5.0,
                 aging_s: float = 5.0) -> None:
        super().__init__(max_pending=max_pending, queue_timeout_s=queue_timeout_s,
                         tick_queue_timeout_s=tick_queue_timeout_s, aging_s=aging_s)
        self.adapter = adapter

    def start(self) -> Any:
        self.info = self.adapter.connect()
        self.healthy = True
        self._lane.resume()
        return self.info

    def stop(self) -> None:
        self._lane.suspend()
        self.healthy = False

    def alive(self) -> bool:
        return self.healthy

    def _execute(self, method: str, args: tuple, kwargs: dict) -> Any:
        return getattr(self.adapter, method)(*args, **kwargs)
