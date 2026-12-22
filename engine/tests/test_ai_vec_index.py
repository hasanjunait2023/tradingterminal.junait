"""The optional sqlite-vec index for knowledge embeddings: same hits in the same order as the scan, rebuilt when the
model or dimension changes, rows leave with their document, catches up on edits made while it could not load, and a
Python that can't load extensions falls back to the scan with the reason shown in AI settings."""
import asyncio
import hashlib
import json
import random

import httpx
import pytest

from tt_engine.ai import knowledge as kbmod
from tt_engine.ai.knowledge import VEC_META_KEY, VEC_TABLE, KnowledgeBase, load_vec
from tt_engine.db import Store

pytest.importorskip("sqlite_vec")


def run(c):
    return asyncio.run(c)


def vec_for(text: str, dim: int) -> list[float]:
    t = text.lower()
    if "zero-vector" in t:
        return [0.0] * dim
    if "twin" in t:  # several chunks with the very same vector: ties, broken by chunk id
        return [0.5] + [0.25] * (dim - 1)
    rnd = random.Random(int(hashlib.sha1(t.encode()).hexdigest()[:12], 16))
    return [rnd.uniform(-1, 1) for _ in range(dim)]


def embedder(dims: dict[str, int], seen: list | None = None):
    def handler(request: httpx.Request):
        body = json.loads(request.content)
        if seen is not None:
            seen.append(body["model"])
        return httpx.Response(200, json={"embeddings": [vec_for(t, dims[body["model"]]) for t in body["input"]]})
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def fill(kb: KnowledgeBase, n: int = 70) -> list[str]:
    ids = []
    kinds = ["note", "strategy", "research", "rules"]
    for i in range(n):
        body = f"Document {i} about setup {i % 7} and session {i % 5}."
        if i % 17 == 3:
            body = f"twin {i} copy"
        if i == 11:
            body = "zero-vector piece"
        ids.append(kb.create(f"Doc {i}", body, kinds[i % 4])["id"])
    return ids


def pair(store: Store, dims=None):
    dims = dims or {"m1": 8}
    http = embedder(dims)
    fast = KnowledgeBase(store, http=http)
    slow = KnowledgeBase(store, http=http, use_vec=False)
    fast.set_embedding_config(True, "http://127.0.0.1:11434", "m1")
    return fast, slow


def flat(hits):
    return [(round(s, 9), r["id"]) for s, r in hits]


def test_vec_index_gives_the_same_order_as_the_scan():
    st = Store(":memory:")
    fast, slow = pair(st)
    fill(fast)
    run(fast.embed_pending(1000))
    status = fast.vec_status()
    assert status["engine"] == "sqlite-vec" and status["available"] and status["version"].startswith("v")
    assert status["rows"] == st.one("SELECT COUNT(*) AS n FROM ai_kb_chunks WHERE vec IS NOT NULL")["n"] - 1  # no zero vec
    rnd = random.Random(5)
    for qi in range(25):
        qv = [rnd.uniform(-1, 1) for _ in range(8)]
        if qi == 0:
            qv = vec_for("twin", 8)  # a query that ties many chunks
        for kind in (None, "note", "rules"):
            for n in (4, 20, 80):
                a, eng_a = fast._semantic(qv, "m1", kind, n)
                b, eng_b = slow._semantic(qv, "m1", kind, n)
                assert eng_b == "scan" and flat(a) == flat(b), (qi, kind, n)
                if n < 80:
                    assert eng_a == "sqlite-vec"
    # the full search: identical hits and scores either way
    for q in ("setup 3", "session 2 london", "twin"):
        ra, rb = run(fast.search(q, limit=8)), run(slow.search(q, limit=8))
        assert ra["vector"] == "sqlite-vec" and rb["vector"] == "scan" and ra["hits"] == rb["hits"]
        assert ra["mode"] == rb["mode"] == "bm25+semantic"


def test_the_index_is_rebuilt_when_the_model_or_dimension_changes():
    st = Store(":memory:")
    seen: list[str] = []
    http = embedder({"m1": 8, "m2": 12}, seen)
    kb = KnowledgeBase(st, http=http)
    kb.set_embedding_config(True, "http://127.0.0.1:11434", "m1")
    fill(kb, 20)
    run(kb.search("setup"))
    assert st.kv_get(VEC_META_KEY)["dim"] == 8
    kb.set_embedding_config(True, "http://127.0.0.1:11434", "m2")
    res = run(kb.search("setup"))
    meta = st.kv_get(VEC_META_KEY)
    assert meta["model"] == "m2" and meta["dim"] == 12 and res["vector"] == "sqlite-vec"
    n_vec = st.one(f"SELECT COUNT(*) AS n FROM {VEC_TABLE}")["n"]
    assert n_vec == st.one("SELECT COUNT(*) AS n FROM ai_kb_chunks WHERE vec_model='m2' AND vec != zeroblob(length(vec))")["n"]
    assert "m2" in seen


