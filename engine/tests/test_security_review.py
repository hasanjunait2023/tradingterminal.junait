"""Final security review fixes (money safety first). One or more tests per finding:

H1 trade manager: an unknown partial close is never fired twice; stable close idempotency key; L7 rules lock
H2 Exness: unresolved requests persisted before sending, hard deadline under the worker timeout,
   reconcile never calls an order "not executed" while an untagged look-alike position is open
H3 no secret (Telegram bot token, API keys) reaches engine.log
H4 Exness swap fees are never counted twice across overlapping deal syncs
L4 503 without an API error body is "outcome unknown"; L5 old unresolved entries of any kind expire;
L6 lost-reply effect checks match direction (pending) and creation time (market)
M1 one slow account never stalls the poll (and equity guard) of the others
M5 concurrent refresh / closed-trade feed / kill switch never lose a risk-state change
M4 restore keeps the current risk state, refuses while locked, never loosens the risk ceiling
L2 modify body SL/TP must be > 0; L3 client order id pattern; L11 flatten waits for an order in flight
"""
import asyncio
import json
import logging
import time

import httpx
import pytest

from tt_engine import backup
from tt_engine import trade_manager as tm
from tt_engine.brokers import exness_api as ex
from tt_engine.brokers.base import BrokerError, BrokerOrder
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings, default_settings, load_settings, save_settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, Deal, OrderType, RiskProfile, Side
from tt_engine.risk import RiskState
from tt_engine.trade_manager import ManageRules

from test_exness_api_fake import ACCOUNT, API_KEY, GATEWAY, FakeExness, _iso

LOOSE = RiskProfile(daily_loss_pct=50, max_dd_pct=50, max_open_risk_pct=50, risk_per_trade_pct=50)


def run(coro):
    return asyncio.run(coro)


def new_sim():
    sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=400, seed=5)
    sim.set_price("XAUUSD", 2650.00, 2650.20)
    return sim


def engine_on(sims, risk=LOOSE):
    if not isinstance(sims, dict):
        sims = {"a": sims}
    accs = [AccountConfig(id=k, name=k.upper(), platform="sim", kind="demo", risk=risk) for k in sims]
    return Engine(Settings(accounts=accs), Store(":memory:"), lambda cfg: InProcessWorker(sims[cfg.id]))


def open_pos(sim, side=Side.BUY, volume=1.0, sl=2645.20, cid="pos-1", comment=None):
    r = sim.send(BrokerOrder(client_order_id=cid, symbol="XAUUSD", side=side, type=OrderType.MARKET, volume=volume,
                             sl=sl, comment=cid if comment is None else comment))
    assert r.ok
    return r.position_ticket


def pos_of(eng, ticket, acc="a"):
    return next((p for p in eng.rt(acc).positions if p.ticket == ticket), None)


def age_pending(eng, ticket, secs, acc="a"):
    """Make the in-flight partial close look `secs` old (the live tick stays fresh)."""
    st = tm.ManageState.model_validate_json(eng.manager._row(acc, ticket)["state"])
    st.tp_pending = {**st.tp_pending, "t": now_ms() - secs * 1000}
    st.backoff_until_ms = {}
    eng.manager._save_state(acc, ticket, st)


# ===== H1: trade manager partial close with an unknown outcome =========================================
def _tp_engine(monkeypatch, executes=False, raises=1):
    sim = new_sim()
    eng = engine_on(sim)
    calls = []
    real_close = eng.close

    async def flaky_close(acc, ticket, volume=None, idempotency_key=None):
        calls.append((ticket, volume, idempotency_key))
        if len(calls) <= raises:
            if executes:
                sim.close_position(ticket, volume)
            raise BrokerError("outcome unknown: no reply")
        return await real_close(acc, ticket, volume, idempotency_key=idempotency_key)

    monkeypatch.setattr(eng, "close", flaky_close)
    return sim, eng, calls


async def _pass(eng):
    await eng.refresh("a")
    assert await eng.manager.run_once()


