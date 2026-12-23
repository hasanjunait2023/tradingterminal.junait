"""SQLite bottleneck fixes (A-3): batched writes, journal/datastore indexes, pragma choices.

The safety lines these tests pin: terminal.db stays synchronous=FULL (an order row must
survive a power cut), a failed batch rolls back whole, re-syncing known deals changes
nothing, and opening a pre-existing database adds indexes without touching its rows.
"""
from __future__ import annotations

import sqlite3

import pytest

from tt_engine import journal
from tt_engine.datastore import DataSettings, MarketStore
from tt_engine.db import Store
from tt_engine.models import Deal, Side

DAY = 86_400_000
NOW = 1_767_000_000_000


def _deal(deal_id: int, pid: int, entry: str = "in", t: int = NOW) -> Deal:
    return Deal(deal_id=deal_id, position_id=pid, order_ticket=pid, symbol="EURUSD",
                side=Side.BUY if entry == "in" else Side.SELL, entry=entry, volume=0.1,
                price=1.1, time_ms=t, commission=-0.5, swap=0.0, profit=0.0, comment="")


def _plan(store: Store, sql: str, params=()) -> str:
    return " | ".join(r["detail"] for r in store.query("EXPLAIN QUERY PLAN " + sql, params))


# ----- pragmas / durability ---------------------------------------------------------------------

def test_terminal_db_stays_full_sync_wal(tmp_path):
    store = Store(tmp_path / "terminal.db")
    assert store.one("PRAGMA journal_mode")["journal_mode"] == "wal"
    assert store.one("PRAGMA synchronous")["synchronous"] == 2  # FULL, never NORMAL here
    assert store.one("PRAGMA cache_size")["cache_size"] == -16384
    store.close()


def test_datastore_pragmas(tmp_path):
    ms = MarketStore(tmp_path / "marketdata.db")
    assert ms._db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
    assert ms._db.execute("PRAGMA synchronous").fetchone()[0] == 1  # NORMAL: re-downloadable
    assert ms._db.execute("PRAGMA cache_size").fetchone()[0] == -65536
    ms.close()


# ----- indexes serve the journal queries ----------------------------------------------------------

def test_journal_indexes_exist_and_are_used(tmp_path):
    store = Store(tmp_path / "terminal.db")
    names = {r["name"] for r in store.query("SELECT name FROM sqlite_master WHERE type='index'")}
    assert {"orders_account_status", "orders_account_broker", "orders_proposal",
            "trades_account_activity", "trades_activity", "trades_account_status_close"} <= names
    # journal list: no temp b-tree sort, per account or across accounts
    for where, params in (("WHERE t.account_id=?", ("acc1",)), ("", ())):
        plan = _plan(store, "SELECT t.* FROM trades t LEFT JOIN journal_entries j "
                            "ON j.account_id=t.account_id AND j.position_id=t.position_id "
                            f"{where} ORDER BY COALESCE(t.close_ms, t.open_ms) DESC LIMIT 500", params)
        assert "TEMP B-TREE" not in plan, plan
    plan = _plan(store, "SELECT * FROM trades WHERE status='closed' AND close_ms BETWEEN ? AND ? "
                        "AND account_id=? ORDER BY close_ms", (0, NOW, "acc1"))
    assert "trades_account_status_close" in plan, plan
    # entry capture's three lookup branches must each search orders, not scan them
    for cond, params in (("position_ticket=?", ("acc1", 1)), ("broker_ticket=?", ("acc1", 1)),
                         ("broker_ticket IN (SELECT order_ticket FROM deals "
                          "WHERE account_id=? AND position_id=?)", ("acc1", "acc1", 1))):
        plan = _plan(store, f"SELECT journal_setup FROM orders WHERE account_id=? AND {cond}", params)
        assert "SCAN orders" not in plan, plan
    plan = _plan(store, "SELECT client_order_id FROM orders WHERE account_id=? AND status='unknown'",
                 ("acc1",))
    assert "orders_account_status" in plan, plan
    store.close()


def test_indexes_added_to_existing_db_without_touching_rows(tmp_path):
    path = tmp_path / "terminal.db"
    store = Store(path)
    journal.store_deals(store, "acc1", [_deal(1, 10), _deal(2, 10, "out", NOW + 60_000)])
    journal.rebuild_trade(store, "acc1", 10)
    store.execute("DROP INDEX trades_account_activity")  # pretend an older build's database
    store.close()
    store = Store(path)  # reopening re-adds it; rows intact
    assert store.one("SELECT COUNT(*) AS n FROM deals")["n"] == 2
    assert store.one("SELECT status FROM trades WHERE account_id='acc1' AND position_id=10")["status"] == "closed"
    assert store.one("SELECT 1 AS x FROM sqlite_master WHERE type='index' AND name='trades_account_activity'")
    store.close()


