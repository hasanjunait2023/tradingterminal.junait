#!/usr/bin/env python3
"""Fail if tracked paths collide on a case-insensitive filesystem (Windows/macOS).

Two collision classes, both of which broke the Windows build on 2026-12-22
(NewsLockRules.tsx/newsLockRules.ts, then AIProviders.tsx/aiProviders.ts):

1. Full-path collision: two tracked paths that differ only by letter case
   (git checkout on Windows would overwrite one with the other).
2. Module-stem collision: two files in the same directory whose names differ
   only by case once the extension is stripped, where both extensions are
   module extensions (.ts/.tsx/.js/.jsx/.mjs/.cjs/.py). Extensionless imports
   (``./aiProviders``) resolve ambiguously on Windows even though the files
   themselves coexist. Non-module pairs such as Journal.tsx + journal.css or
   update.ps1 + update.sh are fine and are not flagged.

Usage: python scripts/check_case_collisions.py [repo-root]
Exit 0 = clean, 1 = collisions found (listed on stdout), 2 = could not list files.
Stdlib only; uses `git ls-files` so untracked local files never fail the gate.
"""
from __future__ import annotations

import subprocess
import sys
from collections import defaultdict
from pathlib import Path

MODULE_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"}


def find_collisions(paths: list[str]) -> list[list[str]]:
    """Return groups of paths that collide case-insensitively (see module docstring)."""
    collisions: list[list[str]] = []

    by_full_path: dict[str, list[str]] = defaultdict(list)
    for p in paths:
        by_full_path[p.lower()].append(p)
    for group in by_full_path.values():
        if len(set(group)) > 1:
            collisions.append(sorted(set(group)))

    by_module_stem: dict[tuple[str, str], list[str]] = defaultdict(list)
    for p in paths:
        directory, _, name = p.rpartition("/")
        stem, dot, ext = name.rpartition(".")
        if not dot or not stem or f".{ext.lower()}" not in MODULE_EXTS:
            continue
        by_module_stem[(directory.lower(), stem.lower())].append(p)
    for group in by_module_stem.values():
        unique = sorted(set(group))
        # A group already reported as a full-path collision is not reported twice.
        if len(unique) > 1 and unique not in collisions:
            collisions.append(unique)

    return sorted(collisions)


def tracked_paths(root: Path) -> list[str]:
    out = subprocess.run(
        ["git", "-C", str(root), "ls-files"],
        capture_output=True, text=True, check=True,
    )
    return [line.strip() for line in out.stdout.splitlines() if line.strip()]


def main(argv: list[str]) -> int:
    root = Path(argv[1]) if len(argv) > 1 else Path(__file__).resolve().parent.parent
    try:
        paths = tracked_paths(root)
    except (OSError, subprocess.CalledProcessError) as exc:
        print(f"case-collision check: could not list tracked files under {root}: {exc}")
        return 2
    collisions = find_collisions(paths)
    if not collisions:
        print(f"case-collision check: OK ({len(paths)} tracked files, no collisions)")
        return 0
    print("case-collision check: FAILED - these paths collide on Windows/macOS:")
    for group in collisions:
        print("  " + "  vs  ".join(group))
    print("Rename one file in each group so the names differ by more than letter case.")
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
