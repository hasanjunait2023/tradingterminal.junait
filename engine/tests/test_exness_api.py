"""Exness Trader API adapter against a fake server that checks every signature as the docs define it."""
import asyncio
import json
import time

import httpx
import pytest

from tt_engine import journal
from tt_engine.brokers import exness_api as ex
from tt_engine.brokers.base import BrokerError, BrokerOrder
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, OrderRequest, OrderType, Side

from test_exness_api_fake import ACCOUNT, API_KEY, GATEWAY, FakeExness


def until(pred, timeout=3.0):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.02)
    return pred()


@pytest.fixture
def fake():
    return FakeExness()


@pytest.fixture
def made():
    out = []
    yield out
    for b in out:
        b.shutdown()


def make(fake, made=None, **kw):
    b = ex.ExnessApiBroker(account_id=ACCOUNT, api_key=API_KEY, private_key=fake.private_hex, gateway_url=GATEWAY,
                           transport=httpx.MockTransport(fake.handler), ws_connect=fake.ws_connect,
                           order_wait_s=kw.pop("order_wait_s", 3.0), **kw)
    b.ws_backoff_s = 0.05
    if made is not None:
        made.append(b)
    return b


def mk_order(cid="ord-00000001", sym="XAUUSDm", side=Side.BUY, typ=OrderType.MARKET, vol=0.10, **kw):
    return BrokerOrder(client_order_id=cid, symbol=sym, side=side, type=typ, volume=vol, comment=cid[:31], **kw)


# ----- signing --------------------------------------------------------------------------------------
VECTOR_HEX = ("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"
              "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a")
VECTOR_PEM = "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIJ1hsZ3v/VpguoRK9JLsLMREScVpezJpGXA7rAMcrn9g\n-----END PRIVATE KEY-----"
VECTOR_DATA = ("eyJhcGlfa2V5IjoiZXhuc2stc3ludGhldGljLWV4YW1wbGUiLCJpZGVtcG90ZW5jeV9rZXkiOiIiLCJ0aW1lc3RhbXAiOjE3NzM2NTYwNz"
               "AxMjMsInNpZ25fdmVyc2lvbiI6MSwibWV0aG9kIjoiR0VUIiwicGF0aCI6Ii92MS90cmFkaW5nL2FjY2Vzcy1wb2ludD9hY2NvdW50X2lk"
               "PTEyMzQ1NiIsImJvZHlfaGFzaCI6IjQ3REVRcGo4SEJTYS1fVEltVy01SkNldVFlUmttNU5NcEpXWkczaFN1RlUifQ")
VECTOR_SIGN = "l-H_Acia8YoTjKFMg-3fon3NOEX8TalNVA7c01DQ9dHb7pVBJC4y06qC-DbpETzh1KToiOprqEV6uzN3t69ICQ"


@pytest.mark.parametrize("key", [VECTOR_HEX, VECTOR_PEM])
def test_signing_matches_the_official_test_vector(key):
    s = ex.Signer("exnsk-synthetic-example", key)
    h = s.headers("GET", "/v1/trading/access-point?account_id=123456", timestamp_ms=1773656070123)
    assert h == {"EXN-API-KEY": "exnsk-synthetic-example", "EXN-IDEMPOTENCY-KEY": "", "EXN-TIMESTAMP": "1773656070123",
                 "EXN-SIGN-VERSION": "1", "EXN-DATA": VECTOR_DATA, "EXN-SIGN": VECTOR_SIGN}


def test_signing_rules_body_hash_and_idempotency():
    s = ex.Signer("exnsk-synthetic-example", VECTOR_HEX)
    body = b'{"instrument":"EURUSD","side":"buy","type":"limit","volume":"0.10","price":"1.07500"}'
    h = s.headers("POST", "/v1/trading/accounts/123456/orders", body, "order-20260316-0001", timestamp_ms=1773656070123)
    d = json.loads(ex.base64.urlsafe_b64decode(h["EXN-DATA"] + "=" * (-len(h["EXN-DATA"]) % 4)))
    assert d["body_hash"] == "LJ2GwCbTBUhiaZ50AipLEHBxbwSZQMNDYbJ_CHBLrpg"  # the reference's signed POST example
    assert ex.EMPTY_BODY_HASH == ex.b64url(ex.hashlib.sha256(b"").digest())
    with pytest.raises(ValueError):
        s.headers("GET", "/x", idempotency_key="abcdef")
    with pytest.raises(ValueError):
        s.headers("POST", "/x", b"{}", "")
    with pytest.raises(BrokerError):
        ex.load_signing_key("00" * 64)  # public half does not match the seed


