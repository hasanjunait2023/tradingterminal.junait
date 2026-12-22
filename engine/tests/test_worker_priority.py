"""F2: per-account worker priority lane.

A fake broker whose first call blocks lets us queue calls behind it and prove the
execution order: trade calls (send/modify/close/cancel) jump ahead of polls, ticks
and history; queued ticks for one symbol coalesce; the queue is bounded and a call
that never starts fails honestly as not-executed instead of hanging or vanishing.
"""
import asyncio
import threading
import time

import pytest

from tt_engine.brokers.worker import (
    InProcessWorker,
    WorkerQueueFull,
    WorkerDown,
    WorkerQueueTimeout,
    method_priority,
)


class FakeBroker:
    """Records execution order; the first call blocks until released."""

    def __init__(self):
        self.order: list[str] = []
        self.tick_calls: list[str] = []
        self.started = threading.Event()
        self.release = threading.Event()
        self._blocked_once = False
        self._lock = threading.Lock()

    def connect(self):
        return "info"

    def _run(self, name):
        with self._lock:
            self.order.append(name)
            block = not self._blocked_once
            self._blocked_once = True
        if block:
            self.started.set()
            assert self.release.wait(timeout=10), "test never released the blocker"
        return name

    def account_info(self):
        return self._run("account_info")

    def positions(self):
        return self._run("positions")

    def bars(self, *a):
        return self._run("bars")

    def tick(self, symbol):
        with self._lock:
            self.tick_calls.append(symbol)
        return self._run(f"tick:{symbol}")

    def send(self, order):
        return self._run("send")

    def modify_position(self, *a):
        return self._run("modify_position")

    def close_position(self, *a):
        return self._run("close_position")

    def cancel_order(self, *a):
        return self._run("cancel_order")


def _call_in_thread(worker, method, *args):
    box: dict = {}

    def run():
        try:
            box["result"] = worker.call(method, *args)
        except BaseException as e:  # noqa: BLE001 - asserted in the test body
            box["error"] = e

    t = threading.Thread(target=run, daemon=True)
    t.start()
    return t, box


def _wait_queued(worker, n):
    deadline = time.monotonic() + 5
    while worker.queued_count() < n:
        assert time.monotonic() < deadline, f"only {worker.queued_count()} queued, wanted {n}"
        time.sleep(0.005)


def test_trade_methods_outrank_poll_tick_and_history():
    assert method_priority("send") < method_priority("account_info")
    assert method_priority("modify_position") < method_priority("tick")
    assert method_priority("close_position") < method_priority("bars")
    assert method_priority("cancel_order") < method_priority("positions")
    # chart-hang permanent fix: visible-chart bars beat refresh, ticks and bulk
    assert method_priority("bars") < method_priority("account_info")
    assert method_priority("account_info") < method_priority("tick")
    assert method_priority("tick") < method_priority("ticks")


def test_order_jumps_queued_poll_tick_and_history():
    fake = FakeBroker()
    w = InProcessWorker(fake)
    w.start()
    try:
        blocker, _ = _call_in_thread(w, "account_info")  # occupies the lane
        assert fake.started.wait(timeout=5)
        queued = [
            _call_in_thread(w, "positions"),
            _call_in_thread(w, "tick", "XAUUSD"),
            _call_in_thread(w, "bars", "XAUUSD", "1", None, None, 5000),
            _call_in_thread(w, "send", object()),
            _call_in_thread(w, "close_position", 1),
        ]
        _wait_queued(w, 5)
        fake.release.set()
        blocker.join(timeout=5)
        for t, box in queued:
            t.join(timeout=5)
            assert "error" not in box, box
        # trades first, then chart bars, then refresh, then tick polls
        assert fake.order == ["account_info", "send", "close_position",
                              "bars", "positions", "tick:XAUUSD"]
        assert w.last_trade_queue_wait_ms is not None and w.last_trade_queue_wait_ms >= 0
    finally:
        fake.release.set()
        w.stop()


