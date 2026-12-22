"""SEC-06/SEC-09: secret-ref allowlist, confirm gates on dangerous account flips, audit trail."""
import pytest
from fastapi.testclient import TestClient

from tt_engine import audit_events, secrets
from tt_engine.brokers.sim import SimBroker
from tt_engine.brokers.worker import InProcessWorker
from tt_engine.config import Settings, default_settings
from tt_engine.db import Store, now_ms
from tt_engine.engine import Engine
from tt_engine.models import AccountConfig, PropRules
from tt_engine.server import create_app

H = {"X-TT-Token": "tok"}


@pytest.fixture()
def env(monkeypatch):
    vault: dict[str, str] = {}
    monkeypatch.setattr(secrets, "set_secret", lambda ref, value: vault.__setitem__(ref, value))
    monkeypatch.setattr(secrets, "get_secret", lambda ref: vault.get(ref))
    monkeypatch.setattr(secrets, "has_secret", lambda ref: ref in vault)
    monkeypatch.setattr(secrets, "delete_secret", lambda ref: vault.pop(ref, None))
    s = default_settings()
    s.accounts = [
        AccountConfig(id="paper", name="Paper", platform="sim", kind="demo"),
        AccountConfig(id="d1", name="Demo 1", platform="mt5", kind="demo", credential_ref="mt5:d1"),
        AccountConfig(id="d2", name="Demo 2", platform="mt5", kind="demo", credential_ref="mt5:d2"),
        AccountConfig(id="p1", name="Prop 1", platform="mt5", kind="prop", credential_ref="mt5:p1",
                      prop=PropRules(firm="FTMO", live_guard=True)),
    ]
    sim = SimBroker(auto_walk=False, now_ms=now_ms(), history_minutes=60)
    eng = Engine(s, Store(":memory:"), lambda c: InProcessWorker(sim))
    return eng, TestClient(create_app(eng, "tok", start_engine=False)), vault


def actions(eng):
    return [r["action"] for r in audit_events.list_events(eng.store, 200)]


# ----- SEC-06: POST /secrets allowlist -----------------------------------------------------------------
def test_secret_ref_allowlist(env):
    eng, c, vault = env
    for ref in ("remote:totp", "remote:anything", "tt:selftest", "mt5:nope", "mt5:paper",
                "exness_api:d1", "ai:nope", "telegram:other", "rithmic:other", "bogus", "mt5:d1:extra", ""):
        r = c.post("/secrets", json={"ref": ref, "value": "x"}, headers=H)
        assert r.status_code == 403, (ref, r.status_code, r.text)
    assert vault == {}
    for ref in ("mt5:d1", "ai:openai", "telegram:bot", "rithmic:password"):
        r = c.post("/secrets", json={"ref": ref, "value": "v1"}, headers=H)
        assert r.status_code == 200, (ref, r.text)
    assert set(vault) == {"mt5:d1", "ai:openai", "telegram:bot", "rithmic:password"}
    # existence check is allowlisted too (no oracle for remote:totp)
    assert c.get("/secrets/remote:totp", headers=H).status_code == 403
    assert c.get("/secrets/mt5:d1", headers=H).json() == {"exists": True}
    # denied + allowed writes are audited, ref only, never the value
    rows = audit_events.list_events(eng.store, 200)
    assert "secret_write_denied" in [r["action"] for r in rows]
    assert "secret_write" in [r["action"] for r in rows]
    assert all("v1" not in r["detail"] for r in rows)


def test_secret_overwrite_needs_confirm(env):
    eng, c, vault = env
    vault["mt5:d1"] = "old"
    r = c.post("/secrets", json={"ref": "mt5:d1", "value": "new"}, headers=H)
    assert r.status_code == 400 and vault["mt5:d1"] == "old"  # another account's password is not silently replaced
    r = c.post("/secrets", json={"ref": "mt5:d1", "value": "new", "confirm": "mt5:d2"}, headers=H)
    assert r.status_code == 400 and vault["mt5:d1"] == "old"
    r = c.post("/secrets", json={"ref": "mt5:d1", "value": "new", "confirm": "mt5:d1"}, headers=H)
    assert r.status_code == 200 and vault["mt5:d1"] == "new"
    assert "secret_write_denied" in actions(eng)


# ----- SEC-06: dangerous account flips need a typed confirm --------------------------------------------
def _acc(eng, aid, **kw):
    a = next(x for x in eng.settings.accounts if x.id == aid)
    return {**a.model_dump(), **kw}


def test_kind_flip_needs_confirm(env):
    eng, c, _ = env
    r = c.put("/settings/accounts", json=_acc(eng, "d1", kind="live"), headers=H)
    assert r.status_code == 400
    assert next(a for a in eng.settings.accounts if a.id == "d1").kind == "demo"
    r = c.put("/settings/accounts", json=_acc(eng, "d1", kind="live", confirm="LIVE"), headers=H)
    assert r.status_code == 200, r.text
    assert next(a for a in eng.settings.accounts if a.id == "d1").kind == "live"
    # confirm is not persisted into the account config
    assert "confirm" not in next(a for a in eng.settings.accounts if a.id == "d1").model_dump()
    assert "settings_account_denied" in actions(eng) and "settings_account" in actions(eng)


