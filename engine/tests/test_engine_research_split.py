"""A-1 god-object split: research queries live in engine_research.ResearchMixin.

The split must be invisible: Engine keeps every public name, bt_minutes stays
importable from tt_engine.engine (datastore/forward lazy-import it there),
and the moved methods behave exactly as before on a stub host and on a real
sim Engine. No order/risk code moved.
"""
import asyncio
import time

from tt_engine import engine as engine_mod
from tt_engine import engine_research
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.engine_research import ResearchMixin
from tt_engine.models import AccountConfig

MOVED = ["history", "backtest", "optimize", "_limited", "screen", "technicals",
         "technicals_mtf", "fx_strength", "mtf_trend", "instrument_info",
         "plan", "level_price", "strength"]


def test_engine_inherits_research_mixin_and_keeps_names():
    assert issubclass(Engine, ResearchMixin)
    for name in MOVED:
        assert getattr(Engine, name) is getattr(ResearchMixin, name), name
        assert name not in Engine.__dict__, f"{name} should live in the mixin only"
    assert Engine.FANOUT == ResearchMixin.FANOUT == 4


def test_bt_minutes_reexported_from_engine():
    assert engine_mod.bt_minutes is engine_research.bt_minutes
    assert engine_mod.bt_minutes("15") == 15
    assert engine_mod.bt_minutes("D") == 1440


class StubHost(ResearchMixin):
    """Minimal host contract: bars() over a fixed series, screen cache."""

    def __init__(self, bars):
        self._bars = bars
        self._screen_cache = {}
        self.bar_calls = 0

    async def bars(self, account_id, symbol, timeframe, from_ms, to_ms, count, priority=None):
        self.bar_calls += 1
        out = [b for b in self._bars if (from_ms is None or b["time"] >= from_ms)
               and (to_ms is None or b["time"] <= to_ms)]
        return out[-count:] if count else out


def _bars(n, start=0, step=60_000):
    return [{"time": start + i * step, "open": 100.0 + i, "high": 101.0 + i,
             "low": 99.0 + i, "close": 100.5 + i, "volume": 1.0} for i in range(n)]


def test_history_pages_and_clips_on_stub_host():
    host = StubHost(_bars(12_000))
    out = asyncio.run(host.history("a0", "XAUUSD", "1", 0, 11_999 * 60_000))
    assert [b["time"] for b in out] == [b["time"] for b in _bars(12_000)]
    assert host.bar_calls >= 3  # paged backwards in 5000-bar pages


def test_screen_caches_and_strength_uses_it():
    host = StubHost(_bars(300))
    rows = asyncio.run(host.screen("a0", ["EURUSD"], "60"))
    assert rows and rows[0]["symbol"] == "EURUSD" and "change_pct" in rows[0]
    calls = host.bar_calls
    again = asyncio.run(host.screen("a0", ["EURUSD"], "60"))
    assert again is rows and host.bar_calls == calls  # 25 s cache hit, no new fetch
    out = asyncio.run(host.strength("a0", "60"))
    assert set(out) == {"pairs", "currencies"}


def test_limited_preserves_order():
    host = StubHost([])

    async def val(i):
        await asyncio.sleep(0)
        return i

    assert asyncio.run(host._limited(val(i) for i in range(10))) == list(range(10))


def test_real_sim_engine_research_surface():
    t0 = int(time.time() * 1000)

    def factory(cfg):
        sim = SimBroker(auto_walk=False, now_ms=t0, history_minutes=600, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        return InProcessWorker(sim)

    cfg = AccountConfig(id="a0", name="A0", platform="sim")
    eng = Engine(Settings(accounts=[cfg], groups={}), Store(":memory:"), factory)

    async def go():
        await eng.start(poll=False)
        try:
            hist = await eng.history("a0", "XAUUSD", "1", t0 - 60 * 60_000, t0)
            assert hist and all(t0 - 60 * 60_000 <= b["time"] <= t0 for b in hist)
            tech = await eng.technicals("a0", "XAUUSD", "15")
            assert tech["symbol"] == "XAUUSD" and tech["timeframe"] == "15"
            rows = await eng.screen("a0", ["XAUUSD"], "60")
            assert rows[0]["symbol"] == "XAUUSD"
        finally:
            await eng.stop()

    asyncio.run(go())