def test_hosts_must_be_exness_https():
    assert ex.https_base("https://gateway.exness-api.com/", "g") == "https://gateway.exness-api.com"
    assert ex.https_base("https://ap-4decef67.exness.com", "g") == "https://ap-4decef67.exness.com"
    for bad in ("http://api.exness.com", "https://exness.com.evil.io", "https://api.exness.com/v1",
                "https://user:pw@api.exness.com", "https://notexness.com", ""):
        with pytest.raises(BrokerError):
            ex.https_base(bad, "g")


def test_idempotency_key_and_formatting():
    assert ex.idempotency_key_for("ord-00000001") == "ord-00000001"
    k = ex.idempotency_key_for("grp ab/cd")
    assert ex.IDEM_RE.match(k) and k == ex.idempotency_key_for("grp ab/cd")
    assert ex.fmt_volume(0.30000000000000004, 0.01) == "0.30"
    assert ex.fmt_volume(0.299999999, 0.01) == "0.30"
    assert ex.fmt_volume(0.257, 0.01) == "0.25"
    assert ex.fmt_volume(3, 1) == "3"
    assert ex.fmt_price(2650.2, 3) == "2650.200"
    assert ex.qs([("from", "2026-11-16T10:30:00Z"), ("x", None)]) == "from=2026-11-16T10%3A30%3A00Z"


def test_rate_limiter_counts_locally():
    now = [0.0]
    slept = []
    rl = ex.RateLimiter(clock=lambda: now[0], sleep=lambda s: (slept.append(s), now.__setitem__(0, now[0] + s)))
    rl.configure({"limits": {"rest": {"global_account_rate": {"limit": 100, "window_seconds": 1},
                                      "methods": [{"api_operation_id": "openPosition", "rate_limit": {"limit": 2, "window_seconds": 1}}]}}})
    rl.acquire("openPosition", 5)
    rl.acquire("openPosition", 5)
    assert not slept
    rl.acquire("openPosition", 5)  # third in the window waits for it to pass
    assert sum(slept) == pytest.approx(1.0, abs=0.01)
    with pytest.raises(ex.ExnessApiError):
        rl.acquire("openPosition", 0.0)
        rl.acquire("openPosition", 0.0)


# ----- connection and safety guards -----------------------------------------------------------------
def test_live_needs_three_explicit_switches(fake):
    with pytest.raises(BrokerError, match="live trading"):
        make(fake, environment="live", account_kind="demo", allow_live_trading=True)
    with pytest.raises(BrokerError, match="live trading"):
        make(fake, environment="live", account_kind="live", allow_live_trading=False)


def test_real_account_refused_when_configured_as_demo(made):
    f = FakeExness(is_demo=False)
    b = make(f, made)
    with pytest.raises(BrokerError, match="REAL account"):
        b.connect()
    assert not any(p.endswith("/positions") for m, p in f.requests if m == "POST")


def test_connect_and_instrument_mapping(fake, made):
    b = make(fake, made)
    info = b.connect()
    assert b.access_point == "https://ap-test0001.exness.com"
    assert info.balance == 10_000 and info.currency == "USD" and info.trade_mode == 0 and info.leverage == 200
    assert fake.sig_failures == []
    assert "AAPLm" not in b.symbols()  # trading_disabled instruments are left out of the picker
    gold = b.instrument("XAUUSD")  # suffix resolved: XAUUSD -> XAUUSDm
    assert gold.broker_symbol == "XAUUSDm" and gold.digits == 3 and gold.tick_size == pytest.approx(0.001)
    assert gold.contract_size == 100 and gold.tick_value == pytest.approx(0.1) and gold.lot_step == 0.01
    jpy = b.instrument("USDJPYm")  # JPY -> USD through USDJPY (reverse pair), loss side 1/bid
    assert jpy.tick_value == pytest.approx(0.001 * 100_000 / 150.0)
    cross = b.instrument("GBPJPYm")
    assert cross.tick_value == pytest.approx(0.001 * 100_000 / 150.0)
    t = b.tick("XAUUSDm")
    assert (t.bid, t.ask) == (2650.00, 2650.20)
    with pytest.raises(BrokerError, match="not offered"):
        b.instrument("NOPE")