def test_h1_unknown_close_of_the_last_level_is_never_fired_again_on_elapsed_time(monkeypatch):
    async def go():
        sim, eng, calls = _tp_engine(monkeypatch)
        await eng.start(poll=False)
        t = open_pos(sim, volume=1.0)  # 1 R = 5.00
        await eng.manager.set_rules("a", t, ManageRules.model_validate({"take_profits": [{"r": 1, "percent": 100}]}))
        sim.set_price("XAUUSD", 2655.30, 2655.50)
        await _pass(eng)
        assert len(calls) == 1 and calls[0][1] is None  # the last level closes the rest
        st = eng.manager.get("a", t)["state"]
        assert st["tp_pending"] and st["tp_pending"]["unknown"] is True
        for secs in (6, 20, 59):  # the old code cleared the pending after 5 s and fired the same level again
            age_pending(eng, t, secs)
            await _pass(eng)
            assert len(calls) == 1, f"re-fired after {secs}s"
            assert eng.manager.get("a", t)["state"]["tp_pending"]
        age_pending(eng, t, 61)  # deals show no close for the ticket: that close did not happen, try again
        await _pass(eng)
        assert len(calls) == 2
        assert pos_of(eng, t) is None  # the retry went through
        assert calls[0][2] and calls[1][2] and calls[0][2] != calls[1][2]  # a new attempt gets a new key
    run(go())


def test_h1_stop_loss_tightening_goes_on_while_a_close_is_unconfirmed(monkeypatch):
    async def go():
        sim, eng, calls = _tp_engine(monkeypatch)
        await eng.start(poll=False)
        t = open_pos(sim, volume=1.0)
        await eng.manager.set_rules("a", t, ManageRules.model_validate(
            {"take_profits": [{"r": 1, "percent": 100}], "trailing": {"mode": "pips", "distance_pips": 10}}))
        sim.set_price("XAUUSD", 2655.30, 2655.50)
        await _pass(eng)
        assert len(calls) == 1 and eng.manager.get("a", t)["state"]["tp_pending"]
        sim.set_price("XAUUSD", 2658.00, 2658.20)
        await _pass(eng)
        assert len(calls) == 1 and pos_of(eng, t).sl == pytest.approx(2657.0)  # trailed, no second close
    run(go())


def test_h1_unknown_close_that_did_execute_is_confirmed_by_volume(monkeypatch):
    async def go():
        sim, eng, calls = _tp_engine(monkeypatch, executes=True)
        await eng.start(poll=False)
        t = open_pos(sim, volume=1.0)
        await eng.manager.set_rules("a", t, ManageRules.model_validate(
            {"take_profits": [{"r": 1, "percent": 50}, {"r": 3, "percent": 50}]}))
        sim.set_price("XAUUSD", 2655.30, 2655.50)
        for _ in range(3):
            await _pass(eng)
        assert len(calls) == 1
        assert pos_of(eng, t).volume == pytest.approx(0.5)
        st = eng.manager.get("a", t)["state"]
        assert st["tps_done"] == [0] and st["tp_pending"] is None
    run(go())


def test_h1_a_close_deal_found_after_60s_settles_the_level_without_a_second_close(monkeypatch):
    async def go():
        sim, eng, calls = _tp_engine(monkeypatch)
        await eng.start(poll=False)
        t = open_pos(sim, volume=1.0)
        await eng.manager.set_rules("a", t, ManageRules.model_validate(
            {"take_profits": [{"r": 1, "percent": 50}, {"r": 3, "percent": 50}]}))
        sim.set_price("XAUUSD", 2655.30, 2655.50)
        await _pass(eng)
        real_call = eng._call

        async def call(rt, method, *a, **kw):
            if method == "deals":
                return [Deal(deal_id=99, position_id=t, order_ticket=0, symbol="XAUUSD", side=Side.SELL, entry="out",
                             volume=0.5, price=2655.3, time_ms=now_ms())]
            return await real_call(rt, method, *a, **kw)

        monkeypatch.setattr(eng, "_call", call)
        age_pending(eng, t, 61)
        await _pass(eng)
        assert len(calls) == 1
        st = eng.manager.get("a", t)["state"]
        assert st["tps_done"] == [0] and st["tp_pending"] is None
    run(go())


