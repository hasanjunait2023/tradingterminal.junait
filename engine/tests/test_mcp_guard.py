"""SEC-01: MT5 internal MCP/AI server guard — probe, config scan, warning only (Boss 2026-12-22).

The probe must never connect to the MCP server: port detection is a bind test, and the fake
listener below asserts it never accepted a connection.
"""
import asyncio
import socket
import time

from tt_engine import mcp_guard
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, Side


def test_port_in_use_bind_probe_never_connects():
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    listener.settimeout(0.2)
    port = listener.getsockname()[1]
    try:
        assert mcp_guard.port_in_use(port) is True
        # the probe must not have connected: nothing is waiting to be accepted
        try:
            conn, _ = listener.accept()
            conn.close()
            raise AssertionError("probe connected to the listening socket")
        except (TimeoutError, socket.timeout):
            pass
    finally:
        listener.close()
    assert mcp_guard.port_in_use(port) is False


def test_scan_config_finds_enable_and_ports_without_leaking_tokens(tmp_path):
    cfg = tmp_path / "Config"
    cfg.mkdir()
    (cfg / "assistant.ini").write_bytes(
        ("[MCP]\r\nEnable=1\r\nAddress=http://127.0.0.1:23999/mcp\r\nApiKey=super-secret-value\r\n"
         "[Assistant]\r\nTrading=execute\r\n").encode("utf-16-le"))
    scan = mcp_guard.scan_config([cfg])
    assert scan["enabled"] == ["assistant.ini: [MCP] Enable=1"]
    assert scan["ports"] == [23999]
    assert "super-secret-value" not in str(scan)


def test_guard_check_transitions_and_status(tmp_path):
    cfg = tmp_path / "Config"
    cfg.mkdir()
    ini = cfg / "common.ini"
    ini.write_text("[Common]\nLogin=1\n", encoding="utf-8")
    open_ports = set()
    guard = mcp_guard.McpGuard(terminal_paths=lambda: [str(tmp_path / "terminal64.exe")],
                               probe=lambda p: p in open_ports,
                               dirs_fn=lambda paths: [cfg])
    assert guard.check() is False
    assert guard.status()["orders_locked"] is False

    open_ports.add(22346)  # MT5 update re-enabled it / terminal started with it on
    assert guard.check() is True
    st = guard.status()
    assert st["detected"] and st["orders_locked"] is False and "22346" in st["reasons"][0]  # warning only
    assert "Enable internal server" in st["fix_steps"]
    assert "22346" in guard.lock_reason()

    open_ports.clear()
    ini.write_text("[MCP]\nEnableServer=true\n", encoding="utf-8")  # config alone also warns
    assert guard.check() is True

    ini.write_text("[MCP]\nEnableServer=0\n", encoding="utf-8")  # Boss turned it off + restarted
    assert guard.check() is False
    assert guard.status()["reasons"] == []


def test_guard_probe_error_keeps_previous_verdict():
    guard = mcp_guard.McpGuard(probe=lambda p: True, dirs_fn=lambda paths: [])
    assert guard.check() is True

    def boom(paths):
        raise OSError("appdata unreadable")

    guard._dirs_fn = boom
    assert guard.check() is True  # never silently clear on a probe error


def _engine(platform: str) -> Engine:
    t0 = int(time.time() * 1000)

    class DemoSim(SimBroker):
        # SEC-02 demo/live lock: an MT5-configured demo account must see trade_mode 0
        def account_info(self):
            return super().account_info().model_copy(update={"trade_mode": 0})

    def factory(cfg):
        sim = DemoSim(auto_walk=False, now_ms=t0, history_minutes=600, seed=1)
        sim.set_price("XAUUSD", 2650.00, 2650.20)
        return InProcessWorker(sim)

    acc = AccountConfig(id="a0", name="A0", platform=platform)
    return Engine(Settings(accounts=[acc]), Store(":memory:"), factory)


def _order() -> OrderRequest:
    return OrderRequest(client_order_id="ord-mcp-0001", account_id="a0", symbol="XAUUSD",
                        side=Side.BUY, risk_pct=1.0, sl=2645.20, tp=2660.20)


def test_mt5_orders_allowed_with_warning_while_mcp_detected_sim_unaffected():
    async def go():
        eng = _engine("mt5")  # sim worker behind an MT5-configured account: lock is by platform
        await eng.start(poll=False)
        eng.mcp_guard.detected = True
        eng.mcp_guard.reasons = ["127.0.0.1:22346 in use (terminal MCP server)"]
        d = await eng.preview(_order())  # Boss 2026-12-22 10:40 PM: warning only, order চলুক
        assert d.allowed, d.reasons
        assert any("MCP" in w and "warning only" in w for w in d.warnings)
        r = await eng.place(_order())
        assert r["ok"] is True, r
        assert len(eng.rt("a0").positions) == 1  # order reached the (sim) broker

        eng.mcp_guard.detected = False  # probe clean again: normal risk path resumes
        eng.mcp_guard.reasons = []
        d = await eng.preview(_order())
        assert d.allowed, d.reasons

        sim_eng = _engine("sim")  # paper/sim accounts are not MT5 terminals: never locked by this
        await sim_eng.start(poll=False)
        sim_eng.mcp_guard.detected = True
        sim_eng.mcp_guard.reasons = ["127.0.0.1:22346 in use (terminal MCP server)"]
        d = await sim_eng.preview(_order())
        assert d.allowed, d.reasons

    asyncio.run(go())


def test_guard_run_emits_only_on_transition():
    async def go():
        state = {"on": False}
        guard = mcp_guard.McpGuard(probe=lambda p: state["on"] and p == 22346,
                                   dirs_fn=lambda paths: [])
        guard.check()
        events = []
        task = asyncio.create_task(guard.run(events.append, interval_s=0.01))
        await asyncio.sleep(0.05)
        assert events == []  # still clean, no noise
        state["on"] = True
        await asyncio.sleep(0.05)
        assert len(events) == 1 and events[0]["type"] == "mcp_guard" and events[0]["detected"] is True
        state["on"] = False
        await asyncio.sleep(0.05)
        assert len(events) == 2 and events[1]["detected"] is False
        task.cancel()

    asyncio.run(go())