# ----- orders -----------------------------------------------------------------------------------------
def test_market_order_sl_tp_and_position_view(fake, made):
    b = make(fake, made)
    b.connect()
    r = b.send(mk_order(sl=2645.2, tp=2660.2))
    assert r.ok, r
    assert r.position_ticket and r.fill_price == pytest.approx(2650.20) and r.volume == pytest.approx(0.10)
    assert fake.executions == 1
    pos = b.positions()
    assert len(pos) == 1 and pos[0].sl == pytest.approx(2645.2) and pos[0].tp == pytest.approx(2660.2)
    assert pos[0].comment == "ord-00000001"  # tag for the engine's reconcile
    fake.set_price("XAUUSDm", 2651.00, 2651.20)
    assert until(lambda: b.positions()[0].profit == pytest.approx(0.10 * (2651.00 - 2650.20) * 100))
    assert fake.sig_failures == []


def test_instant_execution_sends_price_and_deviation(fake, made):
    b = make(fake, made)
    b.connect()
    r = b.send(mk_order(cid="ord-instant1", sym="EURUSDm", vol=0.05, deviation_points=7))
    assert r.ok and r.fill_price == pytest.approx(1.08010)
    assert fake.sig_failures == []


def test_pending_orders_modify_and_cancel(fake, made):
    b = make(fake, made)
    b.connect()
    r = b.send(mk_order(cid="ord-limit001", typ=OrderType.LIMIT, price=2640.0, sl=2635.0))
    assert r.ok and r.order_ticket
    r2 = b.send(mk_order(cid="ord-stop0001", side=Side.SELL, typ=OrderType.STOP, price=2630.0, sl=2635.0))
    assert r2.ok
    pend = {p.ticket: p for p in b.pending_orders()}
    assert pend[r.order_ticket].type is OrderType.LIMIT and pend[r.order_ticket].sl == pytest.approx(2635.0)
    assert pend[r.order_ticket].comment == "ord-limit001"
    m = b.modify_position(r.order_ticket, 2636.0, 2660.0)
    assert m.ok
    p = {x.ticket: x for x in b.pending_orders()}[r.order_ticket]
    assert (p.sl, p.tp) == (pytest.approx(2636.0), pytest.approx(2660.0))
    c = b.cancel_order(r.order_ticket)
    assert c.ok and r.order_ticket not in {x.ticket for x in b.pending_orders()}
    sl = b.send(mk_order(cid="ord-stplim01", typ=OrderType.STOP_LIMIT, price=2640.0, stop_limit_price=2641.0))
    assert not sl.ok and "stop-limit" in sl.message
    assert fake.sig_failures == []


def test_position_sl_tp_create_change_and_remove(fake, made):
    b = make(fake, made)
    b.connect()
    r = b.send(mk_order(cid="ord-nosltp01"))
    pid = r.position_ticket
    assert b.positions()[0].sl is None
    assert b.modify_position(pid, 2640.0, None).ok  # creates the SLTP order
    assert b.positions()[0].sl == pytest.approx(2640.0) and b.positions()[0].tp is None
    assert b.modify_position(pid, 2642.5, 2670.0).ok  # PATCH
    assert (b.positions()[0].sl, b.positions()[0].tp) == (pytest.approx(2642.5), pytest.approx(2670.0))
    assert b.modify_position(pid, None, None).ok  # cancels the SLTP order
    assert (b.positions()[0].sl, b.positions()[0].tp) == (None, None)
    assert not b.modify_position(999, 1.0, None).ok


