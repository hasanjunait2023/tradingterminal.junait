import asyncio
import json

import httpx
import pytest

from tt_engine.ai import knowledge as kbmod
from tt_engine.ai.knowledge import KnowledgeBase, chunk_text
from tt_engine.ai.seed_knowledge import SEED_DOCS
from tt_engine.db import Store


def run(c):
    return asyncio.run(c)


@pytest.fixture()
def store():
    return Store(":memory:")


def test_seed_is_idempotent_and_keeps_user_edits(store, monkeypatch):
    kb = KnowledgeBase(store)
    docs = kb.list()
    assert len(docs) == len(SEED_DOCS)
    assert kb.seed() == {"added": 0, "updated": 0}
    assert len(kb.list()) == len(SEED_DOCS)
    risk = next(d for d in docs if d["builtin_key"] == "risk-rules")
    assert risk["pinned"]
    kb.update(risk["id"], body="# My own risk rules\n0.5% per trade")
    pip = next(d for d in docs if d["builtin_key"] == "pip-convention")
    assert kb.delete(pip["id"])
    # a newer shipped version: untouched docs refresh, edited ones stay, deleted ones stay deleted
    bumped = [dict(d, version=d["version"] + 1, body=d["body"] + "\nNEW LINE") for d in SEED_DOCS]
    monkeypatch.setattr(kbmod, "SEED_DOCS", bumped)
    res = kb.seed()
    assert res["added"] == 0 and res["updated"] == len(SEED_DOCS) - 2
    assert kb.get(risk["id"])["body"].startswith("# My own risk rules")
    assert all(d["builtin_key"] != "pip-convention" for d in kb.list())
    exness = next(d for d in kb.list() if d["builtin_key"] == "exness-costs")
    assert kb.get(exness["id"])["body"].endswith("NEW LINE")
    # restoring a deleted built-in brings it back once, on request
    restored = kb.restore_builtin("pip-convention")
    assert restored and "10 pips" in restored["body"]


def test_search_ranks_the_right_document(store):
    kb = KnowledgeBase(store)
    assert kb.fts
    hits = run(kb.search("daily loss limit max drawdown"))["hits"]
    assert hits[0]["title"].startswith("Junait's risk rules")
    hits = run(kb.search("triple swap Wednesday"))["hits"]
    assert hits[0]["title"].startswith("Exness")
    hits = run(kb.search("GS14 volume profile retest"))["hits"]
    assert "GS14" in hits[0]["title"]
    hits = run(kb.search("trailing consistency news", kind="prop"))["hits"]
    assert hits and all(h["kind"] == "prop" for h in hits)
    assert run(kb.search("zzzqqq nothing"))["hits"] == []
    # Bangla text is indexed too
    d = kb.create("লন্ডন সেশন নোট", "লন্ডন সেশনে আমি শুধু গোল্ড ট্রেড করি, নিউজের আগে না।", "note")
    hits = run(kb.search("গোল্ড ট্রেড"))["hits"]
    assert hits[0]["doc_id"] == d["id"]


def test_long_documents_are_chunked_with_overlap(store):
    body = " ".join(f"sentence {i} about liquidity sweeps and order blocks." for i in range(200))
    chunks = chunk_text("t", body)
    assert len(chunks) > 5 and all(len(c) <= 820 for c in chunks)
    # overlap: the end of one chunk appears at the start of the next
    assert chunks[0][-60:].split()[-1] in chunks[1][:200]
    kb = KnowledgeBase(store)
    doc = kb.create("Long", body + " unique-marker-xyz", "research")
    hits = run(kb.search("unique-marker-xyz"))["hits"]
    assert hits and hits[0]["doc_id"] == doc["id"]
    n = store.one("SELECT COUNT(*) AS n FROM ai_kb_chunks WHERE doc_id=?", (doc["id"],))["n"]
    assert n == len(chunk_text("Long", body + " unique-marker-xyz"))
    kb.update(doc["id"], body="short now")
    assert store.one("SELECT COUNT(*) AS n FROM ai_kb_chunks WHERE doc_id=?", (doc["id"],))["n"] == 1
    assert run(kb.search("unique-marker-xyz"))["hits"] == []


def test_like_fallback_without_fts5(store):
    kb = KnowledgeBase(store, use_fts=False)
    assert not kb.fts
    res = run(kb.search("triple swap Wednesday"))
    assert res["mode"] == "like" and res["hits"][0]["title"].startswith("Exness")
    d = kb.create("Asia range", "Asia session range breakout notes", "strategy")
    assert run(kb.search("asia range"))["hits"][0]["doc_id"] == d["id"]


def test_validation_and_import(store):
    kb = KnowledgeBase(store)
    with pytest.raises(ValueError):
        kb.create("x", "y", "nonsense")
    with pytest.raises(ValueError):
        kb.create("x", "a" * 200_001, "note")
    d = kb.import_text("my-plan.md", "# London plan\nWait for the sweep.", "strategy")
    assert d["title"] == "London plan" and d["source"] == "import"
    with pytest.raises(ValueError):
        kb.import_text("evil.exe", "x")


def test_hybrid_search_with_ollama_embeddings(store):
    def handler(request: httpx.Request):
        body = json.loads(request.content)
        assert request.url.path == "/api/embed" and body["model"] == "nomic-embed-text"
        vecs = [[1.0, 0.0, 0.0] if "gold" in t.lower() or "xau" in t.lower() else [0.0, 1.0, 0.0] for t in body["input"]]
        return httpx.Response(200, json={"embeddings": vecs})

    kb = KnowledgeBase(store, http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    kb.set_embedding_config(True, "http://127.0.0.1:11434", "nomic-embed-text")
    res = run(kb.search("gold"))
    assert res["mode"] == "bm25+semantic"
    assert any("cosine" in h for h in res["hits"])
    assert store.one("SELECT COUNT(*) AS n FROM ai_kb_chunks WHERE vec IS NULL")["n"] == 0


def test_semantic_failure_falls_back_to_bm25(store):
    def handler(request):
        return httpx.Response(500, text="model not found")

    kb = KnowledgeBase(store, http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    kb.set_embedding_config(True, "http://127.0.0.1:11434", "nomic-embed-text")
    res = run(kb.search("triple swap"))
    assert res["mode"] == "bm25" and "note" in res and res["hits"]
    with pytest.raises(ValueError):
        kb.set_embedding_config(True, "file:///etc/passwd", "m")
