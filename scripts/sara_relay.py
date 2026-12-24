#!/usr/bin/env python3
"""Sara relay server — deployable queue between the Trading Terminal and Sara.

Stdlib only (no pip installs). Run it behind HTTPS (reverse proxy / tunnel);
it binds localhost by default and refuses to start without a token.

    SARA_RELAY_TOKEN=<long random> python3 sara_relay.py [--port 8791] [--db sara-relay.db]

Endpoints (all need header ``X-Sara-Token: <token>`` except GET /health):
    POST /messages          terminal -> queue Boss messages {messages:[...]}
                            -> {acked:[client_id,...]}   (dedupe by client_id)
    GET  /inbox?since=<seq>&wait=<s>
                            Sara side long-poll for Boss messages (wait<=25s)
                            -> {messages:[{seq,...}], typing:false}
    POST /inbox/ack         Sara side marks consumed {seqs:[...]} (bookkeeping)
    POST /replies           Sara side posts a reply {id,text|chunk,final?,
                            audio_url?,proposal?,attachments?} or {type:"typing"}
    GET  /replies?since=<seq>
                            terminal polls replies -> {replies:[...], typing:bool}
    GET  /health            {ok:true} (no auth, no data)

Queue is SQLite: messages survive a relay restart. Dedupe: Boss messages by
client_id; reply chunks are append-only rows sharing the reply id, each with
its own seq, so the terminal merges them in order and re-polls never repeat.
The token is read from the environment only — never commit it, never log it.
Propose-only fence: a reply may carry a proposal for the UI to *Prepare*;
this relay has no order endpoint and cannot trade.
"""
from __future__ import annotations

import argparse
import hmac
import json
import os
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

SCHEMA = """
CREATE TABLE IF NOT EXISTS inbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    client_id TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL,
    acked INTEGER NOT NULL DEFAULT 0,
    created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS replies (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    reply_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
"""

MAX_BODY = 4_000_000


