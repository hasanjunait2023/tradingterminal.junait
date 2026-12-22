"""UX-06/A-12: PARITY rows are the source of truth; docs must agree with them."""
import importlib.util
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("parity_counts", ROOT / "scripts" / "parity_counts.py")
pc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pc)

FIXTURE = """# Parity
## Summary
| Area | Items | ✅ | 🟡 | 🔧 | ❌ |
| --- | --- | --- | --- | --- | --- |
| **Total** | 99 | 99 | 0 | 0 | 0 |
## Technical indicators
| Item | Status | How / why |
| --- | --- | --- |
| RSI | ✅ present | relative-strength-index |
| My Ind | ✅ present | tt.my-ind |
| Seen | ✅ present | panel; seen-on-PC 2026-12-22 |
| Half | 🟡 partial | fake server only; VERIFY-ON-PC |
| Nope | ❌ not possible free | paid data |
## What is left
- ✅ not a row
"""


def test_parse_and_tiers():
    sections = pc.parse_parity(FIXTURE)
    rows = sections["Technical indicators"]
    assert [r["tier"] for r in rows] == ["vela", "code", "gui-verified", "pending-boss", "n/a"]
    summary = pc.summarise(sections)
    assert summary["total"]["items"] == 5
    assert summary["total"]["present"] == 3


def test_real_docs_agree():
    assert pc.check_docs(ROOT) == []


def test_real_parity_totals_match_summary_row():
    summary = pc.summarise(pc.parse_parity((ROOT / "PARITY.md").read_text(encoding="utf-8")))
    t = summary["total"]
    assert t["items"] == t["present"] + t["partial"] + t["to_build"] + t["impossible"]
    # No row may claim gui-verified without the explicit seen-on-PC marker.
    sections = pc.parse_parity((ROOT / "PARITY.md").read_text(encoding="utf-8"))
    marked = sum("seen-on-PC" in r["how"] for rows in sections.values() for r in rows)
    assert summary["tiers"].get("gui-verified", 0) == marked
