"""Regression tests for the security and money-safety review of the trade-side / AI-brief / journal round."""
import asyncio
import json
import time
from pathlib import Path
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from tt_engine import remote
from tt_engine.ai import audit
from tt_engine.brokers.base import BrokerError, BrokerOrder
from tt_engine.brokers.mt5 import MT5Broker
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings, default_settings
from tt_engine.copier import Copier, CopierConfig, FollowerConfig
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderType, RiskProfile, Side

from test_mt5_adapter import FakeMT5
from test_remote import RFC_SECRET, make_gateway


# ----- remote gateway: X-TT-Remote is set by the gateway, never taken from the client ---------------------------
def _signed_in(tmp_path, allow_trading=False):
    gw, seen, _ = make_gateway(tmp_path, allow_trading=allow_trading)
    c = TestClient(gw, base_url="https://pc.example.ts.net")
    hdr = {"X-TT-Remote": "1", "Origin": "https://pc.example.ts.net"}
    did = c.post("/auth/login", json={"code": remote.totp(RFC_SECRET, int(time.time() // 30))}, headers=hdr).json()["device_id"]
    gw.devices.approve(did)
    return gw, seen, c, hdr


def test_gateway_sets_remote_header_on_gets_and_drops_client_copies(tmp_path):
    gw, seen, c, hdr = _signed_in(tmp_path)
    assert c.get("/api/ai/brief").status_code == 200  # a GET with no header at all
    assert seen[-1]["x-tt-remote"] == "1"
    r = c.get("/api/accounts", headers=[("X-TT-Remote", "0"), ("x-tt-remote", "")])
    assert r.status_code == 200
    # the inner app sees the gateway's own value
    assert seen[-1]["x-tt-remote"] == "1"


def test_gateway_inner_scope_has_one_remote_header(tmp_path):
    gw, _, _ = make_gateway(tmp_path)
    scope = {"type": "http", "path": "/api/x", "headers": [(b"x-tt-remote", b"0"), (b"X-TT-Remote", b"no"),
                                                           (b"x-tt-token", b"guess")]}
    inner = gw._inner_scope(scope, "/x")
    vals = [v for k, v in inner["headers"] if k.lower() == b"x-tt-remote"]
    assert vals == [b"1"]
    assert [v for k, v in inner["headers"] if k == b"x-tt-token"] == [b"ENGINE-TOKEN"]


def test_ai_chat_from_the_gateway_is_remote_even_without_the_header(tmp_path):
    """End to end: the real app behind the real gateway; the chat route reads remote=True on a phone call."""
    from tt_engine.server import create_app

    eng = Engine(default_settings(), Store(tmp_path / "t.db"))
    app = create_app(eng, "tok", start_engine=False)
    hits = []

    @app.get("/_probe_remote")
    async def probe(request: __import__("fastapi").Request):
        hits.append(request.headers.getlist("x-tt-remote"))
        return {"ok": True}

    cfg = SimpleNamespace(remote=SimpleNamespace(session_days=30, allow_trading=False, host=""))
    static = tmp_path / "dist"
    static.mkdir()
    (static / "index.html").write_text("x")
    gw = remote.Gateway(app, "tok", eng.store, lambda: cfg, lambda ref: RFC_SECRET, lambda e: None, static)
    c = TestClient(gw, base_url="https://pc.example.ts.net")
    hdr = {"X-TT-Remote": "1", "Origin": "https://pc.example.ts.net"}
    did = c.post("/auth/login", json={"code": remote.totp(RFC_SECRET, int(time.time() // 30))}, headers=hdr).json()["device_id"]
    gw.devices.approve(did)
    assert c.get("/api/_probe_remote", headers={"X-TT-Remote": "0"}).status_code == 200
    assert hits == [["1"]]


# ----- remote policy: pruning settings and spending runs are PC only; spelling variants are caught -----------------
@pytest.mark.parametrize("method,path", [
    ("PUT", "/data/settings"), ("PUT", "/journal/media-limits"), ("POST", "/orderflow/recordings/settings"),
    ("POST", "/ai/evals/run"),
    ("put", "/settings/accounts"), ("PUT", "/data/settings/"), ("POST", "/ai/brief/run/"), ("Put", "/copier"),
])
def test_remote_blocks_pruning_settings_and_spending_runs(method, path):
    assert remote.blocked_reason(method, path, allow_trading=True), (method, path)


def test_remote_trading_spelling_variants_need_remote_trading():
    for m, p in [("post", "/orders"), ("POST", "/orders/"), ("POST", "/orders/group/"), ("post", "/positions/a/1/close/")]:
        assert remote.blocked_reason(m, p, allow_trading=False), (m, p)
        assert remote.blocked_reason(m, p, allow_trading=True) is None, (m, p)
    assert remote.blocked_reason("GET", "/", allow_trading=False) is None


def test_every_real_write_route_is_reviewed(tmp_path):
    """Every non-GET route of the real app is either blocked from the phone, a trading route, or on this list of
    writes that were reviewed as fine from the phone. A new write route fails here until someone decides."""
    import re as _re

    from tt_engine.server import create_app

    ok_from_phone = {
        ("DELETE", "/ai/analyses/{aid}"), ("DELETE", "/alerts/{alert_id}"), ("DELETE", "/forward/{tid}"),
        ("DELETE", "/journal/media/{account_id}/{position_id}/{media_id}"), ("DELETE", "/journal/missed/{mid}"),
        ("PATCH", "/journal/missed/{mid}"), ("POST", "/accounts/{account_id}/kill"), ("POST", "/ai/analyses/check"),
        ("POST", "/ai/chat"), ("POST", "/ai/deep"), ("POST", "/ai/pending/{pid}/dismiss"),
        ("POST", "/ai/proposals/outcomes/check"), ("POST", "/alerts"), ("POST", "/alerts/{alert_id}/active"),
        ("POST", "/backtest"), ("POST", "/backtest/montecarlo"), ("POST", "/backtest/optimize"),
        ("POST", "/backtest/repaint"), ("POST", "/data/backfill"), ("POST", "/forward"), ("POST", "/forward/{tid}/start"),
        ("POST", "/forward/{tid}/stop"), ("POST", "/journal/import"), ("POST", "/journal/media/{account_id}/{position_id}"),
        ("POST", "/journal/missed"), ("POST", "/journal/missed/{mid}/evaluate"), ("POST", "/journal/reviews/{week}/regenerate"),
        ("POST", "/journal/sync"), ("POST", "/level_price"), ("POST", "/orderflow/backfill"),
        ("POST", "/orderflow/backfill/cancel"), ("POST", "/orderflow/open"), ("POST", "/orderflow/recordings/delete"),
        ("POST", "/orderflow/recordings/start"), ("POST", "/orderflow/recordings/stop"), ("POST", "/orderflow/replay/control"),
        ("POST", "/orderflow/venues/keepalive"), ("POST", "/orderflow/venues/open"), ("POST", "/orders/preview"),
        ("POST", "/plan"), ("POST", "/proposals/{pid}/reject"), ("POST", "/reliability/reconcile"),
        ("POST", "/remote/devices/{did}/approve"), ("POST", "/remote/devices/{did}/revoke"), ("POST", "/screener"),
        ("POST", "/ui/response/{rid}"), ("POST", "/watch"), ("PUT", "/journal/playbooks"),
        ("PUT", "/journal/{account_id}/{position_id}"),
        # read-only previews: a bracket template's SL / TP prices, and the risk of moving a pending order
        ("POST", "/brackets/levels"), ("POST", "/orders/{account_id}/{ticket}/move/preview"),
        # what-if replay of closed journal trades: read-only, one heavy job at a time (like Monte Carlo)
        ("POST", "/journal/whatif"),
        # alert message preview: fills placeholders from the latest bars; saves and sends nothing
        ("POST", "/alerts/preview"),
    }
    app = create_app(Engine(default_settings(), Store(tmp_path / "t.db")), "tok", start_engine=False)
    unreviewed = []
    for r in app.routes:
        path = getattr(r, "path", "")
        for m in sorted((getattr(r, "methods", None) or set()) - {"GET", "HEAD"}):
            concrete = _re.sub(r"\{[^}]+\}", "x1", path)
            if remote.blocked_reason(m, concrete, allow_trading=False) or (m, path) in ok_from_phone:
                continue
            unreviewed.append((m, path))
    assert unreviewed == []


# ----- MT5: a failed positions/orders read is an error, never "nothing open" -----------------------------------
class FlakyMT5(FakeMT5):
    def __init__(self, code=-10004):
        super().__init__()
        self.code = code

    def last_error(self):
        return (self.code, "No IPC connection")

    def positions_get(self, ticket=None):
        return None

    def orders_get(self, ticket=None):
        return None


def test_mt5_positions_none_is_an_error_not_flat():
    b = MT5Broker(terminal_path=r"C:\MT5\t.exe", login=123, server="Exness-MT5Real", password="p", mt5_module=FlakyMT5())
    b.connect()
    with pytest.raises(BrokerError):
        b.positions()
    with pytest.raises(BrokerError):
        b.pending_orders()
    ok = MT5Broker(terminal_path=r"C:\MT5\t.exe", login=123, server="Exness-MT5Real", password="p", mt5_module=FlakyMT5(code=1))
    ok.connect()
    assert ok.positions() == [] and ok.pending_orders() == []  # None with RES_S_OK: genuinely nothing open


# ----- copier ----------------------------------------------------------------------------------------------------
RISK = RiskProfile(max_open_risk_pct=10, daily_loss_pct=10)


def _sims():
    t = now_ms()
    out = {}
    for acc in ("m", "f"):
        s = SimBroker(auto_walk=False, now_ms=t, history_minutes=60, seed=5)
        s.set_price("XAUUSD", 2650.00, 2650.20)
        out[acc] = s
    return out


async def _copier(sim, max_delay_s=120):
    accs = [AccountConfig(id=a, name=a.upper(), platform="sim", kind="demo", risk=RISK) for a in ("m", "f")]
    eng = Engine(Settings(accounts=accs), Store(":memory:"), lambda cfg: InProcessWorker(sim[cfg.id]))
    await eng.start(poll=False)
    cp = Copier(eng)
    await cp.set_config(CopierConfig(enabled=True, master="m", max_delay_s=max_delay_s,
                                     followers=[FollowerConfig(account_id="f", mode="risk_pct", risk_pct=0.5)]))
    return eng, cp


def _master_open(sim):
    r = sim["m"].send(BrokerOrder(client_order_id="m-1", symbol="XAUUSD", side=Side.BUY, type=OrderType.MARKET,
                                  volume=1.0, sl=2645.20, comment="m-1"))
    assert r.ok
    return r.position_ticket


def test_copier_waits_when_the_master_clock_cannot_be_read():
    async def go():
        sim = _sims()
        eng, cp = await _copier(sim, max_delay_s=60)
        _master_open(sim)
        real_call = eng._call

        async def no_tick(rt, method, *a, **kw):
            if rt.cfg.id == "m" and method == "tick":
                raise BrokerError("no tick")
            return await real_call(rt, method, *a, **kw)
        eng._call = no_tick
        await cp.run_once()
        assert eng.store.query("SELECT * FROM orders WHERE account_id='f'") == []
        assert cp.links() == []  # nothing recorded: it waits, then the age is measured again
        eng._call = real_call
        await cp.run_once()
        assert len(eng.rt("f").positions) == 1
    asyncio.run(go())


def test_copier_send_failure_before_the_broker_is_final_not_a_retry_loop():
    async def go():
        sim = _sims()
        eng, cp = await _copier(sim, max_delay_s=0)  # no age limit: the old code retried this forever
        _master_open(sim)
        calls = {"n": 0}
        real_place = eng.place

        async def boom(req, group_id=None):
            calls["n"] += 1
            raise BrokerError("terminal busy")
        eng.place = boom
        for _ in range(5):
            await cp.run_once()
        assert calls["n"] == 1
        link = cp.links()[0]
        assert link["status"] == "failed" and "not sent" in link["detail"]
        eng.place = real_place
        await cp.run_once()
        assert eng.rt("f").positions == []  # never copied late after the failure
    asyncio.run(go())


# ----- audit chain --------------------------------------------------------------------------------------------
def test_audit_detects_forged_unhashed_rows_and_a_removed_head():
    st = Store(":memory:")
    ids = [audit.append(st, "s", "p", "m", "tool", "n", None, {"i": i}) for i in range(3)]
    assert audit.verify(st)["ok"]
    st.execute("INSERT INTO ai_calls(session_id,time_ms,kind,name,result) VALUES('s',1,'tool','n','{\"fake\":1}')")
    v = audit.verify(st)
    assert not v["ok"] and v["broken_at"] > ids[-1] and "without a hash" in v["reason"]
    st.execute("DELETE FROM ai_calls WHERE row_hash IS NULL")
    assert audit.verify(st)["ok"]
    st.execute("UPDATE ai_calls SET row_hash=NULL, prev_hash=NULL WHERE id=?", (ids[1],))  # wipe a middle row's hash
    assert not audit.verify(st)["ok"]
    st2 = Store(":memory:")
    for i in range(3):
        audit.append(st2, "s", "p", "m", "tool", "n", None, {"i": i})
    st2.execute("DELETE FROM ai_calls WHERE id=(SELECT MAX(id) FROM ai_calls)")
    st2.execute("DELETE FROM kv WHERE key=?", (audit.HEAD_KEY,))
    v = audit.verify(st2)
    assert not v["ok"] and "head" in v["reason"]


# ----- journal: the generic editor route can't rewrite the screenshot list; served pictures are inert -----------
def test_journal_put_cannot_set_screenshots_and_media_headers(tmp_path):
    from tt_engine.server import create_app

    eng = Engine(default_settings(), Store(tmp_path / "t.db"))
    c = TestClient(create_app(eng, "tok", start_engine=False))
    H = {"X-TT-Token": "tok"}
    png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    a = c.post("/journal/media/acc/1", json={"kind": "manual", "image_b64": png}, headers=H).json()
    b = c.post("/journal/media/acc/2", json={"kind": "manual", "image_b64": png}, headers=H).json()
    # point trade 1 at trade 2's file through the editor route: ignored
    r = c.put("/journal/acc/1", json={"notes": "n", "screenshots": [{"id": b["id"], "kind": "manual"}]}, headers=H)
    assert r.status_code == 200
    assert [x["id"] for x in c.get("/journal/media/acc/1", headers=H).json()] == [a["id"]]
    assert c.delete(f"/journal/media/acc/1/{b['id']}", headers=H).status_code == 404
    f = c.get(f"/journal/media-file/{b['id']}", headers=H)
    assert f.status_code == 200 and f.headers["x-content-type-options"] == "nosniff"
    assert "sandbox" in f.headers["content-security-policy"]
    assert c.get("/journal/media-file/" + b["id"] + "%0A", headers=H).status_code == 400


# ----- Telegram delivery errors never carry the bot token ------------------------------------------------------
def test_post_scrubs_token_from_error(caplog):
    import tt_engine.alerts as al

    cls = next(v for v in vars(al).values() if isinstance(v, type) and "_post" in vars(v))
    obj = cls.__new__(cls)

    class Boom:
        async def post(self, url, json):
            raise RuntimeError(f"failed for {url}")

    obj.http = Boom()
    with caplog.at_level("WARNING"):
        ok = asyncio.run(obj._post("https://api.telegram.org/bot123456:SECRETTOKEN/sendMessage", {}))
    assert ok is False
    assert "SECRETTOKEN" not in caplog.text and "***" in caplog.text


# ----- update script: a ref that git could read as an option is refused ---------------------------------------
def _bash_that_runs():
    """A bash that runs a script on this machine: on Windows `bash` on PATH is often the WSL stub (no
    distribution installed), so Git Bash is tried first and a probe checks the program really runs."""
    import os
    import shutil
    import subprocess
    import sys

    candidates = []
    if sys.platform == "win32":
        for base in (os.environ.get("ProgramFiles"), os.environ.get("ProgramW6432")):
            if base:
                candidates.append(os.path.join(base, "Git", "bin", "bash.exe"))
    found = shutil.which("bash")
    if found:
        candidates.append(found)
    for exe in candidates:
        if not os.path.isfile(exe):
            continue
        try:
            if subprocess.run([exe, "-c", "exit 0"], capture_output=True, timeout=10).returncode == 0:
                return exe
        except (OSError, subprocess.TimeoutExpired):
            continue
    return None


def test_update_script_refuses_option_like_refs(tmp_path):
    import subprocess

    bash = _bash_that_runs()
    if not bash:
        pytest.skip("needs bash")
    script = Path(__file__).resolve().parents[2] / "scripts" / "update.sh"
    for bad in ("--upload-pack=touch /tmp/x", "origin/main;id", "a..b", "$(id)"):
        p = subprocess.run([bash, str(script), "--ref", bad], capture_output=True, text=True, timeout=30,
                           cwd=tmp_path)
        assert p.returncode == 2 and "bad --ref" in p.stderr, (bad, p.stderr)