class Relay:
    def __init__(self, db_path: str) -> None:
        self.db = sqlite3.connect(db_path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.lock = threading.Lock()
        self.changed = threading.Condition()
        with self.lock:
            self.db.executescript(SCHEMA)
            self.db.commit()

    def _notify(self) -> None:
        with self.changed:
            self.changed.notify_all()

    def post_messages(self, messages: list) -> list[str]:
        acked = []
        now = int(time.time() * 1000)
        with self.lock:
            for m in messages[:50]:
                if not isinstance(m, dict):
                    continue
                cid = str(m.get("client_id") or "")[:80]
                if not cid:
                    continue
                self.db.execute(
                    "INSERT OR IGNORE INTO inbox(client_id,payload,created_ms) VALUES(?,?,?)",
                    (cid, json.dumps(m, ensure_ascii=False), now))
                acked.append(cid)  # already-queued counts as acked (dedupe, not an error)
            self.db.commit()
        if acked:
            self._notify()
        return acked

    def inbox(self, since: int, wait_s: float) -> list[dict]:
        deadline = time.time() + max(0.0, min(25.0, wait_s))
        while True:
            with self.lock:
                rows = self.db.execute(
                    "SELECT seq,payload FROM inbox WHERE seq>? ORDER BY seq LIMIT 50",
                    (since,)).fetchall()
            if rows or time.time() >= deadline:
                out = []
                for r in rows:
                    item = json.loads(r["payload"])
                    item["seq"] = r["seq"]
                    out.append(item)
                return out
            with self.changed:
                self.changed.wait(timeout=max(0.05, deadline - time.time()))

    def ack_inbox(self, seqs: list) -> int:
        clean = [int(s) for s in seqs if isinstance(s, (int, float))][:200]
        with self.lock:
            cur = self.db.executemany("UPDATE inbox SET acked=1 WHERE seq=?",
                                       [(s,) for s in clean])
            self.db.commit()
            return cur.rowcount

    def post_reply(self, payload: dict) -> dict:
        now = int(time.time() * 1000)
        if payload.get("type") == "typing":
            with self.lock:
                self.db.execute("INSERT OR REPLACE INTO meta(k,v) VALUES('typing_until',?)",
                                (str(now + 15_000),))
                self.db.commit()
            self._notify()
            return {"ok": True, "typing": True}
        rid = str(payload.get("id") or payload.get("client_id") or "")[:80]
        if not rid:
            raise ValueError("reply needs an id")
        with self.lock:
            cur = self.db.execute(
                "INSERT INTO replies(reply_id,payload,created_ms) VALUES(?,?,?)",
                (rid, json.dumps(payload, ensure_ascii=False), now))
            self.db.commit()
            seq = cur.lastrowid
        self._notify()
        return {"ok": True, "seq": seq}

    def replies(self, since: int) -> dict:
        with self.lock:
            rows = self.db.execute(
                "SELECT seq,payload FROM replies WHERE seq>? ORDER BY seq LIMIT 100",
                (since,)).fetchall()
            t = self.db.execute("SELECT v FROM meta WHERE k='typing_until'").fetchone()
        out = []
        for r in rows:
            item = json.loads(r["payload"])
            item["seq"] = r["seq"]
            out.append(item)
        typing = bool(t) and int(t["v"]) > int(time.time() * 1000)
        return {"replies": out, "typing": typing}


def make_handler(relay: Relay, token: str):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):  # quiet; never log headers/bodies (token, messages)
            pass

        def _send(self, code: int, obj: dict) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _authed(self) -> bool:
            got = self.headers.get("X-Sara-Token", "")
            return bool(token) and hmac.compare_digest(got, token)

        def _body(self) -> dict:
            n = int(self.headers.get("Content-Length") or 0)
            if n <= 0 or n > MAX_BODY:
                raise ValueError("bad body size")
            data = json.loads(self.rfile.read(n).decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError("body must be a JSON object")
            return data

        def do_GET(self):
            u = urlparse(self.path)
            q = parse_qs(u.query)
            if u.path.rstrip("/") in ("", "/health"):
                return self._send(200, {"ok": True})
            if not self._authed():
                return self._send(401, {"error": "unauthorized"})
            try:
                since = int((q.get("since") or ["0"])[0])
            except ValueError:
                since = 0
            if u.path == "/inbox":
                try:
                    wait = float((q.get("wait") or ["0"])[0])
                except ValueError:
                    wait = 0.0
                return self._send(200, {"messages": relay.inbox(since, wait)})
            if u.path == "/replies":
                return self._send(200, relay.replies(since))
            return self._send(404, {"error": "not found"})

        def do_POST(self):
            u = urlparse(self.path)
            if not self._authed():
                return self._send(401, {"error": "unauthorized"})
            try:
                body = self._body()
                if u.path == "/messages":
                    msgs = body.get("messages")
                    if not isinstance(msgs, list):
                        raise ValueError("messages must be a list")
                    return self._send(200, {"acked": relay.post_messages(msgs)})
                if u.path == "/inbox/ack":
                    return self._send(200, {"ok": True, "acked": relay.ack_inbox(body.get("seqs") or [])})
                if u.path == "/replies":
                    return self._send(200, relay.post_reply(body))
                return self._send(404, {"error": "not found"})
            except (ValueError, json.JSONDecodeError) as e:
                return self._send(400, {"error": str(e)[:200]})

    return Handler


def main() -> None:
    ap = argparse.ArgumentParser(description="Sara relay (queue between terminal and Sara)")
    ap.add_argument("--host", default="127.0.0.1", help="bind host (keep localhost behind HTTPS proxy)")
    ap.add_argument("--port", type=int, default=8791)
    ap.add_argument("--db", default=os.environ.get("SARA_RELAY_DB", "sara-relay.db"))
    args = ap.parse_args()
    token = os.environ.get("SARA_RELAY_TOKEN", "")
    if len(token) < 16:
        raise SystemExit("SARA_RELAY_TOKEN env var is required (16+ chars); refusing to start open")
    server = ThreadingHTTPServer((args.host, args.port), make_handler(Relay(args.db), token))
    print(f"sara relay listening on {args.host}:{args.port} (db {args.db})", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
