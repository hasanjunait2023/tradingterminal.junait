"""Prop-firm presets, rule tracker and cost ledger (gap P1 #10)."""
import asyncio
import datetime as dt

import pytest
from fastapi.testclient import TestClient

from tt_engine import prop_presets as pp
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, PropRules, RiskProfile
from tt_engine.server import create_app

TOKEN = "p" * 32
H = {"X-TT-Token": TOKEN}


def ms(y, m, d, h=12):
    return int(dt.datetime(y, m, d, h, tzinfo=dt.timezone.utc).timestamp() * 1000)


# ----- presets -------------------------------------------------------------------------------------------------
def test_every_preset_has_source_date_and_valid_fields():
    ps = pp.presets()
    firms = {p["firm"] for p in ps}
    assert {"FTMO", "FundedNext", "The5ers", "FundingPips", "E8 Markets"} <= firms
    for p in ps:
        assert p["source_url"].startswith("https://") and p["checked_on"] == pp.CHECKED_ON
        assert set(p["rules"]) <= pp.PROP_FIELDS, p["id"]
        PropRules.model_validate(p["fill"])  # what the form gets is a valid PropRules
        assert all(p["rules"][k] is None for k in p["unverified"])
        assert None not in p["fill"].values()


def test_apply_preset_fills_stated_fields_and_keeps_the_rest():
    cur = PropRules(firm="Mine", initial_balance=100_000, buffer_fraction=0.7, max_loss_type="trailing",
                    news_lock_minutes=5)
    out = pp.apply_preset(cur, "ftmo-1step")
    assert out.firm == "FTMO" and out.daily_loss_pct == 3 and out.best_day_max_share_pct == 50
    assert out.initial_balance == 100_000 and out.buffer_fraction == 0.7 and out.news_lock_minutes == 5
    assert out.max_loss_type == "trailing"  # the preset did not state it: the form keeps it
    assert out.reset_tz_offset_min == 60 and out.reset_dst == "eu"
    assert out.preset_id == "ftmo-1step" and out.preset_checked_on == pp.CHECKED_ON
    with pytest.raises(KeyError):
        pp.apply_preset(cur, "nope")


# ----- tracker -------------------------------------------------------------------------------------------------
def engine_with(prop):
    sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=60)
    acct = AccountConfig(id="p", name="P", platform="sim", kind="prop", prop=prop, risk=RiskProfile())
    return Engine(Settings(accounts=[acct]), Store(":memory:"), lambda c: InProcessWorker(sim))


def add_trade(store, pid, open_ms, close_ms, net, volume=0.5, status="closed"):
    store.execute("INSERT INTO trades(account_id,position_id,symbol,side,status,open_ms,close_ms,volume,net) "
                  "VALUES(?,?,?,?,?,?,?,?,?)", ("p", pid, "XAUUSD", "buy", status, open_ms, close_ms, volume, net))


def test_tracker_days_target_best_day_weekend_lots():
    async def go():
        prop = PropRules(firm="FTMO", initial_balance=10_000, profit_target_pct=10, min_trading_days=4,
                         best_day_max_share_pct=50, max_lots=1.0, weekend_holding_allowed=False,
                         min_profitable_days=2, profitable_day_min_pct=0.5)
        eng = engine_with(prop)
        await eng.start(poll=False)
        s = eng.store
        add_trade(s, 1, ms(2026, 12, 1), ms(2026, 12, 1, 14), 300)   # Tue
        add_trade(s, 2, ms(2026, 12, 2), ms(2026, 12, 2, 14), 30)    # Wed: below 0.5% (50): not a profitable day
        add_trade(s, 3, ms(2026, 12, 4), ms(2026, 12, 7, 9), 100, volume=1.5)  # Fri -> Mon: weekend hold, 1.5 lots
        t = pp.tracker(eng, "p")
        checks = {c["rule"]: c for c in t["checks"]}
        assert t["days_traded"] == ["2026-12-01", "2026-12-02", "2026-12-04"]
        assert checks["min_trading_days"]["have"] == 3 and checks["min_trading_days"]["status"] == "info"
        assert t["profitable_days"] == ["2026-12-01", "2026-12-07"]
        assert checks["min_profitable_days"]["status"] == "ok"
        assert t["target"]["closed_profit"] == 430 and t["target"]["target_money"] == 1000
        c = t["consistency"]
        assert c["best_day"] == "2026-12-01" and c["share_pct"] == pytest.approx(69.8, abs=0.1)
        assert c["total_needed"] == 600 and c["more_needed"] == 170
        assert checks["best_day"]["status"] == "warn"
        assert checks["max_lots"]["status"] == "warn" and checks["max_lots"]["over"] == [3]
        assert checks["weekend"]["status"] == "warn" and t["weekend_held"] == [3]
        # phase start: only trades from that day on
        t2 = pp.tracker(eng, "p", since="2026-12-02")
        assert t2["days_traded"] == ["2026-12-02", "2026-12-04"]
        await eng.stop()
    asyncio.run(go())


