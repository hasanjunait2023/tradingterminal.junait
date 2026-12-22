"""Regression tests for the 2026-12-22 bug hunt (each one failed before its fix)."""
import tempfile

from tt_engine.config import default_settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.server import create_app


def test_in_memory_app_does_not_leave_a_temp_folder_per_app(monkeypatch):
    """Every create_app on an in-memory store made a tt-media-* folder in the temp dir that was never
    removed (4,580 of them after a few suite runs). The folder is now made only when a screenshot
    route actually needs it."""
    made = []
    real = tempfile.mkdtemp

    def spy(*a, **kw):
        if kw.get("prefix") == "tt-media-" or (a and a[0] == "tt-media-"):
            made.append(1)
        return real(*a, **kw)

    monkeypatch.setattr(tempfile, "mkdtemp", spy)
    eng = Engine(default_settings(), Store(":memory:"))
    create_app(eng, "tok", start_engine=False)
    assert made == []


def _free_port() -> int:
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _start_engine(tmp_path, port):
    import os
    import subprocess
    import sys
    import time
    import urllib.request
    from pathlib import Path
    engine_dir = Path(__file__).resolve().parents[1]
    kw = {}
    if os.name == "nt":  # so the test can send CTRL_C_EVENT to the child alone
        kw["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    p = subprocess.Popen([sys.executable, "-m", "tt_engine", "--port", str(port), "--token", "t", "--data-dir", str(tmp_path)],
                         cwd=engine_dir, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                         env={**os.environ, "PYTHONUNBUFFERED": "1"}, **kw)
    deadline = time.monotonic() + 90  # generous: a loaded PC or tracing slows the start a lot
    while time.monotonic() < deadline:
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=1).read()
            return p
        except OSError:
            if p.poll() is not None:
                break
            time.sleep(0.2)
    p.kill()
    raise AssertionError("engine did not start: " + p.stderr.read().decode()[-2000:])


def test_ctrl_c_stops_the_engine_cleanly_and_it_starts_again_on_the_same_folder(tmp_path):
    """Ctrl+C in the engine's console printed a KeyboardInterrupt traceback (uvicorn re-raises the
    signal after its graceful shutdown), which reads like a crash. It now exits with code 0 and no
    traceback, the data-folder lock is released, and a second start on the same folder works."""
    import os
    import signal
    # Windows Popen.send_signal rejects SIGINT, and CREATE_NEW_PROCESS_GROUP disables
    # CTRL_C_EVENT for the child; CTRL_BREAK_EVENT still reaches it (uvicorn handles
    # SIGBREAK like SIGINT on Windows).
    stop = signal.CTRL_BREAK_EVENT if os.name == "nt" else signal.SIGINT
    port = _free_port()
    p = _start_engine(tmp_path, port)
    p.send_signal(stop)
    out, err = p.communicate(timeout=30)
    assert b"Traceback" not in err, err.decode()[-2000:]
    assert p.returncode == 0
    p2 = _start_engine(tmp_path, port)
    p2.send_signal(stop)
    p2.communicate(timeout=30)
    assert p2.returncode == 0


def test_poll_loop_survives_an_error_in_one_pass():
    """_poll_loop had no guard: one exception in a pass (a notification that could not be written to
    the database, a keyring error while reading the Telegram token, ...) ended the task for good, and
    with it every account refresh, the equity guard and the trade manager, with nothing in the log.
    A failing pass is now logged and the next pass runs."""
    import asyncio

    from tests.test_reliability import make

    eng, sims = make()

    async def go():
        await eng.start(poll=False)
        real = eng._poll_once
        n = {"calls": 0}

        async def flaky():
            n["calls"] += 1
            if n["calls"] == 1:
                raise RuntimeError("database is locked")
            await real()

        eng._poll_once = flaky
        task = asyncio.create_task(eng._poll_loop())
        try:
            await asyncio.sleep(1.4)
            assert not task.done(), task.exception() if task.done() else None
            assert n["calls"] >= 2
        finally:
            task.cancel()
            await eng.stop()

    asyncio.run(go())


def test_forward_loop_survives_a_database_error(monkeypatch):
    """The forward-test loop read the running tests outside its try: one failed query (database busy)
    ended the task, and every forward test stopped updating until the engine restarted."""
    import asyncio

    from tt_engine import forward as fw
    from tests.test_reliability import make

    eng, _ = make()
    runner = fw.ForwardRunner(eng)
    monkeypatch.setattr(fw, "POLL_S", 0.05)
    real = runner.store.query
    n = {"q": 0}

    def flaky(sql, *a, **kw):
        if "FROM forward_tests WHERE status='running'" in sql:
            n["q"] += 1
            if n["q"] == 1:
                raise RuntimeError("database is locked")
        return real(sql, *a, **kw)

    runner.store.query = flaky

    async def go():
        task = asyncio.create_task(runner.loop())
        await asyncio.sleep(0.4)
        alive = not task.done()
        task.cancel()
        return alive

    assert asyncio.run(go())
    assert n["q"] >= 2


