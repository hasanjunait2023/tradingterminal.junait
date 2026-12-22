"""Disk-free guard (audit F4): the data drive filling up mid-trading is the nearest operational cliff.

Thresholds: warn below 5 GiB free, critical below 2 GiB. Critical blocks only bulk writers
(order-flow recording, history backfill downloads, live-quote recording) — orders, journal and
risk paths are never blocked by this guard. Free space also limits the allowance for NEW
recording only (see new_recording_allowance): it must never shrink the cap prune() enforces,
or a healthy-but-small disk would retroactively delete existing recordings Junait never chose
to delete. Deleting his data is his explicit choice (configured cap / retention), never a
silent side effect of free space.
"""
from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any, Callable, Union

GIB = 1024 ** 3
WARN_BYTES = 5 * GIB
BLOCK_BYTES = 2 * GIB

PathLike = Union[str, Path]


def _existing(path: PathLike) -> Path:
    p = Path(path)
    while not p.exists() and p.parent != p:
        p = p.parent
    return p


def disk_free(path: PathLike, usage: Callable[[Any], Any] = shutil.disk_usage) -> int:
    try:
        return int(usage(str(_existing(path))).free)
    except OSError:
        return -1  # unknown: callers treat unknown as allowed (never block trading on a probe failure)


def disk_level(free: int) -> str:
    if free < 0:
        return "unknown"
    if free < BLOCK_BYTES:
        return "critical"
    if free < WARN_BYTES:
        return "warn"
    return "ok"


def disk_status(path: PathLike, usage: Callable[[Any], Any] = shutil.disk_usage) -> dict[str, Any]:
    try:
        u = usage(str(_existing(path)))
        total, free = int(u.total), int(u.free)
    except OSError:
        total, free = 0, -1
    return {"path": str(path), "free_bytes": free, "total_bytes": total, "level": disk_level(free),
            "warn_bytes": WARN_BYTES, "block_bytes": BLOCK_BYTES}


def recording_allowed(free: int) -> bool:
    return free < 0 or free >= BLOCK_BYTES


def new_recording_allowance(configured_total: int, existing_bytes: int, free: int) -> int:
    """Bytes a NEW recording session may still write. Bounded by the headroom under Junait's
    configured total cap and by 25% of free space, so new recording can never promise more
    than the disk has. Existing recordings are untouched whatever this returns: a small
    allowance only shrinks or refuses the new session, it deletes nothing."""
    headroom = max(0, configured_total - max(0, existing_bytes))
    if free < 0:
        return headroom
    return min(headroom, free // 4)


def gib(n: int) -> str:
    return f"{n / GIB:.1f} GiB" if n >= 0 else "unknown"


def block_message(what: str, free: int) -> str:
    return (f"disk guard: only {gib(free)} free on the data drive (below the {gib(BLOCK_BYTES)} floor), "
            f"so {what} is refused to protect the journal and order paths. "
            "Free space or move recordings/data to another drive, then retry. Orders are never blocked.")