def test_h1_close_idempotency_key_is_stable_per_level_and_reaches_the_broker(monkeypatch):
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        seen = []
        real = sim.close_position

        def close_position(ticket, volume=None, deviation_points=20, idempotency_key=None):
            seen.append(idempotency_key)
            return real(ticket, volume, deviation_points)

        monkeypatch.setattr(sim, "close_position", close_position)
        await eng.start(poll=False)
        t = open_pos(sim, volume=1.0)
        await eng.manager.set_rules("a", t, ManageRules.model_validate({"take_profits": [{"r": 1, "percent": 50}]}))
        sim.set_price("XAUUSD", 2655.30, 2655.50)
        await _pass(eng)
        assert seen == [f"tt-tp-a-{t}-0"]
        # a manual close (no key) still works on every adapter
        assert (await eng.close("a", t))["ok"] and seen[-1] is None
    run(go())


def test_h1_exness_close_uses_the_given_idempotency_key():
    fake = FakeExness()
    b = _mk_exness(fake)
    try:
        b.connect()
        pid = b.send(_order(cid="ord-tpkey001", vol=0.30)).position_ticket
        r = b.close_position(pid, 0.10, idempotency_key="tt-tp-a-1-0")
        assert r.ok and "tt-tp-a-1-0" in fake.idem
        # the same key again (an unknown outcome re-sent) is never executed twice
        before = len(fake.deals)
        b.close_position(pid, 0.10, idempotency_key="tt-tp-a-1-0")
        assert len(fake.deals) == before
    finally:
        b.shutdown()


def test_l7_set_rules_and_remove_wait_for_a_running_pass():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        t = open_pos(sim)
        rules = ManageRules.model_validate({"break_even": {"trigger_pips": 30}})
        async with eng.manager._lock:  # a pass is running
            task = asyncio.create_task(eng.manager.set_rules("a", t, rules))
            await asyncio.sleep(0.05)
            assert not task.done()
        await task
        assert eng.manager.get("a", t)["active"]
        async with eng.manager._lock:
            rm = asyncio.create_task(eng.manager.remove("a", t))
            await asyncio.sleep(0.05)
            assert not rm.done()
        assert await rm is True
        assert not eng.manager.get("a", t)["active"]
    run(go())


def test_l7_default_rules_still_attach_inside_a_pass():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        eng.manager.set_defaults("a", ManageRules.model_validate({"break_even": {"trigger_pips": 30}}))
        sim.set_time(now_ms() + 2_000)
        t = open_pos(sim)
        await _pass(eng)  # would deadlock if _apply_defaults took the lock again
        assert eng.manager.get("a", t)["active"]
    run(asyncio.wait_for(go(), 10))


# ===== Exness helpers ===================================================================================
def _mk_exness(fake, transport=None, **kw):
    b = ex.ExnessApiBroker(account_id=ACCOUNT, api_key=API_KEY, private_key=fake.private_hex, gateway_url=GATEWAY,
                           transport=transport or httpx.MockTransport(fake.handler), ws_connect=fake.ws_connect,
                           order_wait_s=kw.pop("order_wait_s", 3.0), **kw)
    b.ws_backoff_s = 0.05
    return b


def _order(cid="ord-00000001", sym="XAUUSDm", side=Side.BUY, typ=OrderType.MARKET, vol=0.10, **kw):
    return BrokerOrder(client_order_id=cid, symbol=sym, side=side, type=typ, volume=vol, comment=cid[:31], **kw)