def test_partial_then_full_close_and_deals(fake, made):
    b = make(fake, made)
    b.connect()
    r = b.send(mk_order(cid="ord-close001", vol=0.30))
    pid = r.position_ticket
    fake.set_price("XAUUSDm", 2655.00, 2655.20)
    p1 = b.close_position(pid, 0.10)
    assert p1.ok and p1.fill_price == pytest.approx(2655.00) and p1.volume == pytest.approx(0.10)
    assert any(m == "DELETE" and "volume=0.10" in p for m, p in fake.requests)
    assert b.positions()[0].volume == pytest.approx(0.20)
    p2 = b.close_position(pid)
    assert p2.ok and b.positions() == []
    deals = b.deals(int(time.time() * 1000) - 3_600_000, int(time.time() * 1000) + 60_000)
    ins = [d for d in deals if d.entry == "in"]
    outs = [d for d in deals if d.entry == "out"]
    assert len(ins) == 1 and len(outs) == 2
    assert ins[0].comment == "ord-close001" and ins[0].position_id == pid and ins[0].side is Side.BUY
    assert sum(d.profit for d in outs) == pytest.approx(0.30 * 4.80 * 100)
    assert all(d.commission == pytest.approx(-0.5) for d in deals)


def test_async_rejection_is_a_failed_result(fake, made):
    b = make(fake, made)
    b.connect()
    fake.reject_next = (5006, "TRADING_RULE_INSUFFICIENT_MARGIN")
    r = b.send(mk_order(cid="ord-reject01"))
    assert not r.ok and r.retcode == 5006 and "INSUFFICIENT_MARGIN" in r.message
    assert b.positions() == []


def test_rate_limited_reads_retry_and_orders_do_not(fake, made):
    b = make(fake, made)
    b.connect()
    fake.rate_limit_next["/snapshot"] = 1
    b._ws_snapshot = False  # force a REST read
    b._rest_at = -1e9
    assert b.positions() == []  # the 429 was waited out and retried
    fake.rate_limit_next["/positions"] = 1
    r = b.send(mk_order(cid="ord-rate0001"))
    assert not r.ok and r.retcode == 3015 and fake.executions == 0  # not executed, not retried on its own


def test_timeout_after_execution_never_duplicates(fake, made):
    b = make(fake, made)
    b.connect()
    fake.events_on = False  # nothing arrives on the stream either
    fake.lose_reply_after_exec = 1
    r = b.send(mk_order(cid="ord-lost0001"))
    assert r.ok and r.position_ticket, r
    assert "confirmed from account state" in r.message
    assert fake.executions == 1
    assert [p.comment for p in b.positions()] == ["ord-lost0001"]


def test_timeout_before_execution_resends_with_the_same_key_once(fake, made):
    b = make(fake, made)
    b.connect()
    fake.lose_reply_before_exec = 1
    r = b.send(mk_order(cid="ord-lost0002"))
    assert r.ok and fake.executions == 1
    keys = [k for k in fake.idem]
    assert keys == ["ord-lost0002"]


def test_unknown_outcome_raises_and_is_tagged_when_it_shows_up(fake, made):
    b = make(fake, made, order_wait_s=0.5)
    b.connect()
    fake.lose_reply_before_exec = 2  # the first request and its same-key resend are both lost
    with pytest.raises(BrokerError, match="outcome unknown"):
        b.send(mk_order(cid="ord-unknown1"))
    assert fake.executions == 0 and "ord-unknown1" in b._unresolved
    # later the same request does execute (e.g. sent from another client with the same key): it gets the tag
    fake.lose_reply_before_exec = 0
    b._mutate_once("openPosition", "POST", b._path("/v1/trading/accounts/{a}/positions"),
                   b._unresolved["ord-unknown1"]["body"], "ord-unknown1")
    assert until(lambda: [p.comment for p in b.positions()] == ["ord-unknown1"])


def test_result_from_operation_status_when_events_are_down(fake, made):
    b = make(fake, made)
    b.connect()
    fake.events_on = False
    r = b.send(mk_order(cid="ord-opstat01"))
    assert r.ok and r.position_ticket and fake.executions == 1
    assert any("/operations/" in p for _, p in fake.requests)


def test_tick_stream_reconnects_and_resubscribes(fake, made):
    b = make(fake, made)
    b.connect()
    assert b.tick("XAUUSDm").bid == 2650.00
    opens = b._tick_stream.opens
    fake.drop_all()
    assert until(lambda: b._tick_stream.opens > opens and b._tick_stream.connected)
    assert until(lambda: b._ws_ok())  # events stream got a fresh snapshot too
    fake.set_price("XAUUSDm", 2661.00, 2661.20)
    assert until(lambda: b.tick("XAUUSDm").bid == 2661.00)
    tick_conn = [c for c in fake.conns if c.path.endswith("/ws/ticks")][-1]
    assert any("XAUUSDm" in (m.get("subscribe") or {}).get("instruments", []) for m in tick_conn.sent)
    assert fake.sig_failures == []


