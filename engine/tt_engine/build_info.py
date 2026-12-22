"""Which code is this? Build stamp + stale-build detection (audit F5/A-5).

The installed app bundles the engine and stamps it at build time
(`desktop/scripts/bundle-engine.mjs` writes `build-info.json` next to the
`tt_engine` package). This module reads that stamp so `/health`, doctor and
the status bar can show the exact commit that is running — the old portable
exe silently ran whatever the repo venv happened to contain.

Staleness is only claimed when the repo HEAD is actually known:
- `TT_REPO_DIR` pointing at a checkout -> HEAD + ancestry (older/newer/diverged)
- `TT_REPO_HEAD` set by a launcher/script -> plain equality
- running from a dev checkout (no stamp, `.git` above) -> this checkout's HEAD
Otherwise `stale` is None (unknown), never guessed. Nothing here raises:
a broken stamp must not stop the engine from starting.
"""
from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path
from typing import Mapping

_SHORT = 12


def _git(repo: Path, *args: str) -> str | None:
    try:
        r = subprocess.run(["git", "-C", str(repo), *args], capture_output=True,
                           text=True, timeout=3)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout.strip() if r.returncode == 0 else None


def _read_stamp(engine_dir: Path, env: Mapping[str, str]) -> dict | None:
    candidates = []
    if env.get("TT_BUILD_INFO_FILE"):
        candidates.append(Path(env["TT_BUILD_INFO_FILE"]))
    # bundled layout: resources/engine/build-info.json; resources/build-info.json beside it
    candidates += [engine_dir / "build-info.json", engine_dir.parent / "build-info.json"]
    for path in candidates:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(data, dict) and data.get("commit"):
            return data
    return None


_cache: tuple[float, dict] | None = None


def public_build_info(engine_dir: Path | None = None,
                      env: Mapping[str, str] | None = None) -> dict:
    """JSON-safe build identity for /health, doctor and the UI. Never raises.
    The default (running-engine) call is cached for 60 s so /health polls do
    not spawn git; explicit arguments (tests, doctor) always recompute."""
    global _cache
    if engine_dir is None and env is None and _cache and time.monotonic() - _cache[0] < 60:
        return dict(_cache[1])
    result = _public_build_info(engine_dir, env)
    if engine_dir is None and env is None:
        _cache = (time.monotonic(), dict(result))
    return result


def _public_build_info(engine_dir: Path | None = None,
                       env: Mapping[str, str] | None = None) -> dict:
    env = os.environ if env is None else env
    engine_dir = Path(engine_dir) if engine_dir is not None else Path(__file__).resolve().parent.parent
    info: dict = {"version": None, "commit": None, "commit_short": None, "branch": None,
                  "dirty": None, "built_at": None, "source": "unknown",
                  "repo_head": None, "repo_head_short": None, "stale": None, "relation": None}
    try:
        stamp = _read_stamp(engine_dir, env)
        if stamp:
            info.update(version=stamp.get("version"), commit=stamp.get("commit"),
                        branch=stamp.get("branch"), dirty=stamp.get("dirty"),
                        built_at=stamp.get("built_at"), source="build-info.json")
        else:
            # dev checkout: engine/ sits in the repo root, so HEAD is what is running
            repo = engine_dir.parent
            if (repo / ".git").exists():
                head = _git(repo, "rev-parse", "HEAD")
                if head:
                    dirty = _git(repo, "status", "--porcelain", "--untracked-files=no")
                    info.update(commit=head, branch=_git(repo, "symbolic-ref", "--quiet", "--short", "HEAD"),
                                dirty=bool(dirty), source="dev-checkout",
                                repo_head=head, stale=False, relation="same")
        if info["commit"]:
            info["commit_short"] = str(info["commit"])[:_SHORT]

        # Is this build the repo HEAD, when the repo is known?
        repo_dir = env.get("TT_REPO_DIR")
        if repo_dir and Path(repo_dir).is_dir():
            head = _git(Path(repo_dir), "rev-parse", "HEAD")
            if head:
                info["repo_head"] = head
                if info["commit"] == head:
                    info["stale"], info["relation"] = False, "same"
                elif info["commit"] and _git(Path(repo_dir), "cat-file", "-e",
                                              f"{info['commit']}^{{commit}}") is None:
                    info["stale"], info["relation"] = True, "different"  # commit not in this repo
                elif info["commit"]:
                    older = _git(Path(repo_dir), "merge-base", "--is-ancestor",
                                 str(info["commit"]), head) is not None
                    newer = _git(Path(repo_dir), "merge-base", "--is-ancestor",
                                 head, str(info["commit"])) is not None
                    info["stale"] = True
                    info["relation"] = "older" if older else "newer" if newer else "diverged"
        elif env.get("TT_REPO_HEAD"):
            info["repo_head"] = env["TT_REPO_HEAD"].strip() or None
            if info["repo_head"] and info["commit"]:
                info["stale"] = info["commit"] != info["repo_head"]
                info["relation"] = "same" if not info["stale"] else "different"
        if info["repo_head"]:
            info["repo_head_short"] = str(info["repo_head"])[:_SHORT]
    except Exception:  # noqa: BLE001 - identity reporting must never break startup
        pass
    return info