# ===== H2 ==============================================================================================
def test_h2_request_is_persisted_as_unresolved_before_it_is_sent_and_cleared_on_a_result(tmp_path):
    fake = FakeExness()
    path = tmp_path / "tags.json"
    b = _mk_exness(fake, tag_store_path=path)
    try:
        b.connect()
        seen = []
        real = b._mutate_once

        def mutate(op, method, path_q, body, idem, *a, **kw):
            data = json.loads(path.read_text())
            seen.append((idem in data["idem"], idem in data["unresolved"],
                         (data["unresolved"].get(idem) or {}).get("kind")))
            return real(op, method, path_q, body, idem, *a, **kw)

        b._mutate_once = mutate
        r = b.send(_order(cid="ord-persist1"))
        assert r.ok
        assert seen == [(True, True, "market")]  # a crash mid-request still leaves the record on disk
        assert "ord-persist1" not in b._unresolved
        assert "ord-persist1" not in json.loads(path.read_text())["unresolved"]
        # a definite refusal clears it too
        fake.rate_limit_next["/positions"] = 1
        r2 = b.send(_order(cid="ord-persist2"))
        assert not r2.ok and "ord-persist2" not in b._unresolved
    finally:
        b.shutdown()


def test_h2_run_has_a_hard_deadline_below_the_worker_call_timeout():
    fake = FakeExness()
    b = _mk_exness(fake, order_wait_s=20.0)
    try:
        b.connect()
        b.run_deadline_s = 0.6
        fake.events_on = False
        real_get = b._get

        def get(op, path_q, *a, **kw):
            if op == "getOperationStatus":
                return {"status": "accepted"}  # never final
            return real_get(op, path_q, *a, **kw)

        b._get = get
        t0 = time.monotonic()
        with pytest.raises(BrokerError, match="outcome unknown"):
            b.send(_order(cid="ord-deadln01"))
        assert time.monotonic() - t0 < 3.0  # not order_wait_s
        assert "ord-deadln01" in b._unresolved
    finally:
        b.shutdown()


def test_h2_no_resend_once_the_deadline_has_passed():
    fake = FakeExness()
    b = _mk_exness(fake)
    try:
        b.connect()
        b.run_deadline_s = 0.2
        n = []

        def mutate(*a, **kw):
            n.append(1)
            time.sleep(0.3)
            raise ex.OutcomeUnknown("no reply")

        b._mutate_once = mutate
        with pytest.raises(BrokerError, match="outcome unknown"):
            b.send(_order(cid="ord-deadln02"))
        assert len(n) == 1
    finally:
        b.shutdown()


def test_h2_worker_call_timeout_is_above_the_adapter_deadline():
    from tt_engine.engine import default_worker_factory

    cfg = AccountConfig(id="ex1", name="EX", platform="exness_api", kind="demo", login=123456,
                        api_host="https://gateway.exness-api.com", credential_ref="exness_api:ex1")
    w = default_worker_factory(cfg)
    assert w.call_timeout_s >= ex.RUN_DEADLINE_S + 10
    assert ex.RUN_DEADLINE_S <= 40