def test_deal_history_is_chunked_clamped_and_paged(made):
    f = FakeExness(deal_page=2)
    b = make(f, made)
    b.connect()
    for i in range(5):
        assert b.send(mk_order(cid=f"ord-page000{i}", vol=0.01)).ok
    now = int(time.time() * 1000)
    deals = b.deals(now - 90 * 86_400_000, now + 60_000)  # 90 days asked: clamped to 30, cut in 7-day windows
    assert len([d for d in deals if d.entry == "in"]) == 5
    hist = [p for m, p in f.requests if "/history/" in p]
    assert any("cursor=" in p for p in hist) and len([p for p in hist if "from=" in p]) == 5
    assert f.sig_failures == []


def test_bars_native_and_aggregated(fake, made):
    b = make(fake, made)
    b.connect()
    now = int(time.time() * 1000)
    m1 = b.bars("XAUUSDm", "1", now - 3_600_000, now, 0)
    assert len(m1) >= 59 and all(m1[i].time < m1[i + 1].time for i in range(len(m1) - 1))
    m2 = b.bars("XAUUSDm", "2", now - 3_600_000, now, 0)
    assert m2 and all(x.time % 120_000 == 0 for x in m2)
    last = b.bars("XAUUSDm", "60", None, None, 5)
    assert len(last) == 5
    secs = b.ticks("XAUUSDm", now - 30_000, now, 0)
    assert secs and all(secs[i][0] <= secs[i + 1][0] for i in range(len(secs) - 1))


def test_worker_takes_credentials_only_from_the_credential_store(fake, monkeypatch, tmp_path):
    from tt_engine import secrets
    from tt_engine.brokers import worker
    monkeypatch.setenv("TT_DATA_DIR", str(tmp_path))
    store = {"exness_api:ex1": fake.credentials()}
    monkeypatch.setattr(secrets, "get_secret", lambda ref: store.get(ref))
    spec = {"platform": "exness_api", "options": {"account_id": ACCOUNT, "gateway_url": GATEWAY, "environment": "demo",
                                                   "account_kind": "demo", "allow_live_trading": False, "allowed_symbols": [],
                                                   "credential_ref": "exness_api:ex1", "terminal_account_id": "ex1"}}
    b = worker.build_adapter(spec)
    try:
        assert b.signer.api_key == API_KEY
    finally:
        b.shutdown()
    bad = {**spec, "options": {**spec["options"], "credential_ref": "mt5:ex1"}}
    with pytest.raises(BrokerError):
        worker.build_adapter(bad)
    with pytest.raises(BrokerError, match="no Exness API key"):
        ex.parse_credentials(None)


# ----- through the engine and the risk engine -------------------------------------------------------
def make_engine(fake, made):
    cfg = AccountConfig(id="ex1", name="Exness demo", platform="exness_api", kind="demo", login=int(ACCOUNT),
                        api_host=GATEWAY, credential_ref="exness_api:ex1", symbol_map={"XAUUSD": "XAUUSDm"})

    def factory(c):
        return InProcessWorker(make(fake, made))

    return Engine(Settings(accounts=[cfg]), Store(":memory:"), factory)


def test_engine_places_through_risk_and_journals_the_trade(fake, made):
    async def go():
        eng = make_engine(fake, made)
        await eng.start(poll=False)
        rt = eng.rt("ex1")
        assert rt.status == "connected", rt.error
        req = OrderRequest(client_order_id="ord-e2e00001", account_id="ex1", symbol="XAUUSD", side=Side.BUY,
                           risk_pct=1.0, sl=2645.20, tp=2660.20)
        r = await eng.place(req)
        assert r["ok"], r
        assert r["decision"]["volume"] == pytest.approx(0.20)  # 1% of 10,000 over a 5.00 stop at $100/lot/$1
        assert len(rt.positions) == 1 and rt.positions[0].sl == pytest.approx(2645.2)
        pid = str(rt.positions[0].ticket)
        fake.set_price("XAUUSDm", 2645.20, 2645.40)
        fake.close_at(pid, 2645.20)
        assert until(lambda: not b_positions(eng))
        await eng.refresh("ex1")
        await eng.sync_deals("ex1")
        t = journal.list_trades(eng.store, "ex1")[0]
        assert t["status"] == "closed"
        assert t["net"] == pytest.approx(-101.0)  # -100 loss and 2 x 0.50 commission
        assert t["r_multiple"] == pytest.approx(-1.01)
        await eng.stop()
    asyncio.run(go())