def test_rows_leave_with_their_document_and_the_index_catches_up_after_a_gap():
    st = Store(":memory:")
    fast, slow = pair(st)
    ids = fill(fast, 30)
    run(fast.search("setup"))
    before = st.one(f"SELECT COUNT(*) AS n FROM {VEC_TABLE}")["n"]
    chunk_ids = [r["id"] for r in st.query("SELECT id FROM ai_kb_chunks WHERE doc_id=?", (ids[0],))]
    fast.delete(ids[0])
    after = st.one(f"SELECT COUNT(*) AS n FROM {VEC_TABLE}")["n"]
    assert after == before - len(chunk_ids)
    assert not st.query(f"SELECT rowid FROM {VEC_TABLE} WHERE rowid IN ({','.join('?' * len(chunk_ids))})", chunk_ids)
    # an edit while the index is not used (as when the extension could not load): the next search syncs it
    slow.update(ids[1], body="a brand new body for setup 99")
    slow.delete(ids[2])
    run(slow.embed_pending())
    qv = vec_for("probe", 8)
    for n in (5, 40):
        a, eng = fast._semantic(qv, "m1", None, n)
        assert eng in ("sqlite-vec", "scan")
        res = run(fast.search("setup 99"))
        assert res["vector"] == "sqlite-vec"
        a, eng = fast._semantic(qv, "m1", None, n)
        b, _ = slow._semantic(qv, "m1", None, n)
        assert flat(a) == flat(b) and eng == "sqlite-vec"
    live = {r["id"] for r in st.query("SELECT id FROM ai_kb_chunks WHERE vec IS NOT NULL AND vec != zeroblob(length(vec))")}
    assert {r["rowid"] for r in st.query(f"SELECT rowid FROM {VEC_TABLE}")} == live


def test_a_new_connection_reloads_the_extension(tmp_path):
    st = Store(tmp_path / "tt.db")
    kb, _ = pair(st)
    fill(kb, 10)
    run(kb.search("setup"))
    first = st._tt_vec
    st.reopen()  # a restore opens a new connection: the extension is loaded into it on the next use
    res = run(kb.search("setup"))
    assert st._tt_vec is not first and st._tt_vec[0] is st._conn and res["vector"] == "sqlite-vec"
    kb.delete(kb.list()[0]["id"])
    assert run(kb.search("setup"))["vector"] == "sqlite-vec"


class NoExtConn:
    """A sqlite3 connection from a Python built without extension loading (some conda / macOS builds)."""

    def __init__(self, conn):
        self._c = conn

    def __getattr__(self, name):
        if name == "enable_load_extension":
            raise AttributeError(name)
        return getattr(self._c, name)


def test_without_extension_loading_the_scan_answers_and_settings_say_why():
    st = Store(":memory:")
    st._conn = NoExtConn(st._conn)
    kb = KnowledgeBase(st, http=embedder({"m1": 8}))
    kb.set_embedding_config(True, "http://127.0.0.1:11434", "m1")
    fill(kb, 12)
    res = run(kb.search("setup 2"))
    assert res["mode"] == "bm25+semantic" and res["vector"] == "scan" and res["hits"]
    vi = kb.embedding_config()["vector_index"]
    assert vi["engine"] == "scan" and not vi["available"] and "can't load extensions" in vi["reason"]
    assert st.one("SELECT 1 AS x FROM sqlite_master WHERE name=?", (VEC_TABLE,)) is None


def test_missing_package_is_reported(monkeypatch):
    import builtins

    real = builtins.__import__

    def fake(name, *a, **k):
        if name == "sqlite_vec":
            raise ImportError(name)
        return real(name, *a, **k)
    monkeypatch.setattr(builtins, "__import__", fake)
    st = Store(":memory:")
    st_ = load_vec(st)
    assert not st_["available"] and "not installed" in st_["reason"]
    assert kbmod.KnowledgeBase(st).vec_status()["engine"] == "scan"