def test_h2_reconcile_keeps_unknown_while_an_untagged_lookalike_position_is_open():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        created = now_ms() - 180_000

        def add(cid, side="buy"):
            eng.store.execute(
                "INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,status,source,"
                "created_ms) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (cid, "a", "XAUUSD", "XAUUSD", side, "market", 1.0, "unknown", "manual", created))

        add("ord-unknown01")
        open_pos(sim, comment="")  # same symbol and side, opened after the order was sent, no tag
        await eng.refresh("a")
        st = eng.store.one("SELECT status FROM orders WHERE client_order_id='ord-unknown01'")["status"]
        assert st == "unknown"
        add("ord-unknown02", side="sell")  # nothing that could be it: not executed
        await eng.refresh("a")
        st2 = eng.store.one("SELECT status FROM orders WHERE client_order_id='ord-unknown02'")["status"]
        assert st2 == "not_executed"
    run(go())


# ===== H3 ==============================================================================================
def test_h3_telegram_bot_token_never_reaches_engine_log(tmp_path):
    from tt_engine.__main__ import setup_logging
    from tt_engine.alerts import AlertService

    root = logging.getLogger()
    saved_handlers, saved_level = list(root.handlers), root.level
    saved = {n: logging.getLogger(n).level for n in ("httpx", "httpcore")}
    token = "123456789:AAH-secret_TokenValue0123456789abcd"
    try:
        setup_logging(tmp_path)
        client = httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"ok": True})))
        svc = AlertService(Store(":memory:"), lambda *a: [], lambda e: None, http=client)

        async def go():
            ok = await svc._post(f"https://api.telegram.org/bot{token}/sendMessage", {"chat_id": 1, "text": "x"})
            await client.aclose()
            return ok

        assert run(go())
        logging.getLogger("tt.test").warning("provider failed with key sk-ant-api03-abcdefghijklmnopqrstuv and "
                                             "exnsk-0123456789abcdef and url https://api.telegram.org/bot%s/x", token)
        for h in root.handlers:
            h.flush()
        text = (tmp_path / "engine.log").read_text(encoding="utf-8")
        assert "/bot" not in text.replace("/bot[redacted]", "")
        assert token not in text and "AAH-secret" not in text
        assert "sk-ant-api03-abcdefghijklmnopqrstuv" not in text and "exnsk-0123456789abcdef" not in text
        assert "provider failed" in text  # the line itself is kept
    finally:
        for h in list(root.handlers):
            if h not in saved_handlers:
                root.removeHandler(h)
                h.close()
        root.setLevel(saved_level)
        for n, lv in saved.items():
            logging.getLogger(n).setLevel(lv)


# ===== H4 ==============================================================================================
def test_h4_swap_is_counted_once_across_overlapping_syncs():
    fake = FakeExness()
    b = _mk_exness(fake)
    try:
        b.connect()
        pid = b.send(_order(cid="ord-swap0001", vol=0.10)).position_ticket
        fake.deals.append({"deal_id": "777001", "position_id": str(pid), "type": "swap_fee", "instrument": "XAUUSDm",
                           "profit": {"amount": "-1.00", "currency": "USD"}, "create_time": _iso(now_ms())})
        now = now_ms()
        for i in range(6):  # the journal loop syncs every 10 s with a one-day overlap
            b.deals(now - 86_400_000 - i * 1000, now + 60_000)
        assert b.close_position(pid).ok
        for _ in range(2):
            outs = [d for d in b.deals(now - 86_400_000, now_ms() + 60_000) if d.entry == "out"]
            assert len(outs) == 1 and outs[0].swap == pytest.approx(-1.00)
    finally:
        b.shutdown()


# ===== L4 / L5 / L6 ======================================================================================
def test_l4_503_without_an_api_error_body_is_outcome_unknown():
    fake = FakeExness()
    mode = {"body": None}

    def handler(req):
        if req.method != "GET" and mode["body"] is not None:
            return mode["body"]
        return fake.handler(req)

    b = _mk_exness(fake, transport=httpx.MockTransport(handler))
    try:
        b.connect()
        path = b._path("/v1/trading/accounts/{a}/positions")
        body = {"instrument": "XAUUSDm", "side": "buy", "volume": "0.10"}
        mode["body"] = httpx.Response(503, text="Service Unavailable", headers={"content-type": "text/html"})
        with pytest.raises(ex.OutcomeUnknown):
            b._mutate_once("openPosition", "POST", path, body, "ord-l4000001")
        mode["body"] = httpx.Response(503, json={"code": 2, "error_message": "SYSTEM_TEMPORARY_UNAVAILABLE"})
        with pytest.raises(ex.ExnessApiError):  # a documented API refusal: not executed
            b._mutate_once("openPosition", "POST", path, body, "ord-l4000002")
    finally:
        b.shutdown()


def test_l5_old_unresolved_entries_of_any_kind_expire():
    fake = FakeExness()
    b = _mk_exness(fake, start_streams=False)
    old = int(time.time() * 1000) - 25 * 3_600_000
    b._unresolved = {"k-modify": {"tag": "", "op": None, "kind": "modify", "body": {}, "t_ms": old},
                     "k-close": {"tag": "", "op": None, "kind": "close", "body": {}, "t_ms": old},
                     "k-fresh": {"tag": "", "op": None, "kind": "close", "body": {}, "t_ms": int(time.time() * 1000)}}
    b._tag_unclaimed()
    assert set(b._unresolved) == {"k-fresh"}
    b.shutdown()


