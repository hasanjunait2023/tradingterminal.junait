"""Away-from-desk account alerts (gap 7): deduplicated, Telegram in the background, settings route."""


from fastapi.testclient import TestClient

from tests.test_guard_prop import FTMO_LIKE, make, outside_trade, run
from tt_engine.alerts import AccountNotifier, NotifySettings
from tt_engine.db import Store, now_ms
from tt_engine.models import PropRules
from tt_engine.server import create_app

TOKEN = "t" * 32
H = {"X-TT-Token": TOKEN}


class FakePost:
    def __init__(self):
        self.calls = []

    async def __call__(self, url, body):
        self.calls.append((url, body))
        return True


def notifier(**settings):
    store = Store(":memory:")
    from tt_engine.alerts import AlertService  # creates alert_log
    AlertService(store, None, lambda e: None)
    emitted, post = [], FakePost()
    n = AccountNotifier(store, emitted.append, post, token=lambda: "123:abc")
    n.save_settings(NotifySettings(telegram_chat_id="42", **settings))
    return n, emitted, post


def test_same_condition_is_sent_once_per_cooldown():
    async def go():
        n, emitted, post = notifier(cooldown_min=10)
        t = now_ms()
        assert n.notify("margin", "a:margin", "margin low", "a", now=t)
        assert not n.notify("margin", "a:margin", "margin low", "a", now=t + 60_000)
        assert not n.notify("margin", "a:margin", "margin low", "a", now=t + 9 * 60_000)
        assert n.notify("margin", "a:margin", "margin low", "a", now=t + 11 * 60_000)
        assert n.notify("margin", "b:margin", "other account", "b", now=t + 61_000)  # another key is separate
        await n.drain()
        assert len(post.calls) == 3 and len([e for e in emitted if e["type"] == "notify"]) == 3
        url, body = post.calls[0]
        assert url.endswith("/sendMessage") and body["chat_id"] == "42" and "margin low" in body["text"]
        assert n.notify("margin", "a:margin", "forced", "a", now=t + 11 * 60_000 + 1, force=True)
    run(go())


def test_cleared_condition_notifies_again_at_once_and_kinds_can_be_muted():
    async def go():
        n, emitted, post = notifier(kinds={"margin": False})
        t = now_ms()
        assert not n.notify("margin", "a:margin", "muted", "a", now=t)
        assert n.notify("disconnect", "a:down", "down", "a", now=t)
        n.clear("a:down")
        assert n.notify("disconnect", "a:down", "down again", "a", now=t + 1000)
        await n.drain()
        assert len(post.calls) == 2
    run(go())


def test_dedupe_survives_a_restart():
    async def go():
        n, _, post = notifier()
        t = now_ms()
        assert n.notify("no_sl", "a:nosl:1", "x", "a", now=t)
        n2 = AccountNotifier(n.store, lambda e: None, post, token=lambda: "tok")
        assert not n2.notify("no_sl", "a:nosl:1", "x", "a", now=t + 1000)
        await n.drain()
    run(go())


def test_engine_alerts_margin_no_sl_lock_and_guard_once():
    async def go():
        eng, sims = make(PropRules(**FTMO_LIKE))
        post = FakePost()
        eng.notifier.post = post
        eng.notifier.token = lambda: "tok"
        eng.notifier.save_settings(NotifySettings(telegram_chat_id="7", margin_level_pct=100_000, no_sl_grace_s=0))
        await eng.start(poll=False)
        sim = sims["p"]
        outside_trade(sim, volume=1.0, sl=None)  # no stop loss, and margin level under the (huge) threshold
        for _ in range(5):
            await eng.refresh("p")
        sim.set_price("XAUUSD", 2645.00, 2645.20)  # past the prop buffer: guard fires, account locks
        for _ in range(5):
            await eng.refresh("p")
        await eng.notifier.drain()
        texts = [b["text"] for _, b in post.calls]
        assert sum("has no stop loss" in t for t in texts) == 1
        assert sum("margin level" in t for t in texts) == 1
        assert sum("account locked:" in t for t in texts) == 0  # the guard's own message says it
        assert sum("pendings cancelled, positions closed, account locked" in t for t in texts) == 1
    run(go())


def test_lock_without_guard_is_notified_once():
    async def go():
        from tt_engine.models import RiskProfile
        eng, sims = make(None, RiskProfile(daily_loss_pct=2.0, max_dd_pct=50, max_open_risk_pct=50,
                                           risk_per_trade_pct=50))
        post = FakePost()
        eng.notifier.post, eng.notifier.token = post, (lambda: "tok")
        eng.notifier.save_settings(NotifySettings(telegram_chat_id="7"))
        await eng.start(poll=False)
        outside_trade(sims["p"], volume=1.0, sl=2500.0)
        await eng.refresh("p")
        sims["p"].set_price("XAUUSD", 2647.70, 2647.90)
        for _ in range(4):
            await eng.refresh("p")
        await eng.notifier.drain()
        texts = [b["text"] for _, b in post.calls]
        assert sum("account locked: daily loss" in t for t in texts) == 1
    run(go())


def test_disconnect_alert_after_n_seconds_then_back_online():
    async def go():
        eng, sims = make(None)
        await eng.start(poll=False)
        rt = eng.rt("p")
        eng.notifier.save_settings(NotifySettings(disconnect_s=30))
        got = []
        q = eng.subscribe_events()
        rt.status, rt.error, rt.down_since_ms = "down", "terminal closed", now_ms() - 10_000
        eng._disconnect_check(rt)
        rt.down_since_ms = now_ms() - 40_000
        eng._disconnect_check(rt)
        eng._disconnect_check(rt)
        await eng.refresh("p")  # a call succeeds: back online
        while not q.empty():
            got.append(q.get_nowait())
        notes = [e["message"] for e in got if e.get("type") == "notify"]
        assert len([m for m in notes if "down for" in m]) == 1
        assert any("is back" in m for m in notes)
        assert rt.down_since_ms == 0
    run(go())


def test_notify_settings_route():
    eng, _ = make(None)
    app = create_app(eng, TOKEN, start_engine=False)
    with TestClient(app) as c:
        r = c.get("/settings/notify", headers=H)
        assert r.status_code == 200 and r.json()["margin_level_pct"] == 150.0 and r.json()["kinds"]["guard"]
        r = c.put("/settings/notify", headers=H, json={"telegram_chat_id": "99", "cooldown_min": 5})
        assert r.status_code == 200 and r.json()["telegram_chat_id"] == "99"
        assert c.get("/settings/notify", headers=H).json()["cooldown_min"] == 5
        assert c.put("/settings/notify", headers=H, json={"kinds": {"nope": True}}).status_code == 422
        assert c.get("/settings/notify").status_code == 401


def test_broker_link_down_with_terminal_alive_is_alerted():
    async def go():
        eng, _ = make(None)
        await eng.start(poll=False)
        rt = eng.rt("p")
        got = []
        q = eng.subscribe_events()
        rt.fail_since_ms = now_ms() - 120_000  # refreshes failing for 2 min, worker still alive
        eng._disconnect_check(rt)
        eng._disconnect_check(rt)
        while not q.empty():
            got.append(q.get_nowait())
        assert len([e for e in got if e.get("type") == "notify" and e["kind"] == "disconnect"]) == 1
    run(go())