def test_quote_recorder_survives_a_failed_flush():
    """The live-quote recorder died for good on one failed write (disk full, file locked by a backup)
    and silently stopped recording quotes. A failed flush is now logged and recording goes on."""
    import asyncio

    from tt_engine import datastore as ds
    from tests.test_reliability import make

    eng, _ = make()
    store = ds.MarketStore(":memory:")
    rec = ds.QuoteRecorder(eng, store)
    calls = {"n": 0}

    def bad_flush():
        calls["n"] += 1
        rec.buf = {}
        raise OSError("disk full")

    rec.flush = bad_flush

    async def go():
        task = asyncio.create_task(rec.run())
        await asyncio.sleep(0.05)
        rec.buf = {("sim:a0", "XAUUSD"): [(1, 1.0, 1.1)]}
        await asyncio.sleep(2.4)  # the recorder flushes every 2 s
        alive = not task.done()
        task.cancel()
        try:
            await task
        except BaseException:  # noqa: BLE001
            pass
        return alive

    try:
        assert asyncio.run(go())
        assert calls["n"] >= 1
    finally:
        store.close()


def test_order_flow_pump_survives_an_error_in_one_stream():
    """One exception while sampling a stream (a bad book row from a venue) ended the push loop: every
    open order-flow panel froze until a new stream was opened. The pump now skips that stream for
    that push and goes on."""
    import asyncio

    from tt_engine.orderflow.service import OrderFlowService
    from tt_engine.orderflow.sources import SimSource

    async def main():
        events = []
        svc = OrderFlowService(events.append, lambda kind, sym: SimSource(sym, seed=1, speed=5))
        st = await svc.open("sim", "SIMBTC", bar_ms=5000, backfill_min=1)
        svc.watch(st["key"], True)
        stream = svc.streams[st["key"]]
        real = stream.heat.sample
        n = {"bad": 0}

        def boom(*a, **kw):
            if n["bad"] < 1:
                n["bad"] += 1
                raise ValueError("bad book row")
            return real(*a, **kw)

        stream.heat.sample = boom
        await asyncio.sleep(0.3)
        before = len(events)
        await asyncio.sleep(0.8)
        after = len(events)
        pump_alive = svc._pump is not None and not svc._pump.done()
        await svc.close_all()
        return n["bad"], before, after, pump_alive

    bad, before, after, alive = asyncio.run(main())
    assert bad == 1
    assert alive
    assert after > before


def test_multi_venue_pump_survives_an_error_in_one_stream():
    """Same as the order-flow pump: one failing sample ended the multi-venue push loop for every stream."""
    import asyncio

    from tt_engine.orderflow.sources import SimSource
    from tt_engine.orderflow.venues import MultiVenueService

    async def main():
        events = []
        svc = MultiVenueService(events.append, lambda v, sym: SimSource(sym, seed=len(v), speed=4))
        st = await svc.open("BTCUSDT", ["sim-perp", "sim-spot"], step=None, rows=50)
        ms = svc.streams[st["key"]]
        real = ms.sample
        n = {"bad": 0}

        def boom(*a, **kw):
            if n["bad"] < 1:
                n["bad"] += 1
                raise ValueError("bad row")
            return real(*a, **kw)

        ms.sample = boom
        await asyncio.sleep(0.4)
        before = len(events)
        await asyncio.sleep(1.0)
        after = len(events)
        alive = svc._pump is not None and not svc._pump.done()
        await svc.close_all()
        return n["bad"], before, after, alive

    bad, before, after, alive = asyncio.run(main())
    assert bad == 1 and alive and after > before


def _client():
    from fastapi.testclient import TestClient

    from tests.test_reliability import make
    eng, _ = make()
    app = create_app(eng, "tok", start_engine=False)
    return TestClient(app, raise_server_exceptions=False), eng


def test_unknown_account_symbol_or_timeframe_answer_with_a_reason_not_a_500():
    """/bars, /technicals and every other route that takes an account answered an unknown account,
    symbol or timeframe with a bare 500 "Internal Server Error" (KeyError / BrokerError unhandled),
    so the app could only show "HTTP 500". They now answer 404 / 502 with the engine's own reason."""
    c, eng = _client()
    import asyncio
    asyncio.run(eng.start(poll=False))
    H = {"X-TT-Token": "tok"}
    r = c.get("/bars?account_id=nope&symbol=XAUUSD&timeframe=60", headers=H)
    assert r.status_code == 404 and r.json()["detail"] == "no account nope", r.text
    r = c.get("/bars?account_id=a0&symbol=NOPE&timeframe=60", headers=H)
    assert r.status_code == 502 and "unknown symbol NOPE" in r.json()["detail"], r.text
    r = c.get("/bars?account_id=a0&symbol=XAUUSD&timeframe=abc", headers=H)
    assert r.status_code == 502 and "unsupported timeframe" in r.json()["detail"], r.text
    r = c.get("/technicals?account_id=nope&symbol=XAUUSD&timeframe=60", headers=H)
    assert r.status_code == 404, r.text
    asyncio.run(eng.stop())


def test_an_unexpected_route_error_is_written_to_engine_log(caplog):
    """An unhandled exception in a route went only to stderr (uvicorn runs at log level warning and the
    app keeps only the last 4 kB of stderr), so engine.log had no trace of a 500. It is now logged."""
    import logging
    c, eng = _client()

    @c.app.get("/_boom")
    async def boom():
        raise ZeroDivisionError("boom in a route")

    with caplog.at_level(logging.ERROR):
        r = c.get("/_boom")
    assert r.status_code == 500
    assert "internal error" in r.json()["detail"]
    assert any("boom in a route" in (rec.exc_text or "") or "boom in a route" in rec.getMessage()
               or (rec.exc_info and "boom in a route" in str(rec.exc_info[1])) for rec in caplog.records)