def _lose_first(fake, inject):
    state = {"n": 0}

    def handler(req):
        if req.method == "POST" and state["n"] == 0:
            state["n"] += 1
            with fake.lock:
                inject()
            raise httpx.ReadTimeout("lost before execution", request=req)
        return fake.handler(req)
    return handler


def test_l6_lost_reply_never_claims_an_opposite_pending_order():
    fake = FakeExness()

    def foreign():
        fake.orders["5551"] = {"order_id": "5551", "order_type": "limit", "state": "placed", "direction": "sell",
                               "instrument": "XAUUSDm", "price": "2640.000", "volume": "0.10",
                               "create_time": _iso(now_ms())}

    b = _mk_exness(fake, transport=httpx.MockTransport(_lose_first(fake, foreign)))
    try:
        b.connect()
        fake.events_on = False
        r = b.send(_order(cid="ord-l6pend01", typ=OrderType.LIMIT, price=2640.0))
        assert r.ok and r.order_ticket and r.order_ticket != 5551
        assert fake.executions == 1
    finally:
        b.shutdown()


def test_l6_lost_reply_never_claims_an_older_market_position():
    fake = FakeExness()

    def foreign():
        fake.positions["6661"] = {"position_id": "6661", "direction": "buy", "instrument": "XAUUSDm", "volume": "0.10",
                                  "open_price": "2650.2", "state": "open", "create_time": _iso(now_ms() - 120_000)}

    b = _mk_exness(fake, transport=httpx.MockTransport(_lose_first(fake, foreign)))
    try:
        b.connect()
        fake.events_on = False
        r = b.send(_order(cid="ord-l6mkt001"))
        assert r.ok and r.position_ticket and r.position_ticket != 6661
        assert fake.executions == 1
    finally:
        b.shutdown()


# ===== M1 ==============================================================================================
def test_m1_a_slow_account_does_not_stall_the_others():
    async def go():
        sims = {"a": new_sim(), "b": new_sim()}
        eng = engine_on(sims)
        await eng.start(poll=False)
        eng.POLL_ACCOUNT_WAIT_S = 0.3
        stuck = asyncio.Event()
        slow_w = eng.rt("a").worker
        real = slow_w.acall

        async def slow(method, *a, **kw):
            if method == "account_info":
                await stuck.wait()
            return await real(method, *a, **kw)

        slow_w.acall = slow
        n = {"b": 0}
        real_b = sims["b"].account_info

        def count():
            n["b"] += 1
            return real_b()

        sims["b"].account_info = count
        t0 = time.monotonic()
        await asyncio.wait_for(eng._poll_once(), 5)
        for _ in range(5):
            await asyncio.wait_for(eng._poll_once(), 5)
        assert n["b"] >= 6
        assert time.monotonic() - t0 < 2.0  # one short wait for the stuck account, then no more
        stuck.set()
        await asyncio.sleep(0.05)
        await eng.stop()
    run(go())


# ===== M5 ==============================================================================================
def test_m5_a_loss_streak_pause_is_not_lost_to_a_concurrent_refresh(monkeypatch):
    async def go():
        sim = new_sim()
        eng = engine_on(sim, risk=LOOSE.model_copy(update={"max_losses_in_row": 1, "pause_minutes": 60}))
        await eng.start(poll=False)
        rt = eng.rt("a")
        rt.state = rt.state.model_copy(update={"day_key": "2000-01-01"})  # force a day roll: refresh awaits
        entered, release = asyncio.Event(), asyncio.Event()
        real = eng._realized_since

        async def slow(rt_, start, end=None):
            entered.set()
            await release.wait()
            return await real(rt_, start, end)

        monkeypatch.setattr(eng, "_realized_since", slow)
        ref = asyncio.create_task(eng.refresh("a"))
        await entered.wait()
        now = now_ms()
        feed = asyncio.create_task(eng._feed_closes(rt, [{"symbol": "XAUUSD", "net": -10.0, "close_ms": now,
                                                           "position_id": 42}]))
        kill = asyncio.create_task(eng.set_kill_switch("a", True))
        await asyncio.sleep(0.05)
        release.set()
        await asyncio.gather(ref, feed, kill)
        assert rt.state.pause_until_ms > now and rt.state.kill_switch
        saved = RiskState.model_validate_json(eng.store.one("SELECT state FROM risk_state WHERE account_id='a'")["state"])
        assert saved.pause_until_ms > now and saved.kill_switch
    run(asyncio.wait_for(go(), 10))


