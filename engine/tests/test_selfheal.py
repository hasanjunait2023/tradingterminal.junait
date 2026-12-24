"""Self-healing: taxonomy, dedupe, ledger, regression flag, circuit breaker,
watchdog loop restart (Boss 2026-12-24 9:24 PM BD)."""
import asyncio

from tt_engine.db import Store
from tt_engine.selfheal import CircuitBreaker, SelfHealer, classify, fingerprint


def healer():
    events = []
    return SelfHealer(Store(":memory:"), events.append), events


def test_taxonomy_money_chapter_first():
    assert classify("broker: account worker is not running; symbols not executed") == "worker_dead"
    assert classify("broker connection down for 142s (no answer)") == "broker_timeout"
    assert classify("bars timed out") == "broker_timeout"
    assert classify("invalid login or password") == "auth"
    assert classify("something odd") == "unknown"


def test_dedupe_one_event_per_episode_and_ledger_counts():
    h, events = healer()
    for secs in (60, 90, 142):  # same failure, volatile numbers differ
        h.record("broker", f"broker connection down for {secs}s (no answer)", "exness-demo-1")
    assert len(events) == 1  # badge lights once, never stacks
    rows = h.incidents()
    assert len(rows) == 1 and rows[0]["count"] == 3 and rows[0]["status"] == "open"
    assert rows[0]["playbook"]  # recovery playbook recorded for the team


def test_resolve_then_recurrence_is_flagged_regression():
    h, events = healer()
    h.record("broker", "account worker is not running", "a1")
    assert h.resolve_account("a1") == 1
    assert events[-1]["status"] == "resolved"
    assert h.incidents()[0]["status"] == "resolved"
    assert h.incidents()[0]["last_recovery_ms"] is not None
    out = h.record("broker", "account worker is not running", "a1")  # it came back
    assert out["regression"] is True and out["new_episode"] is True
    row = h.incidents()[0]
    assert row["episodes"] == 2 and row["regression"] == 1 and row["status"] == "open"
    assert h.status()["regressions"] == 1


def test_fingerprint_stable_across_numbers():
    a = fingerprint("broker", "broker_timeout", "a1", "down for 60s")
    b = fingerprint("broker", "broker_timeout", "a1", "down for 142s")
    assert a == b


def test_circuit_breaker_opens_probes_and_recovers():
    cb = CircuitBreaker(threshold=3, base_cooldown_s=5.0)
    assert cb.allow(now=100.0)
    for _ in range(3):
        cb.failure(now=100.0)
    assert not cb.allow(now=101.0)          # open: no retry storm
    assert cb.allow(now=106.0)              # half-open probe after cooldown
    assert not cb.allow(now=106.0)          # only one probe
    cb.failure(now=106.0)                   # probe failed: cooldown doubles
    assert not cb.allow(now=112.0)
    assert cb.allow(now=117.0)
    cb.success()
    assert cb.allow(now=117.0) and cb.failures == 0


def test_watchdog_restarts_crashed_loop_and_ledgers_it():
    asyncio.run(_watchdog_case())


async def _watchdog_case():
    from tt_engine.config import Settings
    from tt_engine.engine import Engine
    eng = Engine(Settings(accounts=[]), Store(":memory:"))
    calls = {"n": 0}

    async def flaky():
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("boom")
        await asyncio.sleep(3600)

    eng._loop_factories = lambda: {"poll": flaky}  # type: ignore[method-assign]
    eng._loop_tasks["poll"] = asyncio.create_task(flaky())
    await asyncio.sleep(0.05)
    wd = asyncio.create_task(eng._watchdog_loop())
    try:
        await asyncio.sleep(2.4)
        assert calls["n"] == 2  # restarted without a human
        rows = [r for r in eng.healer.incidents() if r["category"] == "loop_crash"]
        assert rows and rows[0]["status"] == "resolved"  # recovered + ledgered
    finally:
        eng._stopping = True
        wd.cancel()
        for t in eng._loop_tasks.values():
            t.cancel()
