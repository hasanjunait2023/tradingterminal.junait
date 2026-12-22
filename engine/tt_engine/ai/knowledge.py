"""Knowledge base: Junait's rules, strategies, methodology, broker/prop notes and research reports.

Documents live in SQLite and are split into ~800 character chunks with overlap. Search ranks chunks with
SQLite FTS5 BM25 (title words weigh more), falling back to a LIKE scan when FTS5 is missing. When an
Ollama embeddings model is configured (kv "ai.embeddings"), chunks also get vectors and search becomes
hybrid (reciprocal rank fusion of BM25 and cosine similarity). Everything works offline without it.

Vector index: when the sqlite-vec extension loads (the `sqlite-vec` package, and a Python whose sqlite3 can load
extensions: python.org builds can, some conda/macOS builds can't), the chunk vectors are also kept in a vec0 table
(ai_kb_vec, cosine distance) and the nearest chunks come from it instead of a scan of every vector. Its candidates are
re-scored with the same exact cosine as the scan and cut at a boundary the index can't get wrong, so both give the same
hits in the same order. The index is rebuilt when the embedding model or its dimension changes, rows go with their
document, and it is checked against the chunks before use (it may have missed edits made while it could not load).
Without the extension the scan answers, and AI settings shows why (embedding_config()["vector_index"]).

Bangla: the word index keeps Bangla vowel signs inside words, a trigram index finds Bangla text by any three-letter
piece, and queries are expanded with the other spellings of common trading words (gold / গোল্ড / সোনা, translit.py).
"""
from __future__ import annotations

import array
import hashlib
import json
import math
import re
import sqlite3
import uuid
from typing import Any, Optional
from urllib.parse import urlsplit

import httpx

from ..db import Store, now_ms
from .common import clip, ensure_schema, fts5_available, tokens, tx
from .memory import secret_reason
from .seed_knowledge import SEED_DOCS
from .translit import BN_TOKENCHARS, expand, has_bangla

KINDS = ("rules", "strategy", "methodology", "research", "broker", "prop", "note")
CHUNK = 800
OVERLAP = 150
MAX_BODY = 200_000
EMB_KEY = "ai.embeddings"
TOMBSTONES = "ai.kb.deleted_builtins"
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})
FTS_VERSION_KEY = "ai.kb.fts_version"
FTS_VERSION = 2  # 2: Bangla vowel signs are token characters; trigram index added
VEC_TABLE = "ai_kb_vec"
VEC_META_KEY = "ai.kb.vec_meta"
VEC_K_MAX = 4096  # sqlite-vec's largest k; a bigger candidate set is scanned instead
VEC_EPS = 1e-6  # float32 distance in the index vs the exact cosine: the boundary must clear this


def load_vec(store: Store) -> dict[str, Any]:
    """Loads sqlite-vec into the store's connection once per connection (a restore opens a new one). Extension
    loading is switched on only for the load and off again, so SQL can never load another extension."""
    conn = getattr(store, "_conn", None)
    cached = getattr(store, "_tt_vec", None)
    if cached is not None and cached[0] is conn:
        return cached[1]
    st: dict[str, Any] = {"available": False, "version": "", "reason": ""}
    try:
        import sqlite_vec  # type: ignore[import-not-found]
    except ImportError:
        st["reason"] = "the sqlite-vec package is not installed (pip install -r requirements.txt)"
    else:
        with store._lock:  # noqa: SLF001
            try:
                conn.enable_load_extension(True)  # type: ignore[union-attr]
            except AttributeError:
                st["reason"] = "this Python's sqlite3 can't load extensions (python.org builds can)"
            except sqlite3.Error as e:
                st["reason"] = f"extension loading is off in this SQLite ({e})"
            else:
                try:
                    sqlite_vec.load(conn)
                    st["version"] = conn.execute("SELECT vec_version()").fetchone()[0]  # type: ignore[union-attr]
                    st["available"] = True
                except Exception as e:  # noqa: BLE001 - a broken or foreign binary: the scan answers
                    st["reason"] = f"sqlite-vec did not load ({type(e).__name__}: {str(e)[:120]})"
                finally:
                    try:
                        conn.enable_load_extension(False)  # type: ignore[union-attr]
                    except sqlite3.Error:
                        pass
    store._tt_vec = (conn, st)  # type: ignore[attr-defined]
    return st


def check_no_secret(title: str, body: str, tags: Optional[list[str]] = None) -> None:
    """Documents go into prompts and to model providers, so they must never hold a secret."""
    why = secret_reason("\n".join([title or "", body or "", " ".join(tags or [])]))
    if why:
        raise ValueError(f"refused: this document looks like it holds a secret ({why}). The knowledge base never "
                         "stores passwords, keys, tokens or card/account numbers; remove it and save again.")