# ===== M4 ==============================================================================================
@pytest.fixture()
def folder(tmp_path):
    store = Store(tmp_path / "terminal.db")
    sfile = tmp_path / "settings.json"
    save_settings(default_settings(), sfile)
    yield tmp_path, store, sfile
    store.close()


def _put_state(store, acc, **kw):
    st = RiskState(**kw)
    store.execute("INSERT INTO risk_state(account_id,state,updated_ms) VALUES(?,?,?) ON CONFLICT(account_id) DO UPDATE "
                  "SET state=excluded.state, updated_ms=excluded.updated_ms", (acc, st.model_dump_json(), now_ms()))


def _get_state(store, acc):
    row = store.one("SELECT state FROM risk_state WHERE account_id=?", (acc,))
    return RiskState.model_validate_json(row["state"]) if row else None


def test_m4_restore_keeps_the_current_risk_state(folder):
    base, store, sfile = folder
    root = backup.backups_root(base)
    _put_state(store, "a0", loss_streak=0, peak_equity=10_000)
    made = backup.make_backup(store.path, sfile, root, "manual")
    pause = now_ms() + 3_600_000
    _put_state(store, "a0", loss_streak=4, pause_until_ms=pause, peak_equity=12_000)
    _put_state(store, "a1", peak_equity=5_000)
    backup.restore(store, sfile, root, made["name"])
    s0, s1 = _get_state(store, "a0"), _get_state(store, "a1")
    assert s0.loss_streak == 4 and s0.pause_until_ms == pause and s0.peak_equity == 12_000
    assert s1 is not None and s1.peak_equity == 5_000


@pytest.mark.parametrize("kw,match", [({"locked": True, "lock_reason": "daily loss"}, "locked"),
                                      ({"kill_switch": True}, "kill switch")])
def test_m4_restore_refused_while_an_account_is_locked_or_killed(folder, kw, match):
    base, store, sfile = folder
    root = backup.backups_root(base)
    made = backup.make_backup(store.path, sfile, root, "manual")
    _put_state(store, "a0", **kw)
    with pytest.raises(backup.BackupError, match=match):
        backup.restore(store, sfile, root, made["name"])
    store.close()
    with pytest.raises(backup.BackupError, match=match):
        backup.offline_restore(base / "terminal.db", sfile, root, made["name"])


def test_m4_offline_restore_keeps_the_current_risk_state(folder):
    base, store, sfile = folder
    root = backup.backups_root(base)
    made = backup.make_backup(store.path, sfile, root, "manual")
    _put_state(store, "a0", loss_streak=3, peak_equity=9_000)
    store.close()
    backup.offline_restore(base / "terminal.db", sfile, root, made["name"])
    s2 = Store(base / "terminal.db")
    try:
        assert _get_state(s2, "a0").loss_streak == 3
    finally:
        s2.close()


