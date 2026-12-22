"""Journal screenshots: chart pictures taken at entry and exit (and added by hand), stored as files
under <data_dir>/journal_media and listed on the trade's journal entry (journal_entries.screenshots).

Files are named by a random id plus their type (``<32 hex>.png``) and kept in a sub-folder per first
two characters, so a file is found from its id alone and an id can never point outside the folder.
Limits: one picture at most MAX_IMAGE_BYTES; the folder at most ``max_total_mb`` (oldest files go
first) and, when ``keep_days`` is set, nothing older than that. A pruned file's reference is dropped
from its journal entry, so the editor never shows a broken picture.
"""
from __future__ import annotations

import base64
import binascii
import json
import re
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Optional

from .db import Store, now_ms

MAX_IMAGE_BYTES = 4 * 1024 * 1024
DEFAULT_LIMITS = {"max_total_mb": 1024, "keep_days": 0}  # keep_days 0 = keep while there is room
KV_LIMITS = "journal.media"
KINDS = ("entry", "exit", "manual")
MAX_PER_TRADE = 24
ID_RX = re.compile(r"^[0-9a-f]{32}\.(png|jpg|webp)$")
_MAGIC = ((b"\x89PNG\r\n\x1a\n", "png"), (b"\xff\xd8\xff", "jpg"))

_lock = threading.Lock()  # one read-modify-write of a trade's screenshot list at a time


class MediaError(ValueError):
    pass


def media_root(store: Store, fallback: Optional[Path] = None) -> Path:
    """<data_dir>/journal_media next to terminal.db; an in-memory store (tests) uses ``fallback``."""
    if store.path != ":memory:":
        return Path(store.path).parent / "journal_media"
    if fallback is None:
        raise MediaError("the engine runs on an in-memory database; screenshots are off")
    return fallback


def sniff(data: bytes) -> str:
    for magic, ext in _MAGIC:
        if data.startswith(magic):
            return ext
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    raise MediaError("not a PNG, JPEG or WebP picture")


def decode_image(b64: str) -> tuple[bytes, str]:
    """Accepts plain base64 or a data URL. Returns (bytes, extension); refuses anything that is not
    a picture or is larger than MAX_IMAGE_BYTES."""
    if not isinstance(b64, str) or not b64:
        raise MediaError("no picture sent")
    if b64.startswith("data:"):
        b64 = b64.split(",", 1)[1] if "," in b64 else ""
    if len(b64) > MAX_IMAGE_BYTES * 4 // 3 + 16:
        raise MediaError(f"picture larger than {MAX_IMAGE_BYTES // (1024 * 1024)} MB")
    try:
        data = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError) as e:
        raise MediaError("the picture is not valid base64") from e
    if len(data) > MAX_IMAGE_BYTES:
        raise MediaError(f"picture larger than {MAX_IMAGE_BYTES // (1024 * 1024)} MB")
    return data, sniff(data)


def file_path(root: Path, media_id: str) -> Path:
    if not ID_RX.fullmatch(media_id or ""):  # fullmatch: "$" alone would let a trailing newline through
        raise MediaError("bad screenshot id")
    return root / media_id[:2] / media_id


def limits(store: Store) -> dict[str, Any]:
    got = store.kv_get(KV_LIMITS, {}) or {}
    out = dict(DEFAULT_LIMITS)
    for k in out:
        if isinstance(got.get(k), (int, float)) and got[k] >= 0:
            out[k] = int(got[k])
    out["max_total_mb"] = max(50, min(out["max_total_mb"], 50_000))
    out["keep_days"] = min(out["keep_days"], 3650)
    return out


def set_limits(store: Store, max_total_mb: Optional[int] = None, keep_days: Optional[int] = None) -> dict[str, Any]:
    cur = limits(store)
    if max_total_mb is not None:
        cur["max_total_mb"] = int(max_total_mb)
    if keep_days is not None:
        cur["keep_days"] = int(keep_days)
    store.kv_set(KV_LIMITS, {"max_total_mb": cur["max_total_mb"], "keep_days": cur["keep_days"]})
    return limits(store)


def _items(store: Store, account_id: str, position_id: int) -> list[dict[str, Any]]:
    row = store.one("SELECT screenshots FROM journal_entries WHERE account_id=? AND position_id=?", (account_id, position_id))
    if not row or not row["screenshots"]:
        return []
    try:
        v = json.loads(row["screenshots"])
    except (TypeError, ValueError):
        return []
    return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []


def _save_items(store: Store, account_id: str, position_id: int, items: list[dict[str, Any]]) -> None:
    from . import journal

    journal.upsert_entry(store, account_id, position_id, {"screenshots": items})


def list_items(store: Store, account_id: str, position_id: int) -> list[dict[str, Any]]:
    return _items(store, account_id, position_id)