def embedding_host(base_url: str) -> str:
    """The host of an embeddings URL (lower case). Raises ValueError for a URL with a user name or password."""
    parts = urlsplit(base_url or "")
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        raise ValueError("the embeddings URL must not contain a user name or password")
    return (parts.hostname or "").lower()


def chunk_text(title: str, body: str, size: int = CHUNK, overlap: int = OVERLAP) -> list[str]:
    """Split on paragraph/sentence boundaries into pieces of about `size` chars, `overlap` shared."""
    body = (body or "").strip()
    if not body:
        return [title]
    if len(body) <= size:
        return [body]
    out: list[str] = []
    start = 0
    n = len(body)
    while start < n:
        end = min(n, start + size)
        if end < n:
            window = body[start:end]
            cut = max(window.rfind("\n\n"), window.rfind("\n"), window.rfind(". "), window.rfind("। "))
            if cut > size * 0.5:
                end = start + cut + 1
        piece = body[start:end].strip()
        if piece:
            out.append(piece)
        if end >= n:
            break
        start = max(end - overlap, start + 1)
        # begin the next chunk on a word boundary
        sp = body.find(" ", start, min(n, start + 40))
        if sp != -1:
            start = sp + 1
    return out


def _fts_query(q: str) -> str:
    toks = expand(tokens(q)[:24])
    return " OR ".join(f'"{t}"*' for t in dict.fromkeys(toks) if '"' not in t)


def _tri_query(q: str) -> str:
    """Trigram MATCH for the Bangla words of a query (3+ letters; the trigram index needs at least three)."""
    toks = [t for t in expand(tokens(q)[:24]) if has_bangla(t) and len(t) >= 3 and '"' not in t]
    return " OR ".join(f'"{t}"' for t in dict.fromkeys(toks))


def _pack(vec: list[float]) -> bytes:
    return array.array("f", vec).tobytes()


def _unpack(b: bytes) -> list[float]:
    a = array.array("f")
    a.frombytes(b)
    return a.tolist()


def _cos(a: list[float], b: list[float]) -> float:
    if not a or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