def test_tracker_works_for_a_non_prop_account_and_without_rules():
    async def go():
        eng = engine_with(None)
        await eng.start(poll=False)
        t = pp.tracker(eng, "p")
        assert t["is_prop"] is False and t["checks"] == [] and t["trades"] == 0
        await eng.stop()
    asyncio.run(go())


# ----- ledger --------------------------------------------------------------------------------------------------
def test_ledger_roi_per_account_and_currency():
    led = pp.Ledger(Store(":memory:"))
    E = pp.LedgerEntry
    led.add(E(account_id="ftmo-1", kind="fee", amount=540, date="2026-11-01"))
    led.add(E(account_id="ftmo-1", kind="reset", amount=100, date="2026-11-10"))
    led.add(E(account_id="ftmo-1", kind="payout", amount=1200, date="2026-12-01"))
    led.add(E(account_id="ftmo-1", kind="refund", amount=540, date="2026-12-01"))
    led.add(E(account_id="e8", kind="fee", amount=100, currency="EUR", date="2026-12-01"))
    s = led.summary()
    a = {(x["account_id"], x["currency"]): x for x in s["accounts"]}
    f = a[("ftmo-1", "USD")]
    assert f["costs"] == 640 and f["income"] == 1740 and f["net"] == 1100 and f["roi_pct"] == pytest.approx(171.9)
    assert a[("e8", "EUR")]["net"] == -100
    assert {t["currency"] for t in s["total"]} == {"USD", "EUR"}  # currencies are never mixed
    e = led.list("e8")[0]
    led.update(e["id"], E(account_id="e8", kind="fee", amount=80, currency="EUR", date="2026-12-01"))
    assert led.summary("e8")["accounts"][0]["costs"] == 80
    assert led.delete(e["id"]) and not led.delete(e["id"])
    with pytest.raises(ValueError):
        E(account_id="x", kind="fee", amount=-1, date="2026-12-01")
    with pytest.raises(ValueError):
        E(account_id="x", kind="gift", amount=1, date="2026-12-01")


def test_prop_routes():
    eng = engine_with(PropRules(firm="FTMO", initial_balance=10_000, profit_target_pct=10))
    app = create_app(eng, TOKEN, start_engine=False)
    with TestClient(app) as c:
        c.portal.call(eng.start, False)
        assert len(c.get("/prop/presets", headers=H).json()["presets"]) >= 5
        r = c.get("/prop/presets/e8-classic/fill/p", headers=H).json()
        assert r["saved"] is False and r["prop"]["max_loss_pct"] == 4 and r["prop"]["initial_balance"] == 10_000
        assert eng.rt("p").cfg.prop.max_loss_pct is None  # nothing saved
        assert c.put("/settings/accounts/p/prop", json=r["prop"], headers={**H, "X-TT-Remote": "1"}).status_code == 403
        assert c.put("/settings/accounts/p/prop", json=r["prop"], headers=H).json()["ok"]
        assert eng.rt("p").cfg.prop.max_loss_pct == 4 and eng.settings.accounts[0].prop.preset_id == "e8-classic"
        assert c.get("/prop/p/tracker", headers=H).json()["target"]["target_money"] == 800  # the saved E8 preset: 8%
        assert c.get("/prop/p/tracker?since=bad", headers=H).status_code == 400
        assert c.get("/prop/zzz/tracker", headers=H).status_code == 404
        body = {"account_id": "p", "kind": "fee", "amount": 99, "date": "2026-12-22"}
        assert c.post("/prop/ledger", json=body, headers={**H, "X-TT-Remote": "1"}).status_code == 403
        row = c.post("/prop/ledger", json=body, headers=H).json()
        assert c.put(f"/prop/ledger/{row['id']}", json={**body, "amount": 50}, headers=H).json()["amount"] == 50
        assert c.get("/prop/ledger", headers=H).json()["summary"]["accounts"][0]["costs"] == 50
        assert c.delete(f"/prop/ledger/{row['id']}", headers={**H, "X-TT-Remote": "1"}).status_code == 403
        assert c.delete(f"/prop/ledger/{row['id']}", headers=H).json() == {"ok": True}
        ex = c.get("/exposure/p", headers=H).json()
        assert ex["currency"] == {} and "max_currency_risk_pct" in ex["caps"]
        c.portal.call(eng.stop)