# ----- batched deal sync ---------------------------------------------------------------------------

def test_store_deals_batch_semantics(tmp_path):
    store = Store(tmp_path / "terminal.db")
    deals = [_deal(1, 10), _deal(2, 10, "out", NOW + 60_000), _deal(3, 11)]
    assert journal.store_deals(store, "acc1", deals) == {10, 11}
    # re-sync of the same window: nothing new, nothing changed, no duplicates
    assert journal.store_deals(store, "acc1", deals) == set()
    assert store.one("SELECT COUNT(*) AS n FROM deals")["n"] == 3
    # mixed old + new, plus a duplicate inside the batch (first copy wins)
    assert journal.store_deals(store, "acc1", [_deal(3, 11), _deal(4, 12), _deal(4, 99)]) == {12}
    assert store.one("SELECT position_id FROM deals WHERE deal_id=4")["position_id"] == 12
    # same deal id on another account is a different deal
    assert journal.store_deals(store, "acc2", [_deal(1, 10)]) == {10}
    assert journal.store_deals(store, "acc1", []) == set()
    store.close()


def test_transaction_rolls_back_whole_batch(tmp_path):
    store = Store(tmp_path / "terminal.db")
    journal.store_deals(store, "acc1", [_deal(1, 10)])
    with pytest.raises(RuntimeError):
        with store.transaction():
            journal.store_deals(store, "acc1", [_deal(2, 10, "out")])  # nested: same transaction
            store.execute("INSERT INTO kv(key, value) VALUES('k', '1')")
            raise RuntimeError("boom")
    assert store.one("SELECT COUNT(*) AS n FROM deals")["n"] == 1  # no half-written batch
    assert store.one("SELECT value FROM kv WHERE key='k'") is None
    with store.transaction():  # still usable afterwards
        store.execute("INSERT INTO kv(key, value) VALUES('k', '2')")
    assert store.kv_get("k") == 2
    store.close()


# ----- datastore -----------------------------------------------------------------------------------

def test_ticks_covering_index_replaces_old_and_keeps_rows(tmp_path):
    path = tmp_path / "marketdata.db"
    raw = sqlite3.connect(path)  # a database from before the covering index
    raw.executescript("CREATE TABLE ticks(src TEXT NOT NULL, sym TEXT NOT NULL, t INTEGER NOT NULL,"
                      " bid REAL NOT NULL, ask REAL);"
                      "CREATE INDEX ix_ticks ON ticks(src, sym, t);"
                      "INSERT INTO ticks VALUES('s','EURUSD',1000,1.1,1.1002),"
                      "('s','EURUSD',2000,1.1001,NULL);")
    raw.commit(); raw.close()
    ms = MarketStore(path)
    names = {r[0] for r in ms._db.execute("SELECT name FROM sqlite_master WHERE type='index'")}
    assert "ix_ticks_cover" in names and "ix_ticks" not in names
    t, bid, ask = ms.ticks("s", "EURUSD", 0, 3000)
    assert list(t) == [1000, 2000] and bid[0] == 1.1 and ask[1] != ask[1]  # NULL ask -> NaN
    plan = " | ".join(r[3] for r in ms._db.execute(
        "EXPLAIN QUERY PLAN SELECT t, bid, ask FROM ticks WHERE src='s' AND sym='EURUSD' "
        "AND t BETWEEN 0 AND 3000 ORDER BY t"))
    assert "COVERING INDEX ix_ticks_cover" in plan, plan
    ms.close()


def test_datastore_failed_batch_rolls_back_and_recovers(tmp_path):
    ms = MarketStore(tmp_path / "marketdata.db")
    bar = {"time": NOW, "open": 1.1, "high": 1.101, "low": 1.099, "close": 1.1, "volume": 1}
    ms.put_m1("s", "EURUSD", [bar])
    ms._db.execute("CREATE TRIGGER fail_m1 BEFORE INSERT ON m1 BEGIN SELECT RAISE(ABORT, 'no'); END")
    with pytest.raises(sqlite3.Error):
        ms.put_m1("s", "EURUSD", [{**bar, "time": NOW + 60_000}])
    ms._db.execute("DROP TRIGGER fail_m1")
    # not stuck inside the failed transaction, and the earlier bar is untouched
    ms.put_m1("s", "EURUSD", [{**bar, "time": NOW + 60_000}])
    assert [b["time"] for b in ms.m1("s", "EURUSD", NOW, NOW + 60_000)] == [NOW, NOW + 60_000]
    ms.close()