def test_new_live_or_prop_account_needs_confirm(env):
    eng, c, _ = env
    base = {"id": "n1", "name": "N", "platform": "mt5", "credential_ref": "mt5:n1"}
    assert c.put("/settings/accounts", json={**base, "kind": "prop"}, headers=H).status_code == 400
    assert c.put("/settings/accounts", json={**base, "kind": "prop", "confirm": "PROP"}, headers=H).status_code == 200
    # a plain new demo account needs no confirm (normal flow unchanged)
    assert c.put("/settings/accounts", json={**base, "id": "n2", "credential_ref": "mt5:n2", "kind": "demo"},
                 headers=H).status_code == 200


def test_live_guard_off_and_allow_live_need_confirm(env):
    eng, c, _ = env
    prop_off = {**_acc(eng, "p1")["prop"], "live_guard": False}
    assert c.put("/settings/accounts", json=_acc(eng, "p1", prop=prop_off), headers=H).status_code == 400
    assert c.put("/settings/accounts", json=_acc(eng, "p1", prop=prop_off, confirm="GUARD-OFF"),
                 headers=H).status_code == 200
    # dropping the prop rules entirely also drops the guard
    eng2_prop = PropRules(firm="FTMO", live_guard=True)
    next(a for a in eng.settings.accounts if a.id == "p1").prop = eng2_prop
    assert c.put("/settings/accounts", json=_acc(eng, "p1", prop=None), headers=H).status_code == 400
    # allow_live_trading on / api_environment live
    assert c.put("/settings/accounts", json=_acc(eng, "d1", allow_live_trading=True), headers=H).status_code == 400
    assert c.put("/settings/accounts", json=_acc(eng, "d1", api_environment="live"), headers=H).status_code == 400
    assert c.put("/settings/accounts", json=_acc(eng, "d1", allow_live_trading=True, confirm="LIVE"),
                 headers=H).status_code == 200


def test_prop_route_guard_off_needs_confirm(env):
    eng, c, _ = env
    with c:
        c.portal.call(eng.start, False)
        body = {**PropRules(firm="FTMO").model_dump(), "live_guard": False}
        assert c.put("/settings/accounts/p1/prop", json=body, headers=H).status_code == 400
        assert eng.rt("p1").cfg.prop.live_guard is True
        r = c.put("/settings/accounts/p1/prop?confirm=GUARD-OFF", json=body, headers=H)
        assert r.status_code == 200 and eng.rt("p1").cfg.prop.live_guard is False
        # removing prop rules (guard on -> gone) also needs the confirm
        eng.rt("p1").cfg = eng.rt("p1").cfg.model_copy(update={"prop": PropRules(live_guard=True)})
        assert c.put("/settings/accounts/p1/prop", json=None, headers=H).status_code == 400
        assert c.put("/settings/accounts/p1/prop?confirm=GUARD-OFF", json=None, headers=H).status_code == 200
        c.portal.call(eng.stop)
    assert "settings_prop" in actions(eng)


# ----- SEC-09: audit trail for modify/close/cancel/settings, actor, hash chain -------------------------
def test_audit_modify_close_cancel_with_actor(env):
    eng, c, _ = env
    with c:
        c.portal.call(eng.start, False)
        # paper/sim: no position 999 -> engine answers ok=False, but the attempt is still audited
        c.post("/positions/paper/999/modify", json={"sl": 1.0}, headers=H)
        c.post("/positions/paper/999/close", json={}, headers={**H, "X-TT-Remote": "1"})
        c.post("/orders/paper/999/cancel", headers=H)
        c.portal.call(eng.stop)
    rows = {r["action"]: r for r in audit_events.list_events(eng.store, 200)}
    assert rows["position_modify"]["actor"] == "local" and rows["position_modify"]["ticket"] == 999
    assert rows["position_close"]["actor"] == "remote"
    assert rows["order_cancel"]["account_id"] == "paper"
    assert audit_events.verify(eng.store)["ok"] is True


def test_audit_chain_detects_tamper(env):
    eng, c, _ = env
    c.post("/secrets", json={"ref": "telegram:bot", "value": "v"}, headers=H)
    c.put("/settings/remote", json={"enabled": False}, headers=H)
    assert audit_events.verify(eng.store)["ok"] is True
    eng.store.execute("UPDATE audit_events SET action='settings_remote' WHERE action='secret_write'")
    v = audit_events.verify(eng.store)
    assert v["ok"] is False and v["broken_at"] is not None


def test_audit_endpoint_pc_only(env):
    eng, c, _ = env
    c.post("/secrets", json={"ref": "telegram:bot", "value": "v"}, headers=H)
    r = c.get("/audit/events", headers=H)
    assert r.status_code == 200 and r.json()["verify"]["ok"] is True
    assert any(e["action"] == "secret_write" for e in r.json()["events"])
    assert c.get("/audit/events", headers={**H, "X-TT-Remote": "1"}).status_code == 403


def test_settings_changes_audited(env):
    eng, c, _ = env
    assert c.put("/settings/accounts/d1/risk", json={"risk_per_trade_pct": 0.5}, headers=H).status_code in (200, 404)
    c.put("/settings/rithmic", json={"enabled": False, "url": "rituz00100.rithmic.com:443"}, headers=H)
    c.put("/settings/remote", json={"enabled": False, "allow_trading": True}, headers=H)
    acts = actions(eng)
    assert "settings_rithmic" in acts and "settings_remote" in acts