class KnowledgeBase:
    def __init__(self, store: Store, use_fts: Optional[bool] = None, http: Optional[httpx.AsyncClient] = None,
                 use_vec: Optional[bool] = None):
        """use_vec False: never use the sqlite-vec index (the scan answers); None: use it when it loads."""
        ensure_schema(store)
        self.store = store
        self.use_vec = use_vec
        self.fts = fts5_available(store) if use_fts is None else use_fts
        self.http = http
        self.tri = False
        if self.fts:
            try:
                ver = int(store.kv_get(FTS_VERSION_KEY, 1) or 1)
                if ver < FTS_VERSION:  # derived indexes only: rebuilt from ai_kb_chunks below
                    store.execute("DROP TABLE IF EXISTS ai_kb_fts")
                store.execute("CREATE VIRTUAL TABLE IF NOT EXISTS ai_kb_fts USING fts5(doc_id UNINDEXED, chunk_id UNINDEXED, "
                              f"title, text, tokenize=\"unicode61 remove_diacritics 2 tokenchars '{BN_TOKENCHARS}'\")")
                try:
                    if ver < FTS_VERSION:
                        store.execute("DROP TABLE IF EXISTS ai_kb_tri")
                    store.execute("CREATE VIRTUAL TABLE IF NOT EXISTS ai_kb_tri USING fts5(doc_id UNINDEXED, "
                                  "chunk_id UNINDEXED, text, tokenize='trigram')")
                    self.tri = True
                except sqlite3.OperationalError:  # SQLite older than 3.34: no trigram tokenizer
                    self.tri = False
                if ver < FTS_VERSION:
                    self._reindex()
                    store.kv_set(FTS_VERSION_KEY, FTS_VERSION)
            except sqlite3.OperationalError:
                self.fts = False
        self.seed()

    def _reindex(self) -> None:
        """Fills the word and trigram indexes from the stored chunks (after a tokenizer change)."""
        rows = self.store.query("SELECT c.id, c.doc_id, c.text, d.title FROM ai_kb_chunks c JOIN ai_kb_docs d ON d.id=c.doc_id")
        with tx(self.store):
            self.store.execute("DELETE FROM ai_kb_fts")
            if self.tri:
                self.store.execute("DELETE FROM ai_kb_tri")
            for r in rows:
                self.store.execute("INSERT INTO ai_kb_fts(doc_id,chunk_id,title,text) VALUES(?,?,?,?)",
                                   (r["doc_id"], r["id"], r["title"], r["text"]))
                if self.tri:
                    self.store.execute("INSERT INTO ai_kb_tri(doc_id,chunk_id,text) VALUES(?,?,?)",
                                       (r["doc_id"], r["id"], r["title"] + "\n" + r["text"]))

    # ----- seed ---------------------------------------------------------------------------
    def seed(self) -> dict[str, int]:
        """Idempotent: adds missing built-ins, refreshes untouched ones whose version went up, never touches
        documents Junait edited, and never brings back ones he deleted."""
        deleted = set(self.store.kv_get(TOMBSTONES, []) or [])
        added = updated = 0
        for d in SEED_DOCS:
            if d["key"] in deleted:
                continue
            row = self.store.one("SELECT id, builtin_version, user_edited FROM ai_kb_docs WHERE builtin_key=?", (d["key"],))
            if row is None:
                self._write(None, d["title"], d["kind"], d["tags"], d["body"], "builtin", pinned=bool(d.get("pinned")),
                            builtin_key=d["key"], builtin_version=d["version"])
                added += 1
            elif not row["user_edited"] and (row["builtin_version"] or 0) < d["version"]:
                self._write(row["id"], d["title"], d["kind"], d["tags"], d["body"], "builtin", builtin_version=d["version"],
                            keep_pin=True)
                updated += 1
        return {"added": added, "updated": updated}

    def builtin_body(self, key: str) -> Optional[str]:
        return next((d["body"] for d in SEED_DOCS if d["key"] == key), None)

    # ----- write --------------------------------------------------------------------------
    def _write(self, doc_id: Optional[str], title: str, kind: str, tags: list[str], body: str, source: str,
               pinned: Optional[bool] = None, builtin_key: Optional[str] = None, builtin_version: Optional[int] = None,
               user_edit: bool = False, keep_pin: bool = False) -> str:
        if kind not in KINDS:
            raise ValueError(f"kind must be one of {', '.join(KINDS)}")
        title = (title or "").strip()[:200] or "Untitled"
        if len(body.encode("utf-8")) > MAX_BODY:
            raise ValueError("document body is larger than 200 KB")
        tags = [t.strip()[:40] for t in (tags or []) if t and t.strip()][:30]
        t = now_ms()
        chunks = chunk_text(title, body)
        with tx(self.store):
            if doc_id is None:
                doc_id = f"kb-{uuid.uuid4().hex[:10]}"
                self.store.execute(
                    "INSERT INTO ai_kb_docs(id,title,kind,tags,body,source,builtin_key,builtin_version,user_edited,pinned,"
                    "created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (doc_id, title, kind, json.dumps(tags, ensure_ascii=False), body, source, builtin_key, builtin_version,
                     1 if user_edit else 0, 1 if pinned else 0, t, t))
            else:
                sets = "title=?, kind=?, tags=?, body=?, updated_ms=?"
                params: list[Any] = [title, kind, json.dumps(tags, ensure_ascii=False), body, t]
                if user_edit:
                    sets += ", user_edited=1"
                if builtin_version is not None:
                    sets += ", builtin_version=?"
                    params.append(builtin_version)
                if pinned is not None and not keep_pin:
                    sets += ", pinned=?"
                    params.append(1 if pinned else 0)
                self.store.execute(f"UPDATE ai_kb_docs SET {sets} WHERE id=?", (*params, doc_id))
                self._drop_chunks(doc_id)
            for i, c in enumerate(chunks):
                cur = self.store.execute("INSERT INTO ai_kb_chunks(doc_id,seq,text) VALUES(?,?,?)", (doc_id, i, c))
                if self.fts:
                    self.store.execute("INSERT INTO ai_kb_fts(doc_id,chunk_id,title,text) VALUES(?,?,?,?)",
                                       (doc_id, cur.lastrowid, title, c))
                if self.tri:
                    self.store.execute("INSERT INTO ai_kb_tri(doc_id,chunk_id,text) VALUES(?,?,?)",
                                       (doc_id, cur.lastrowid, title + "\n" + c))
        return doc_id

    def _drop_chunks(self, doc_id: str) -> None:
        if self._vec_table_ready():  # the document's vectors leave the index with its chunks
            self.store.execute(f"DELETE FROM {VEC_TABLE} WHERE rowid IN (SELECT id FROM ai_kb_chunks WHERE doc_id=?)",
                               (doc_id,))
        if self.fts:
            self.store.execute("DELETE FROM ai_kb_fts WHERE doc_id=?", (doc_id,))
        if self.tri:
            self.store.execute("DELETE FROM ai_kb_tri WHERE doc_id=?", (doc_id,))
        self.store.execute("DELETE FROM ai_kb_chunks WHERE doc_id=?", (doc_id,))

    def create(self, title: str, body: str, kind: str = "note", tags: Optional[list[str]] = None, source: str = "user",
               pinned: bool = False) -> dict[str, Any]:
        if source not in ("user", "ai", "import"):
            raise ValueError("bad source")
        check_no_secret(title, body, tags)
        return self.get(self._write(None, title, kind, tags or [], body, source, pinned=pinned))  # type: ignore[return-value]

    def update(self, doc_id: str, *, title: Optional[str] = None, body: Optional[str] = None, kind: Optional[str] = None,
               tags: Optional[list[str]] = None, pinned: Optional[bool] = None) -> Optional[dict[str, Any]]:
        cur = self.get(doc_id)
        if cur is None:
            return None
        content_changed = any(v is not None and v != cur[k] for k, v in
                              (("title", title), ("body", body), ("kind", kind), ("tags", tags)))
        if content_changed:
            check_no_secret(title if title is not None else cur["title"], body if body is not None else cur["body"],
                            tags if tags is not None else cur["tags"])
            self._write(doc_id, title if title is not None else cur["title"], kind or cur["kind"],
                        tags if tags is not None else cur["tags"], body if body is not None else cur["body"], cur["source"],
                        pinned=pinned, user_edit=True)
        elif pinned is not None:
            self.set_pinned(doc_id, pinned)
        return self.get(doc_id)

    def set_pinned(self, doc_id: str, pinned: bool) -> bool:
        return self.store.execute("UPDATE ai_kb_docs SET pinned=? WHERE id=?", (1 if pinned else 0, doc_id)).rowcount > 0

    def delete(self, doc_id: str) -> bool:
        row = self.store.one("SELECT builtin_key FROM ai_kb_docs WHERE id=?", (doc_id,))
        if row is None:
            return False
        with tx(self.store):
            self._drop_chunks(doc_id)
            self.store.execute("DELETE FROM ai_kb_docs WHERE id=?", (doc_id,))
        if row["builtin_key"]:
            dead = list(self.store.kv_get(TOMBSTONES, []) or [])
            if row["builtin_key"] not in dead:
                self.store.kv_set(TOMBSTONES, dead + [row["builtin_key"]])
        return True

    def restore_builtin(self, key: str) -> Optional[dict[str, Any]]:
        """Brings back (or resets) a built-in document to its shipped text."""
        d = next((x for x in SEED_DOCS if x["key"] == key), None)
        if d is None:
            return None
        self.store.kv_set(TOMBSTONES, [k for k in (self.store.kv_get(TOMBSTONES, []) or []) if k != key])
        row = self.store.one("SELECT id FROM ai_kb_docs WHERE builtin_key=?", (key,))
        if row:
            self._write(row["id"], d["title"], d["kind"], d["tags"], d["body"], "builtin", builtin_version=d["version"],
                        keep_pin=True)
            self.store.execute("UPDATE ai_kb_docs SET user_edited=0 WHERE id=?", (row["id"],))
            return self.get(row["id"])
        return self.get(self._write(None, d["title"], d["kind"], d["tags"], d["body"], "builtin",
                                    pinned=bool(d.get("pinned")), builtin_key=key, builtin_version=d["version"]))

    def import_text(self, filename: str, content: str, kind: str = "note", tags: Optional[list[str]] = None) -> dict[str, Any]:
        name = (filename or "").strip()
        if not re.search(r"\.(md|markdown|txt)$", name, re.I):
            raise ValueError("only .md and .txt files can be imported")
        if "\x00" in content:
            raise ValueError("the file is not text")
        title = re.sub(r"\.(md|markdown|txt)$", "", name.rsplit("/", 1)[-1].rsplit("\\", 1)[-1], flags=re.I)
        m = re.match(r"\s*#\s+(.+)", content)
        if m:
            title = m.group(1).strip()
        return self.create(title, content, kind, tags, source="import")

    # ----- read ---------------------------------------------------------------------------
    @staticmethod
    def _row(r: dict[str, Any], with_body: bool = True) -> dict[str, Any]:
        out = {"id": r["id"], "title": r["title"], "kind": r["kind"], "tags": json.loads(r["tags"] or "[]"),
               "source": r["source"], "builtin_key": r["builtin_key"], "user_edited": bool(r["user_edited"]),
               "pinned": bool(r["pinned"]), "created_ms": r["created_ms"], "updated_ms": r["updated_ms"],
               "size": len(r["body"] or "")}
        if with_body:
            out["body"] = r["body"]
        else:
            out["preview"] = clip(re.sub(r"\s+", " ", r["body"] or ""), 160)
        return out

    def get(self, doc_id: str) -> Optional[dict[str, Any]]:
        r = self.store.one("SELECT * FROM ai_kb_docs WHERE id=?", (doc_id,))
        return self._row(r) if r else None

    def list(self, kind: Optional[str] = None) -> list[dict[str, Any]]:
        if kind:
            rows = self.store.query("SELECT * FROM ai_kb_docs WHERE kind=? ORDER BY pinned DESC, updated_ms DESC", (kind,))
        else:
            rows = self.store.query("SELECT * FROM ai_kb_docs ORDER BY pinned DESC, updated_ms DESC")
        return [self._row(r, with_body=False) for r in rows]

    def pinned(self) -> list[dict[str, Any]]:
        return [self._row(r) for r in self.store.query("SELECT * FROM ai_kb_docs WHERE pinned=1 ORDER BY updated_ms DESC")]

    # ----- search -------------------------------------------------------------------------
    def _bm25(self, q: str, kind: Optional[str], n: int) -> list[dict[str, Any]]:
        if self.fts:
            fq = _fts_query(q)
            if not fq:
                return []
            sql = ("SELECT f.doc_id, f.chunk_id, bm25(ai_kb_fts, 0, 0, 4.0, 1.0) AS score, "
                   "snippet(ai_kb_fts, 3, '[', ']', '…', 48) AS snip FROM ai_kb_fts f "
                   "JOIN ai_kb_docs d ON d.id=f.doc_id WHERE ai_kb_fts MATCH ?")
            params: list[Any] = [fq]
            if kind:
                sql += " AND d.kind=?"
                params.append(kind)
            sql += " ORDER BY score LIMIT ?"
            params.append(n)
            try:
                rows = self.store.query(sql, params)
            except sqlite3.OperationalError:
                return self._like(q, kind, n)
            return [{"doc_id": r["doc_id"], "chunk_id": r["chunk_id"], "bm25": -float(r["score"]), "snippet": r["snip"]}
                    for r in rows]
        return self._like(q, kind, n)

    def _trigram(self, q: str, kind: Optional[str], n: int) -> list[dict[str, Any]]:
        tq = _tri_query(q)
        if not tq:
            return []
        sql = ("SELECT t.doc_id, t.chunk_id, bm25(ai_kb_tri) AS score, snippet(ai_kb_tri, 2, '[', ']', '…', 24) AS snip "
               "FROM ai_kb_tri t JOIN ai_kb_docs d ON d.id=t.doc_id WHERE ai_kb_tri MATCH ?")
        params: list[Any] = [tq]
        if kind:
            sql += " AND d.kind=?"
            params.append(kind)
        try:
            rows = self.store.query(sql + " ORDER BY score LIMIT ?", params + [n])
        except sqlite3.OperationalError:
            return []
        return [{"doc_id": r["doc_id"], "chunk_id": r["chunk_id"], "bm25": -float(r["score"]), "snippet": r["snip"]}
                for r in rows]

    def _like(self, q: str, kind: Optional[str], n: int) -> list[dict[str, Any]]:
        """No FTS5: score chunks by how many query words they contain (title words count double)."""
        toks = list(dict.fromkeys(expand(tokens(q))))[:24]
        if not toks:
            return []
        where = " OR ".join(["lower(c.text) LIKE ? OR lower(d.title) LIKE ?"] * len(toks))
        params: list[Any] = []
        for t in toks:
            params += [f"%{t}%", f"%{t}%"]
        sql = f"SELECT c.id, c.doc_id, c.text, d.title FROM ai_kb_chunks c JOIN ai_kb_docs d ON d.id=c.doc_id WHERE ({where})"
        if kind:
            sql += " AND d.kind=?"
            params.append(kind)
        scored = []
        for r in self.store.query(sql + " LIMIT 2000", params):
            text, title = r["text"].lower(), r["title"].lower()
            s = sum(min(text.count(t), 5) + 2 * (t in title) for t in toks)
            first = min((text.find(t) for t in toks if t in text), default=0)
            snip = r["text"][max(0, first - 80): first + 220]
            scored.append({"doc_id": r["doc_id"], "chunk_id": r["id"], "bm25": float(s), "snippet": snip.strip()})
        scored.sort(key=lambda x: -x["bm25"])
        return scored[:n]

    def embedding_config(self) -> dict[str, Any]:
        cfg = self.store.kv_get(EMB_KEY, None) or {}
        return {"enabled": bool(cfg.get("enabled")), "base_url": cfg.get("base_url") or "http://127.0.0.1:11434",
                "model": cfg.get("model") or "nomic-embed-text", "remote": bool(cfg.get("remote")),
                "vector_index": self.vec_status()}

    def set_embedding_config(self, enabled: bool, base_url: str, model: str, allow_remote: bool = False) -> dict[str, Any]:
        """Every knowledge chunk is sent to this URL, so it must be this PC (127.0.0.1, ::1, localhost) unless the
        same request says explicitly that a remote embeddings server is wanted (allow_remote)."""
        if not re.match(r"^https?://[^\s/]+(:\d+)?(/[^\s]*)?$", base_url or ""):
            raise ValueError("base_url must be an http(s) URL")
        host = embedding_host(base_url)
        if not host:
            raise ValueError("base_url must name a host")
        if host not in LOOPBACK_HOSTS and not allow_remote:
            raise ValueError("the embeddings server must run on this PC (127.0.0.1, ::1 or localhost): every knowledge "
                             "document is sent to it. To use a server elsewhere, turn on remote embeddings explicitly.")
        if not re.match(r"^[\w.:/-]{1,100}$", model or ""):
            raise ValueError("bad model name")
        remote = host not in LOOPBACK_HOSTS
        self.store.kv_set(EMB_KEY, {"enabled": enabled, "base_url": base_url.rstrip("/"), "model": model, "remote": remote})
        return self.embedding_config()

    @staticmethod
    def _embedding_allowed(cfg: dict[str, Any]) -> None:
        """A config stored before the local-only rule (or edited by hand) is not used for a remote host."""
        host = embedding_host(cfg.get("base_url") or "")
        if host not in LOOPBACK_HOSTS and not cfg.get("remote"):
            raise PermissionError("the embeddings URL is not on this PC and remote embeddings are not turned on")

    async def _embed(self, texts: list[str], cfg: dict[str, Any]) -> list[list[float]]:
        self._embedding_allowed(cfg)
        own = self.http is None
        client = self.http or httpx.AsyncClient(timeout=60)
        try:
            r = await client.post(cfg["base_url"] + "/api/embed", json={"model": cfg["model"], "input": texts})
            r.raise_for_status()
            vecs = r.json().get("embeddings") or []
        finally:
            if own:
                await client.aclose()
        if len(vecs) != len(texts):
            raise RuntimeError("embedding count mismatch")
        return vecs

    async def embed_pending(self, limit: int = 256) -> int:
        """Gives vectors to chunks that have none (or were made with another model)."""
        cfg = self.embedding_config()
        if not cfg["enabled"]:
            return 0
        rows = self.store.query("SELECT id, text FROM ai_kb_chunks WHERE vec IS NULL OR vec_model IS NOT ? LIMIT ?",
                                (cfg["model"], limit))
        done = 0
        for i in range(0, len(rows), 32):
            part = rows[i:i + 32]
            vecs = await self._embed([r["text"] for r in part], cfg)
            for r, v in zip(part, vecs):
                self.store.execute("UPDATE ai_kb_chunks SET vec=?, vec_model=? WHERE id=?", (_pack(v), cfg["model"], r["id"]))
                done += 1
        if done:
            self.vec_sync(cfg["model"])  # new vectors join the index (or a new model/dimension rebuilds it)
        return done

    # ----- sqlite-vec index -------------------------------------------------------------------
    def _vec_loaded(self) -> bool:
        return self.use_vec is not False and load_vec(self.store)["available"]

    def _vec_table_ready(self) -> bool:
        return self._vec_loaded() and self.store.one(
            "SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?", (VEC_TABLE,)) is not None

    _NONZERO = "vec != zeroblob(length(vec))"  # a zero vector has no direction: it stays out of the index

    def _vec_counts(self, model: str, dim: int) -> dict[str, Any]:
        el = self.store.one(f"SELECT COUNT(*) AS n, TOTAL(id) AS s FROM ai_kb_chunks WHERE vec_model=? AND length(vec)=? "
                            f"AND {self._NONZERO}", (model, dim * 4))
        zeros = self.store.one(f"SELECT COUNT(*) AS n FROM ai_kb_chunks WHERE vec_model=? AND length(vec)=? "
                               f"AND NOT ({self._NONZERO})", (model, dim * 4))
        allm = self.store.one("SELECT COUNT(*) AS n FROM ai_kb_chunks WHERE vec_model=? AND vec IS NOT NULL", (model,))
        return {"n": int(el["n"]), "s": float(el["s"] or 0), "zeros": int(zeros["n"]),
                "mixed": int(allm["n"]) != int(el["n"]) + int(zeros["n"])}

    def vec_sync(self, model: str) -> dict[str, Any]:
        """Makes the index hold exactly the chunks embedded with `model` (one dimension, zero vectors left out).
        Rebuilds the table when the model or the dimension changed; otherwise adds missing rows and drops stale ones
        (a cheap count/sum check first, so a search in step does no work). Returns the status."""
        if not self._vec_loaded():
            return self.vec_status()
        row = self.store.one("SELECT length(vec) AS n FROM ai_kb_chunks WHERE vec_model=? AND vec IS NOT NULL "
                             "ORDER BY id LIMIT 1", (model,))
        if row is None or not row["n"] or row["n"] % 4:
            return self.vec_status()
        dim = int(row["n"]) // 4
        meta = self.store.kv_get(VEC_META_KEY, None) or {}
        exists = self.store.one("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name=?", (VEC_TABLE,)) is not None
        want = self._vec_counts(model, dim)
        with tx(self.store):
            rebuild = not exists or meta.get("model") != model or meta.get("dim") != dim
            if rebuild:
                self.store.execute(f"DROP TABLE IF EXISTS {VEC_TABLE}")
                self.store.execute(f"CREATE VIRTUAL TABLE {VEC_TABLE} USING vec0(embedding float[{dim}] "
                                   "distance_metric=cosine)")
                have: set[int] = set()
            else:
                got = self.store.one(f"SELECT COUNT(*) AS n, TOTAL(rowid) AS s FROM {VEC_TABLE}")
                in_step = int(got["n"]) == want["n"] and float(got["s"] or 0) == want["s"]
                have = set() if in_step else {r["rowid"] for r in self.store.query(f"SELECT rowid FROM {VEC_TABLE}")}
            if rebuild or not in_step:
                rows = self.store.query(f"SELECT id, vec FROM ai_kb_chunks WHERE vec_model=? AND length(vec)=? "
                                        f"AND {self._NONZERO}", (model, dim * 4))
                ids = {r["id"] for r in rows}
                for stale in have - ids:
                    self.store.execute(f"DELETE FROM {VEC_TABLE} WHERE rowid=?", (stale,))
                for r in rows:
                    if r["id"] not in have:
                        self.store.execute(f"INSERT INTO {VEC_TABLE}(rowid, embedding) VALUES(?, ?)", (r["id"], r["vec"]))
            new_meta = {"model": model, "dim": dim, "zeros": want["zeros"], "mixed": want["mixed"]}
            if new_meta != meta:
                self.store.kv_set(VEC_META_KEY, new_meta)
        return self.vec_status()

    def vec_status(self) -> dict[str, Any]:
        """What AI settings shows: whether sqlite-vec answers semantic search, and why not."""
        if self.use_vec is False:
            return {"engine": "scan", "available": False, "version": "", "reason": "turned off", "rows": 0}
        st = load_vec(self.store)
        out: dict[str, Any] = {"engine": "sqlite-vec" if st["available"] else "scan", "available": st["available"],
                               "version": st["version"], "reason": st["reason"], "rows": 0}
        if st["available"] and self._vec_table_ready():
            meta = self.store.kv_get(VEC_META_KEY, None) or {}
            out.update(rows=int(self.store.one(f"SELECT COUNT(*) AS n FROM {VEC_TABLE}")["n"]), model=meta.get("model"),
                       dim=meta.get("dim"))
            if meta.get("mixed"):
                out.update(engine="scan", reason="vectors of more than one dimension for this model: re-embed to use the index")
        return out

    def _semantic(self, qv: list[float], model: str, kind: Optional[str], n: int) -> tuple[list[tuple[float, dict[str, Any]]], str]:
        """The n chunks nearest to qv, best first, ties by chunk id: (hits, "sqlite-vec" or "scan"). Both engines give
        the same list; the index only narrows down which vectors are scored."""
        if self._vec_loaded():
            try:
                got = self._vec_knn(qv, model, kind, n)
            except sqlite3.Error:
                got = None  # a damaged or foreign index: the scan answers
            if got is not None:
                return got, "sqlite-vec"
        sql = ("SELECT c.id, c.doc_id, c.text, c.vec FROM ai_kb_chunks c JOIN ai_kb_docs d ON d.id=c.doc_id "
               "WHERE c.vec IS NOT NULL AND c.vec_model=?")
        params: list[Any] = [model]
        if kind:
            sql += " AND d.kind=?"
            params.append(kind)
        scored = sorted(((_cos(qv, _unpack(r["vec"])), r) for r in self.store.query(sql, params)),
                        key=lambda x: (-x[0], x[1]["id"]))
        return scored[:n], "scan"

    def _vec_knn(self, qv: list[float], model: str, kind: Optional[str], n: int) -> Optional[list[tuple[float, dict[str, Any]]]]:
        meta = self.store.kv_get(VEC_META_KEY, None) or {}
        if meta.get("model") != model or meta.get("dim") != len(qv) or meta.get("mixed") or not any(qv):
            return None
        if not self._vec_table_ready():
            return None
        total = int(self.store.one(f"SELECT COUNT(*) AS n FROM {VEC_TABLE}")["n"])
        if total == 0:
            return None
        q = _pack(qv)
        # zero vectors have no direction, so they are not in the index: they score exactly 0 and join every list
        zeros: list[tuple[float, dict[str, Any]]] = []
        if meta.get("zeros"):
            zsql = (f"SELECT c.id, c.doc_id, c.text, c.vec, d.kind FROM ai_kb_chunks c JOIN ai_kb_docs d ON d.id=c.doc_id "
                    f"WHERE c.vec_model=? AND length(c.vec)=? AND NOT (c.{self._NONZERO})")
            zp: list[Any] = [model, len(qv) * 4]
            if kind:
                zsql += " AND d.kind=?"
                zp.append(kind)
            zeros = [(0.0, r) for r in self.store.query(zsql, zp)]
        k = min(total, max(2 * n, n + 16))
        while True:
            if k > VEC_K_MAX:
                return None
            ids = [r["rowid"] for r in self.store.query(
                f"SELECT rowid FROM {VEC_TABLE} WHERE embedding MATCH ? AND k = ? ORDER BY distance", (q, k))]
            if not ids:
                return None
            marks = ",".join("?" * len(ids))
            rows = self.store.query(f"SELECT c.id, c.doc_id, c.text, c.vec, d.kind FROM ai_kb_chunks c JOIN ai_kb_docs d "
                                    f"ON d.id=c.doc_id WHERE c.id IN ({marks}) AND c.vec_model=?", (*ids, model))
            scored_all = [(_cos(qv, _unpack(r["vec"])), r) for r in rows]
            floor = min((s for s, _ in scored_all), default=0.0)  # every indexed chunk outside the k is at most this close
            scored = sorted([(s, r) for s, r in scored_all if not kind or r["kind"] == kind] + zeros,
                            key=lambda x: (-x[0], x[1]["id"]))
            if k >= total or (len(scored) >= n and scored[n - 1][0] > floor + VEC_EPS):
                return scored[:n]
            k = min(total, k * 4)

    async def search(self, q: str, kind: Optional[str] = None, limit: int = 5) -> dict[str, Any]:
        q = (q or "").strip()[:500]
        limit = max(1, min(int(limit or 5), 20))
        if kind and kind not in KINDS:
            kind = None
        lexical = self._bm25(q, kind, limit * 4)
        mode = "bm25" if self.fts else "like"
        note = None
        fused = {(h["doc_id"], h["chunk_id"]): h for h in lexical}
        ranks: dict[tuple[str, int], float] = {k: 1.0 / (60 + i) for i, k in enumerate(fused)}
        if self.tri and has_bangla(q):
            for i, h in enumerate(self._trigram(q, kind, limit * 4)):
                key = (h["doc_id"], h["chunk_id"])
                ranks[key] = ranks.get(key, 0.0) + 1.0 / (60 + i)
                fused.setdefault(key, h)
            mode += "+trigram"
        cfg = self.embedding_config()
        if cfg["enabled"] and q:
            try:
                await self.embed_pending()
                qv = (await self._embed([q], cfg))[0]
                if self._vec_loaded():
                    self.vec_sync(cfg["model"])  # catches up on edits made while the index could not load
                sem, vector = self._semantic(qv, cfg["model"], kind, limit * 4)
                for i, (sim, r) in enumerate(sem):
                    key = (r["doc_id"], r["id"])
                    ranks[key] = ranks.get(key, 0.0) + 1.0 / (60 + i)
                    fused.setdefault(key, {"doc_id": r["doc_id"], "chunk_id": r["id"], "bm25": 0.0,
                                           "snippet": clip(r["text"], 300)})
                    fused[key]["cosine"] = round(sim, 4)
                mode += "+semantic"
            except Exception as e:  # noqa: BLE001 - semantic search is optional; lexical still answers
                note = f"semantic search unavailable ({type(e).__name__}); used {mode} only"
        order = sorted(fused, key=lambda k: -ranks.get(k, 0.0))
        titles = {r["id"]: r for r in self.store.query("SELECT id, title, kind, source FROM ai_kb_docs")}
        hits, seen = [], set()
        for k in order:
            h = fused[k]
            d = titles.get(h["doc_id"])
            if d is None or h["doc_id"] in seen:
                continue  # one hit per document: the best chunk
            seen.add(h["doc_id"])
            hits.append({"doc_id": h["doc_id"], "title": d["title"], "kind": d["kind"], "source": d["source"],
                         "snippet": clip(h["snippet"], 400),
                         "score": round(ranks.get(k, 0.0) * 1000, 3), "bm25": round(h.get("bm25", 0.0), 4),
                         **({"cosine": h["cosine"]} if "cosine" in h else {})})
            if len(hits) >= limit:
                break
        out: dict[str, Any] = {"query": q, "mode": mode, "hits": hits}
        if "+semantic" in mode:
            out["vector"] = vector
        if note:
            out["note"] = note
        return out

    def content_hash(self) -> str:
        """Changes whenever any document changes (used by evals to label results)."""
        rows = self.store.query("SELECT id, updated_ms FROM ai_kb_docs ORDER BY id")
        return hashlib.sha1(json.dumps(rows).encode()).hexdigest()[:10]