def test_append_quotes_and_prune(tmp_path):
    ms = MarketStore(tmp_path / "marketdata.db")
    old, new = NOW - 40 * DAY, NOW
    ms.put_ticks("s", "EURUSD", old, old, [(old, 1.1, 1.1002)])
    ms.put_ticks("s", "GBPUSD", old, old, [(old, 1.27, 1.2702)])
    assert ms.append_quotes("s", "EURUSD", [(new, 1.1, 1.1002), (new + 100, 1.1001, 1.1003)]) == 2
    assert ms.append_quotes("s", "EURUSD", [(new, 1.1, 1.1002)]) == 0  # not newer than stored
    out = ms.prune(DataSettings(ticks_days=30), now=NOW)
    assert out["ticks"] == 2  # the old tick of each series, nothing newer
    t, _, _ = ms.ticks("s", "EURUSD", 0, new + 1000)
    assert list(t) == [new, new + 100]
    ms.close()


def test_entry_capture_branches_still_match(tmp_path):
    store = Store(tmp_path / "terminal.db")
    ins = ("INSERT INTO orders(client_order_id,account_id,symbol,broker_symbol,side,type,volume,status,"
           "source,broker_ticket,position_ticket,journal_setup,journal_note,created_ms) "
           "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
    # matched by position ticket; a later order for the same position must not win
    store.execute(ins, ("a", "acc1", "EURUSD", "EURUSD", "buy", "market", 0.1, "filled", "ui",
                        500, 10, "breakout", "first plan", NOW))
    store.execute(ins, ("b", "acc1", "EURUSD", "EURUSD", "buy", "market", 0.1, "filled", "ui",
                        501, 10, "range", "second plan", NOW + 1000))
    # matched only through the deal's order ticket (pending order filled into position 11)
    store.execute(ins, ("c", "acc1", "EURUSD", "EURUSD", "buy", "limit", 0.1, "filled", "ui",
                        502, None, "pullback", "pending plan", NOW))
    journal.store_deals(store, "acc1", [Deal(deal_id=1, position_id=11, order_ticket=502, symbol="EURUSD",
                                             side=Side.BUY, entry="in", volume=0.1, price=1.1, time_ms=NOW,
                                             commission=0, swap=0, profit=0, comment="")])
    assert journal.apply_entry_capture(store, "acc1", 10) is True
    row = store.one("SELECT setup, notes FROM journal_entries WHERE account_id='acc1' AND position_id=10")
    assert (row["setup"], row["notes"]) == ("breakout", "first plan")
    assert journal.apply_entry_capture(store, "acc1", 11) is True
    row = store.one("SELECT setup, notes FROM journal_entries WHERE account_id='acc1' AND position_id=11")
    assert (row["setup"], row["notes"]) == ("pullback", "pending plan")
    assert journal.apply_entry_capture(store, "acc1", 10) is False  # never overwrites
    store.close()


def test_deal_sync_chunk_failure_retries_per_position(monkeypatch):
    """Review repair: one bad rebuild must not roll back its whole 50-chunk for good --
    the deals are already stored, so a later sync would never revisit those positions."""
    import asyncio
    import time

    from tt_engine.brokers.sim import SimBroker
    from tt_engine.brokers.worker import InProcessWorker
    from tt_engine.config import Settings
    from tt_engine.engine import Engine
    from tt_engine.models import AccountConfig

    t0 = int(time.time() * 1000)
    sim = SimBroker(auto_walk=False, now_ms=t0, history_minutes=600, seed=1)
    sim.set_price("EURUSD", 1.1000, 1.1002)
    eng = Engine(Settings(accounts=[AccountConfig(id="a0", name="A0", platform="sim")]),
                 Store(":memory:"), lambda cfg: InProcessWorker(sim))
    deals = [_deal(1, 10, t=t0), _deal(2, 11, t=t0), _deal(3, 12, t=t0)]

    async def fake_call(rt, method, *args):
        assert method == "deals"
        return deals

    real_rebuild = journal.rebuild_trade

    def flaky_rebuild(store, account_id, pid):
        if pid == 11:
            raise RuntimeError("boom")
        return real_rebuild(store, account_id, pid)

    monkeypatch.setattr(eng, "_call", fake_call)
    monkeypatch.setattr(journal, "rebuild_trade", flaky_rebuild)

    async def go():
        await eng.start(poll=False)
        try:
            assert await eng.sync_deals("a0") == 3  # no raise: the bad position is logged, not fatal
        finally:
            await eng.stop()

    asyncio.run(go())
    pids = {r["position_id"] for r in eng.store.query("SELECT position_id FROM trades WHERE account_id='a0'")}
    assert pids == {10, 12}  # neighbours of the failed rebuild still landed