def test_queued_ticks_for_one_symbol_coalesce():
    fake = FakeBroker()
    w = InProcessWorker(fake)
    w.start()
    try:
        blocker, _ = _call_in_thread(w, "account_info")
        assert fake.started.wait(timeout=5)
        t1, b1 = _call_in_thread(w, "tick", "XAUUSD")
        _wait_queued(w, 1)
        t2, b2 = _call_in_thread(w, "tick", "XAUUSD")  # same symbol: shares t1's call
        t3, b3 = _call_in_thread(w, "tick", "EURUSD")  # other symbol: its own call
        _wait_queued(w, 2)  # coalesced tick does not add a queue slot
        fake.release.set()
        for t in (blocker, t1, t2, t3):
            t.join(timeout=5)
        assert b1["result"] == b2["result"] == "tick:XAUUSD"
        assert b3["result"] == "tick:EURUSD"
        assert fake.tick_calls == ["XAUUSD", "EURUSD"]  # XAUUSD fetched once
    finally:
        fake.release.set()
        w.stop()


def test_bounded_queue_rejects_bulk_but_trade_evicts_it():
    fake = FakeBroker()
    w = InProcessWorker(fake, max_pending=2)
    w.start()
    try:
        blocker, _ = _call_in_thread(w, "account_info")
        assert fake.started.wait(timeout=5)
        bars_t, bars_box = _call_in_thread(w, "bars", "XAUUSD", "1", None, None, 5000)
        pos_t, pos_box = _call_in_thread(w, "positions")
        _wait_queued(w, 2)
        # full: another bulk call is refused at once, honestly, and never runs
        with pytest.raises(WorkerQueueFull):
            w.call("bars", "EURUSD", "1", None, None, 5000)
        # a trade call still gets in by evicting the oldest lowest-priority queued call
        send_t, send_box = _call_in_thread(w, "send", object())
        _wait_queued(w, 2)
        fake.release.set()
        for t in (blocker, bars_t, pos_t, send_t):
            t.join(timeout=5)
        # trade evicts the refresh call, never the visible-chart bars
        assert isinstance(pos_box.get("error"), WorkerQueueFull)
        assert "not executed" in str(pos_box["error"])
        assert send_box["result"] == "send"
        assert bars_box["result"] == "bars"
        assert fake.order == ["account_info", "send", "bars"]
    finally:
        fake.release.set()
        w.stop()


def test_queued_call_times_out_honestly_and_never_runs():
    fake = FakeBroker()
    w = InProcessWorker(fake, queue_timeout_s=0.2)
    w.start()
    try:
        blocker, _ = _call_in_thread(w, "account_info")
        assert fake.started.wait(timeout=5)
        t, box = _call_in_thread(w, "tick", "XAUUSD")
        t.join(timeout=5)  # wakes on the queue timeout, not when the lane frees
        assert isinstance(box.get("error"), WorkerQueueTimeout)
        assert "not executed" in str(box["error"])
        fake.release.set()
        blocker.join(timeout=5)
        time.sleep(0.1)
        assert fake.tick_calls == []  # the stale tick was dropped, not run late
    finally:
        fake.release.set()
        w.stop()


def test_bulk_call_ages_so_polls_cannot_starve_it_forever():
    fake = FakeBroker()
    w = InProcessWorker(fake, aging_s=0.05)
    w.start()
    try:
        blocker, _ = _call_in_thread(w, "account_info")
        assert fake.started.wait(timeout=5)
        bars_t, _ = _call_in_thread(w, "bars", "XAUUSD", "1", None, None, 5000)
        _wait_queued(w, 1)
        time.sleep(0.12)  # bars ages up to the normal lane
        pos_t, _ = _call_in_thread(w, "positions")
        send_t, _ = _call_in_thread(w, "send", object())
        _wait_queued(w, 3)
        fake.release.set()
        for t in (blocker, bars_t, pos_t, send_t):
            t.join(timeout=5)
        # trade first, chart bars next, refresh last
        assert fake.order == ["account_info", "send", "bars", "positions"]
    finally:
        fake.release.set()
        w.stop()


def test_async_calls_use_the_same_lane():
    fake = FakeBroker()
    fake.release.set()  # nothing blocks; just prove acall round-trips through the lane
    w = InProcessWorker(fake)
    w.start()
    try:
        async def go():
            assert await w.acall("tick", "XAUUSD") == "tick:XAUUSD"
            assert await w.acall("send", object()) == "send"

        asyncio.run(go())
        assert fake.order == ["tick:XAUUSD", "send"]
    finally:
        w.stop()


