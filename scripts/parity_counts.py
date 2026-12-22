#!/usr/bin/env python3
"""Generate / check the parity counts quoted in PARITY.md, STATUS.md, README.md.

PARITY.md rows are the single source of truth. This script counts them, derives
an evidence tier per row (see PARITY.md "Evidence tiers"), prints the canonical
summary, and with --check fails if the three docs disagree with the rows.

Evidence tiers (derived deterministically from the row's "How / why" text):
  gui-verified  row text carries the explicit marker "seen-on-PC" (Boss clicked
                it on his PC and it was logged in docs/VERIFY_LOG.md)
  browser-test  exercised by a headless-Chrome tests-ui script, not on his PC
  pending-boss  cannot be checked without his PC / account / demo / GPU / keys
  vela          via the external Vela 0.11.4 library, not code in this repo;
                spot-check pending (see the spot-check list in PARITY.md)
  code          code present in this repo (unit-tested where STATUS.md says so),
                not yet seen on his PC
  n/a           partial-impossible / not-possible rows (no presence claim)

Usage: python scripts/parity_counts.py [--check] [--root DIR]
"""
from __future__ import annotations

import argparse
import re
import sys
from collections import Counter, OrderedDict
from pathlib import Path

STATUSES = {"✅": "present", "🟡": "partial", "🔧": "to_build", "❌": "impossible"}
TIERS = ("gui-verified", "browser-test", "pending-boss", "vela", "code", "n/a")
PENDING_MARKERS = (
    "verify-on-pc", "not yet run", "not yet checked", "fake server",
    "blocked in the build sandbox", "blocked here", "his gpu", "on his pc",
    "not run on github", "live feeds", "real demo/trial key",
)
VELA_SECTIONS = ("Technical indicators", "Chart types", "Drawing tools")
OWN_CODE_MARKERS = ("tt.", "defineDrawing", "plugin", "panel", "engine", ".py", ".tsx", "POST ", "GET ")


def evidence_tier(section: str, status: str, how: str) -> str:
    if status in ("impossible", "to_build"):
        return "n/a"
    text = how.lower()
    if "seen-on-pc" in text:
        return "gui-verified"
    if any(m in text for m in PENDING_MARKERS):
        return "pending-boss"
    if "browser test" in text or "ui_" in text:
        return "browser-test"
    if section in VELA_SECTIONS and not any(m in how for m in OWN_CODE_MARKERS):
        return "vela"
    if "vela" in text and not any(m in how for m in OWN_CODE_MARKERS if m != "panel"):
        return "vela"
    return "code"


def parse_parity(text: str) -> "OrderedDict[str, list[dict]]":
    """Return {section: [{item, status, how, tier}, ...]} for item tables."""
    sections: "OrderedDict[str, list[dict]]" = OrderedDict()
    section = None
    for line in text.splitlines():
        if line.startswith("## "):
            section = line[3:].strip()
            if section not in ("Summary", "What is left"):
                sections.setdefault(section, [])
            continue
        if section is None or section in ("Summary", "What is left"):
            continue
        if not line.startswith("|") or "---" in line:
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) < 2 or cells[0] == "Item":
            continue
        status = next((v for k, v in STATUSES.items() if k in cells[1]), None)
        if status is None:
            continue
        how = cells[2] if len(cells) > 2 else ""
        # An explicit 4th Evidence column, if ever added, wins over inference.
        tier = cells[3] if len(cells) > 3 and cells[3] in TIERS else evidence_tier(section, status, how)
        sections[section].append({"item": cells[0], "status": status, "how": how, "tier": tier})
    return {k: v for k, v in sections.items() if v}


def summarise(sections) -> dict:
    per_section = {}
    total = Counter()
    tiers = Counter()
    for name, rows in sections.items():
        counts = Counter(r["status"] for r in rows)
        counts["items"] = len(rows)
        per_section[name] = counts
        total.update(counts)
        tiers.update(r["tier"] for r in rows if r["status"] in ("present", "partial"))
    tv_names = list(sections)[:5]  # first five areas = TradingView parity alone
    tv = Counter()
    for name in tv_names:
        tv.update(per_section[name])
    return {"per_section": per_section, "total": total, "tiers": tiers, "tv": tv}


def canonical_lines(summary: dict) -> list[str]:
    t, tv, tiers = summary["total"], summary["tv"], summary["tiers"]
    lines = [
        f"PARITY total: {t['items']} items, {t['present']} present, {t['partial']} partial, "
        f"{t['to_build']} to build, {t['impossible']} not possible free.",
        f"TradingView parity alone (first five areas): {tv['items']} items, {tv['present']} present, "
        f"{tv['partial']} partial, {tv['impossible']} not possible free.",
        "Evidence tiers (present+partial rows): " + ", ".join(f"{k} {tiers.get(k, 0)}" for k in TIERS if k != "n/a") + ".",
    ]
    return lines


def check_docs(root: Path) -> list[str]:
    """Return mismatch messages; empty means README/STATUS/PARITY agree."""
    parity = (root / "PARITY.md").read_text(encoding="utf-8")
    status = (root / "STATUS.md").read_text(encoding="utf-8")
    readme = (root / "README.md").read_text(encoding="utf-8")
    summary = summarise(parse_parity(parity))
    t = summary["total"]
    problems = []

    m = re.search(r"\|\s*\*\*Total\*\*\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|", parity)
    if not m:
        problems.append("PARITY.md: summary Total row not found")
    elif tuple(map(int, m.groups())) != (t["items"], t["present"], t["partial"], t["to_build"], t["impossible"]):
        problems.append(f"PARITY.md: summary Total {m.groups()} != counted rows "
                        f"({t['items']}, {t['present']}, {t['partial']}, {t['to_build']}, {t['impossible']})")

    header = status.split("\n\n", 2)[1] if status.count("\n\n") >= 2 else status[:2000]
    for needle in (f"{t['present']} of {t['items']} present", f"{t['partial']} partial",
                   f"{t['to_build']} still to build"):
        if needle not in header:
            problems.append(f"STATUS.md header: missing {needle!r} (stale parity count?)")

    ind = summary["per_section"].get("Technical indicators", Counter())
    draw = summary["per_section"].get("Drawing tools", Counter())
    for needle in (f"{ind['present']} of {ind['items']} indicators", f"{draw['present']} drawing tools"):
        if needle not in readme:
            problems.append(f"README.md: missing {needle!r} (stale indicator/drawing count?)")
    return problems


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--check", action="store_true", help="fail if README/STATUS/PARITY disagree with the rows")
    ap.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    args = ap.parse_args(argv)
    parity = (args.root / "PARITY.md").read_text(encoding="utf-8")
    summary = summarise(parse_parity(parity))
    for name, counts in summary["per_section"].items():
        print(f"| {name} | {counts['items']} | {counts['present']} | {counts['partial']} | "
              f"{counts['to_build']} | {counts['impossible']} |")
    for line in canonical_lines(summary):
        print(line)
    if args.check:
        problems = check_docs(args.root)
        for p in problems:
            print(f"MISMATCH: {p}", file=sys.stderr)
        if problems:
            return 1
        print("OK: README.md, STATUS.md and PARITY.md agree with the PARITY rows.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