def test_m4_settings_restore_never_loosens_the_risk_ceiling(folder):
    base, store, sfile = folder
    root = backup.backups_root(base)
    loose = default_settings()
    loose.risk_ceiling = RiskProfile(daily_loss_pct=10.0)
    save_settings(loose, sfile)
    made = backup.make_backup(store.path, sfile, root, "manual")
    save_settings(default_settings(), sfile)  # the ceiling is 5% now
    with pytest.raises(backup.BackupError, match="ceiling"):
        backup.restore(store, sfile, root, made["name"], include_settings=True)
    assert load_settings(sfile).risk_ceiling.daily_loss_pct == 5.0
    # without settings the database alone may still be restored
    assert backup.restore(store, sfile, root, made["name"])["ok"]
    # a tighter backup ceiling is fine
    tight = default_settings()
    tight.risk_ceiling = RiskProfile(daily_loss_pct=3.0)
    save_settings(tight, sfile)
    made2 = backup.make_backup(store.path, sfile, root, "manual")
    save_settings(default_settings(), sfile)
    assert backup.restore(store, sfile, root, made2["name"], include_settings=True)["settings_restored"]


# ===== L2 / L3 ===========================================================================================
def test_l2_modify_body_levels_must_be_positive_and_finite():
    from pydantic import ValidationError

    from tt_engine.server import ModifyBody

    for bad in (0, -1.0, float("inf"), float("nan")):
        with pytest.raises(ValidationError):
            ModifyBody(sl=bad)
        with pytest.raises(ValidationError):
            ModifyBody(tp=bad)
    assert ModifyBody(sl=2640.5, tp=None).sl == 2640.5


def test_l3_client_order_id_pattern_and_every_internal_generator():
    from pydantic import ValidationError

    from tt_engine.engine import new_client_order_id
    from tt_engine.models import OrderRequest

    def req(cid):
        return OrderRequest(client_order_id=cid, account_id="a", symbol="XAUUSD", side=Side.BUY, volume=0.1)

    for bad in ("short", "has space 123", "semi;colon-123", "x" * 65, "ünïcode-1234", "line\nbreak1"):
        with pytest.raises(ValidationError):
            req(bad)
    tpl = "ui-0123456789abcdef01234567"
    good = [new_client_order_id(), "ui-0123456789abcdef01234567", "1c-0123456789abcdef01234567",
            "preview-00000000", "ai-prop-0123456789ab", "preview-prop-0123456789ab", "modify-123456789-x",
            f"{tpl[:24]}-3", "ord-00000001", "tt:x.y_z-01"]
    for g in good:
        assert req(g).client_order_id == g


# ===== L11 =============================================================================================
def test_l11_flatten_waits_for_an_order_in_flight_and_closes_it_too():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        rt = eng.rt("a")
        open_pos(sim, cid="pos-old")
        await eng.refresh("a")
        lock = eng._order_locks["a"]
        await lock.acquire()  # an order is being sent

        async def finish_order():
            await asyncio.sleep(0.15)
            open_pos(sim, cid="pos-new")  # it filled
            rt.positions = sim.positions()
            lock.release()

        done = asyncio.create_task(finish_order())
        out = await eng._flatten(rt, "test")
        await done
        assert sim.positions() == [] and len([r for r in out if r.get("ok")]) == 2
    run(asyncio.wait_for(go(), 10))


def test_l11_flatten_gives_up_waiting_after_a_timeout_and_never_waits_on_itself():
    async def go():
        sim = new_sim()
        eng = engine_on(sim)
        await eng.start(poll=False)
        rt = eng.rt("a")
        eng.FLATTEN_LOCK_WAIT_S = 0.2
        open_pos(sim)
        await eng.refresh("a")
        lock = eng._order_locks["a"]
        await lock.acquire()  # stuck forever
        t0 = time.monotonic()
        await eng._flatten(rt, "test")
        assert sim.positions() == [] and time.monotonic() - t0 < 2
        lock.release()
        eng.FLATTEN_LOCK_WAIT_S = 30
        open_pos(sim, cid="pos-2")
        await eng.refresh("a")
        t0 = time.monotonic()
        async with eng._hold_order_lock("a"):  # a guard breach seen inside place(): must not wait on itself
            await eng._flatten(rt, "test")
        assert sim.positions() == [] and time.monotonic() - t0 < 2
        assert not lock.locked()
    run(asyncio.wait_for(go(), 15))