def add(store: Store, root: Path, account_id: str, position_id: int, kind: str, image_b64: Optional[str] = None,
        symbol: str = "", timeframe: str = "", note: str = "", skipped_reason: str = "",
        time_ms: Optional[int] = None) -> dict[str, Any]:
    """Store one picture (or, with ``skipped_reason``, a note that the automatic one could not be
    taken) and list it on the trade. An automatic entry/exit picture replaces an earlier one of
    the same kind, so a reconnect that sends the event twice keeps one."""
    if kind not in KINDS:
        raise MediaError(f"kind must be one of {', '.join(KINDS)}")
    item: dict[str, Any] = {"kind": kind, "time_ms": int(time_ms or now_ms()), "symbol": str(symbol)[:40],
                            "timeframe": str(timeframe)[:10], "note": str(note)[:300]}
    if skipped_reason:
        item.update({"id": None, "skipped": str(skipped_reason)[:200]})
    else:
        data, ext = decode_image(image_b64 or "")
        media_id = f"{uuid.uuid4().hex}.{ext}"
        p = file_path(root, media_id)
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(p.suffix + ".tmp")
        tmp.write_bytes(data)
        tmp.replace(p)
        item.update({"id": media_id, "bytes": len(data)})
    with _lock:
        items = _items(store, account_id, position_id)
        drop: list[dict[str, Any]] = []
        if kind in ("entry", "exit"):
            # a real picture replaces an earlier one (or a skip note) of its kind; a skip note never
            # replaces a picture that is already there
            same = [x for x in items if x.get("kind") == kind]
            if item.get("id") is None and any(x.get("id") for x in same):
                return next(x for x in same if x.get("id"))
            drop = same
        elif len([x for x in items if x.get("kind") == "manual"]) >= MAX_PER_TRADE:
            if item.get("id"):
                file_path(root, item["id"]).unlink(missing_ok=True)
            raise MediaError(f"a trade holds at most {MAX_PER_TRADE} added screenshots")
        items = [x for x in items if x not in drop] + [item]
        _save_items(store, account_id, position_id, items)
    for x in drop:
        if x.get("id"):
            try:
                file_path(root, x["id"]).unlink(missing_ok=True)
            except MediaError:
                pass
    return item


def remove(store: Store, root: Path, account_id: str, position_id: int, media_id: str) -> bool:
    with _lock:
        items = _items(store, account_id, position_id)
        def hit(x: dict[str, Any]) -> bool:  # an id, or "skip:<kind>" for a skip note (it has no id)
            return x.get("id") == media_id if x.get("id") else media_id == f"skip:{x.get('kind')}"
        keep = [x for x in items if not hit(x)]
        if len(keep) == len(items):
            return False
        _save_items(store, account_id, position_id, keep)
    if ID_RX.fullmatch(media_id):
        file_path(root, media_id).unlink(missing_ok=True)
    return True


def usage(root: Path) -> dict[str, Any]:
    files = [p for p in root.glob("*/*") if p.is_file() and ID_RX.match(p.name)] if root.exists() else []
    return {"files": len(files), "bytes": sum(p.stat().st_size for p in files)}


def prune(store: Store, root: Path, now: Optional[float] = None) -> dict[str, Any]:
    """Apply the age and size limits. Oldest files go first. References to removed files are
    dropped from their journal entries. Returns what was removed."""
    lim = limits(store)
    if not root.exists():
        return {"removed": 0, "bytes": 0}
    now = now if now is not None else time.time()
    files = sorted((p for p in root.glob("*/*") if p.is_file() and ID_RX.match(p.name)), key=lambda p: p.stat().st_mtime)
    gone: list[Path] = []
    if lim["keep_days"]:
        cutoff = now - lim["keep_days"] * 86400
        gone += [p for p in files if p.stat().st_mtime < cutoff]
    left = [p for p in files if p not in gone]
    total = sum(p.stat().st_size for p in left)
    cap = lim["max_total_mb"] * 1024 * 1024
    while left and total > cap:
        p = left.pop(0)
        total -= p.stat().st_size
        gone.append(p)
    freed = 0
    for p in gone:
        freed += p.stat().st_size
        p.unlink(missing_ok=True)
    if gone:
        ids = {p.name for p in gone}
        with _lock:
            rows = store.query("SELECT account_id, position_id, screenshots FROM journal_entries WHERE screenshots IS NOT NULL "
                               "AND screenshots != '[]'")
            for r in rows:
                try:
                    items = json.loads(r["screenshots"])
                except (TypeError, ValueError):
                    continue
                if not isinstance(items, list):
                    continue
                keep = [x for x in items if not (isinstance(x, dict) and x.get("id") in ids)]
                if len(keep) != len(items):
                    _save_items(store, r["account_id"], r["position_id"], keep)
    return {"removed": len(gone), "bytes": freed}