def test_stop_fails_queued_calls_as_not_executed():
    fake = FakeBroker()
    w = InProcessWorker(fake)
    w.start()
    blocker, _ = _call_in_thread(w, "account_info")
    assert fake.started.wait(timeout=5)
    t, box = _call_in_thread(w, "send", object())
    _wait_queued(w, 1)
    w.stop()
    t.join(timeout=5)
    assert "not executed" in str(box.get("error"))
    fake.release.set()
    blocker.join(timeout=5)


def test_process_worker_timeout_fails_queued_trade_unsent():
    """Pipe-level: a stuck call times out and stops the worker; the trade call queued
    behind it must fail as not-executed and never reach the pipe (no blind resend)."""
    from tt_engine.brokers.worker import ProcessWorker, WorkerDown

    sent = []

    class FakeConn:
        def send(self, msg):
            sent.append(msg)

        def poll(self, timeout):
            time.sleep(min(timeout, 0.3))
            return False  # terminal never answers

    class FakeProc:
        def __init__(self):
            self.terminated = False

        def is_alive(self):
            return not self.terminated

        def join(self, timeout=None):
            pass

        def terminate(self):
            self.terminated = True

    w = ProcessWorker({"platform": "sim", "options": {}}, call_timeout_s=0.2)
    w._conn, w._proc = FakeConn(), FakeProc()
    w._lane.resume()
    blocker, blocker_box = _call_in_thread(w, "positions")
    deadline = time.monotonic() + 5
    while not sent and time.monotonic() < deadline:
        time.sleep(0.005)
    send_t, send_box = _call_in_thread(w, "send", object())
    _wait_queued(w, 1)
    blocker.join(timeout=5)
    send_t.join(timeout=5)
    assert isinstance(blocker_box.get("error"), WorkerDown)
    assert "not executed" in str(send_box.get("error"))
    methods_on_pipe = [m[1] for m in sent]
    assert "send" not in methods_on_pipe  # the order was never sent to the terminal


def test_worker_restarts_after_stop_through_same_lane():
    fake = FakeBroker()
    fake.release.set()
    w = InProcessWorker(fake)
    w.start()
    assert w.call("positions") == "positions"
    w.stop()
    with pytest.raises(WorkerDown):
        w.call("positions")
    w.start()
    try:
        assert w.call("send", object()) == "send"
    finally:
        w.stop()


def test_chart_bars_jump_watchlist_and_screener_burst():
    """Load sim (Boss 2026-12-22 11:57 PM): 45 watchlist ticks + screener bulk bars
    queued; 2 visible-chart cells (USOIL 1m+15m) must run next, fast."""
    fake = FakeBroker()
    w = InProcessWorker(fake)
    w.start()
    try:
        blocker, _ = _call_in_thread(w, "account_info")
        assert fake.started.wait(timeout=5)
        queued = [_call_in_thread(w, "tick", f"SYM{i}") for i in range(45)]
        queued += [_call_in_thread(w, "bars", f"SYM{i}", "D", None, None, 300) for i in range(10)]
        # bulk screener bars carry the hint; submit them via acall-style kwarg
        bulk = []
        def bulk_call(i):
            box = {}
            def run():
                try: box["result"] = w.call("bars", f"B{i}", "D", None, None, 300, _priority="bulk")
                except BaseException as e: box["error"] = e
            t = threading.Thread(target=run, daemon=True); t.start(); return t, box
        bulk = [bulk_call(i) for i in range(10)]
        chart = [_call_in_thread(w, "bars", "USOIL", "1", None, None, 1500),
                 _call_in_thread(w, "bars", "USOIL", "15", None, None, 1500)]
        _wait_queued(w, 45 + 10 + 10 + 2)
        t0 = time.monotonic()
        fake.release.set()
        for t, box in chart:
            t.join(timeout=5)
            assert box.get("result") == "bars", box
        assert time.monotonic() - t0 < 2.0  # chart cells first, not after 65 queued calls
        # execution order: blocker, then the two chart bars, everything else after
        assert fake.order[:3] == ["account_info", "bars", "bars"]
        for t, _ in queued + bulk:
            t.join(timeout=10)
    finally:
        fake.release.set()
        w.stop()