def b_positions(eng):
    return eng.rt("ex1").worker.adapter._positions


def test_blocked_order_never_reaches_the_api(fake, made):
    async def go():
        eng = make_engine(fake, made)
        await eng.start(poll=False)
        req = OrderRequest(client_order_id="ord-e2e00002", account_id="ex1", symbol="XAUUSD", side=Side.BUY,
                           risk_pct=1.0)  # no stop loss: the risk engine requires one
        r = await eng.place(req)
        assert not r["ok"] and r["decision"]["reasons"]
        big = OrderRequest(client_order_id="ord-e2e00003", account_id="ex1", symbol="XAUUSD", side=Side.BUY,
                           volume=5.0, sl=2600.0)  # 5 lots x $50 stop = $25,000 > 1%
        r2 = await eng.place(big)
        assert not r2["ok"]
        assert fake.executions == 0
        assert not any(m == "POST" for m, _ in fake.requests)
        await eng.stop()
    asyncio.run(go())


def test_real_websocket_client_wrapper(monkeypatch):
    """The production WebSocket wrapper against a local websockets server: signed headers and the
    subprotocol reach the server, recv times out cleanly and a server close becomes ConnectionError."""
    import threading
    from websockets.sync.server import serve

    for k in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
        monkeypatch.delenv(k, raising=False)
    seen = {}

    def handler(ws):
        seen["headers"] = ws.request.headers
        seen["subprotocol"] = ws.subprotocol
        seen["first"] = ws.recv()
        ws.send('{"instrument":"XAUUSDm","bid":1.0,"ask":1.1,"timestamp":"2026-12-21T00:00:00+00:00"}')
        ws.recv()  # wait for the client to ask for the close
        ws.close()

    with serve(handler, "127.0.0.1", 0, subprotocols=[ex.WS_SUBPROTOCOL]) as server:
        port = server.socket.getsockname()[1]
        th = threading.Thread(target=server.serve_forever, daemon=True)
        th.start()
        hdrs = ex.Signer("exnsk-synthetic-example", VECTOR_HEX).headers("GET", "/v1/server-events/accounts/1/ws/ticks")
        hdrs["User-Agent"] = ex.USER_AGENT
        c = ex.default_ws_connect(f"ws://127.0.0.1:{port}/v1/server-events/accounts/1/ws/ticks", hdrs, 5.0)
        c.send('{"id":"t1","subscribe":{"event":"ticks","instruments":["XAUUSDm"]}}')
        assert json.loads(c.recv(2.0))["instrument"] == "XAUUSDm"
        with pytest.raises(TimeoutError):
            c.recv(0.1)
        c.send("bye")
        with pytest.raises(ConnectionError):
            c.recv(2.0)
        c.close()
        server.shutdown()
    assert seen["subprotocol"] == ex.WS_SUBPROTOCOL
    assert seen["headers"]["EXN-API-KEY"] == "exnsk-synthetic-example" and seen["headers"]["EXN-IDEMPOTENCY-KEY"] == ""
    assert seen["headers"]["User-Agent"] == ex.USER_AGENT
    assert json.loads(seen["first"])["subscribe"]["event"] == "ticks"


def test_closed_market_tick_falls_back_to_candles_at_most_every_10s(fake, made):
    b = make(fake, made)
    b.connect()
    fake.prices.pop("GBPJPYm")  # no live quote and the candle reply is synthetic
    fake.prices["GBPJPYm"] = (190.0, 190.03)
    with b._lock:
        b._ticks.pop("GBPJPYm", None)
    b._tick_stream.stop()  # stream down: no waiting, straight to the candle fallback
    b._tick_stream.connected = False
    n0 = sum(1 for _, p in fake.requests if "/candles" in p)
    t1 = b.tick("GBPJPYm")
    t2 = b.tick("GBPJPYm")
    assert t1.bid == 190.0 and t2 == t1
    assert sum(1 for _, p in fake.requests if "/candles" in p) == n0 + 1
