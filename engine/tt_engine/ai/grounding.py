"""Numeric grounding check: every number the model states must come from somewhere real.

After the model's final answer the agent extracts each stated number (prices, percents, R multiples, pips,
lot sizes, statistics) and looks for it in this chat's tool results and tool arguments, the injected
knowledge/memory text of the system prompt, and Junait's own messages. A number matches when it equals a
source number at the precision the answer shows it (2,650.2 matches 2650.204 and 2650.20; 2650 matches
2650.37 but 2650.4 does not match 2650), a percent may come from a fraction (55% from 0.55), and pips may
come from a price distance. Numbers that are not claims are skipped: dates, clock times, UTC offsets,
list numbers, timeframes (H4, M15, 15m), symbol names (US30), indicator periods (EMA 200, RSI(14)),
durations (30 minutes), code blocks and small bare counts (3 levels).

The same implementation is used by the agent (one automatic revise round, then warning marks in the UI)
and by the eval grader, so what the evals measure is what the chat enforces.
"""
from __future__ import annotations

import bisect
import json
import math
import re
from dataclasses import dataclass, field
from typing import Any, Iterable, Optional

BN_DIGITS = str.maketrans("০১২৩৪৫৬৭৮৯", "0123456789")

_MONTHS = (r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|"
           r"oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|জানুয়ারি|ফেব্রুয়ারি|মার্চ|এপ্রিল|মে|জুন|জুলাই|আগস্ট|সেপ্টেম্বর|"
           r"অক্টোবর|নভেম্বর|ডিসেম্বর)")
_SKIP_PATTERNS = [
    re.compile(r"```.*?(?:```|\Z)", re.S),                                   # code blocks (Pine source, JSON)
    re.compile(r"`[^`\n]*`"),                                                # inline code
    re.compile(r"https?://\S+"),                                             # links
    re.compile(r"\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?"),  # ISO dates and times
    re.compile(r"\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b"),                      # 21/12/2026, 21.12.26
    re.compile(rf"\b\d{{1,2}}(?:st|nd|rd|th)?\s+{_MONTHS}\b(?:,?\s+\d{{4}})?", re.I),  # 21 Dec 2026
    re.compile(rf"\b{_MONTHS}\.?\s+\d{{1,2}}(?:st|nd|rd|th)?\b(?:,?\s+\d{{4}})?", re.I),  # Dec 21, 2026
    re.compile(r"\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?m\.?)?", re.I),     # 14:30, 2:30 pm
    re.compile(r"\b\d{1,2}\s*[ap]\.?m\b\.?", re.I),                          # 8 am
    re.compile(r"\b(?:UTC|GMT)\s*[+\-−]\s*\d{1,2}(?::\d{2})?", re.I),        # UTC+6
    re.compile(r"\b(?:19|20)\d{2}\s*(?:সাল\w*|year)", re.I),                 # 2026 সালে
    re.compile(r"(?m)^\s*(?:[-*•]\s*)?\d{1,2}[.)](?=\s)"),                   # list markers 1. 2)
]
_CAND = re.compile(r"(?<![\w.,])([-+−]?)([$€£]?)(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)")
_INDICATOR_BEFORE = re.compile(
    r"(?:ema|sma|wma|hma|rma|vwma|rsi|atr|macd|adx|cci|bb|ma|stoch(?:astic)?|period|length|len|lookback|"
    r"supertrend|donchian|roc|willr|mfi|ichimoku)\s*[(\[]?\s*(?:\d+\s*[/,]\s*)*$", re.I)
_APPROX_BEFORE = re.compile(r"(?:~|≈|about|around|approx\.?|approximately|roughly|near|প্রায়|আনুমানিক|কাছাকাছি)\s*[$€£]?\s*$", re.I)
_DURATION_AFTER = re.compile(
    r"\s*(?:minutes?|mins?\b|hours?|hrs?\b|days?|weeks?|months?|years?|seconds?|secs?\b|bars?|candles?|sessions?|trades?\s+ago|"
    r"মিনিট|ঘণ্টা|ঘন্টা|দিন|সপ্তাহ|মাস|বছর|সেকেন্ড|ক্যান্ডেল|বার\b|টা\s+ক্যান্ডেল)", re.I)
_PIPS_AFTER = re.compile(r"\s*(?:pips?\b|পিপস?|points?\b|পয়েন্ট)", re.I)


@dataclass(frozen=True)
class Claim:
    raw: str          # as written, e.g. "2,650.20", "55%", "2.5R", "1.2k", "35 pips"
    value: float      # absolute value in the unit below (k already applied)
    decimals: int     # digits after the point as written
    unit: str         # "", "%", "R", "pips", "x"
    approx: bool = False
    scale: float = 1.0  # 1000 for "1.2k"


@dataclass
class GroundingResult:
    checked: int
    unverified: list[str] = field(default_factory=list)
    marks: list[dict[str, Any]] = field(default_factory=list)  # per-figure source marks: raw, value, source label

    @property
    def ok(self) -> bool:
        return not self.unverified

    def to_event(self) -> dict[str, Any]:
        return {"type": "grounding", "ok": self.ok, "checked": self.checked, "unverified": self.unverified,
                "marks": self.marks[:60]}


def _strip(text: str) -> str:
    t = (text or "").translate(BN_DIGITS)
    for rx in _SKIP_PATTERNS:
        t = rx.sub(lambda m: " " * len(m.group(0)), t)  # keep positions, so look-behind context stays local
    return t


def extract_claims(text: str) -> list[Claim]:
    """Numbers stated as facts in an answer (see the module docstring for what is skipped)."""
    t = _strip(text)
    out: list[Claim] = []
    for m in _CAND.finditer(t):
        sign, cur, num = m.group(1), m.group(2), m.group(3)
        end = m.end()
        nxt = t[end:end + 12]
        before = t[max(0, m.start() - 24):m.start()]
        unit, scale = "", 1.0
        # a letter (or digit/underscore) glued to the number: a unit we know, or a label we skip (15m, 4H, 200EMA, 1st)
        glued = re.match(r"[A-Za-z_\u0980-\u09FF]+", nxt)
        if glued:
            word = glued.group(0)
            if word in ("R", "r") and not nxt[1:2] == ":":
                unit = "R"
            elif word in ("k", "K"):
                scale = 1000.0
            elif word in ("x", "X"):
                unit = "x"
            elif word.lower() in ("pip", "pips") or word.startswith("পিপ"):
                unit = "pips"
            else:
                continue
        elif nxt.startswith("%"):
            unit = "%"
        elif re.match(r"\s+%", nxt):
            unit = "%"
        elif _PIPS_AFTER.match(nxt):
            unit = "pips"
        elif re.match(r"[ \t]+R(?![:\w])", nxt):
            unit = "R"
        if not unit and _DURATION_AFTER.match(nxt):
            continue
        if "." not in num and len(num) <= 3 and _INDICATOR_BEFORE.search(before):
            continue  # EMA 200, RSI(14): a period, not a value (a value like "ATR 18.41" is still checked)
        # "1:2.5" risk:reward: the leading "1" is a ratio base, not a claim
        if t[end:end + 1] == ":" and num == "1":
            continue
        decimals = len(num.split(".")[1]) if "." in num else 0
        try:
            v = float(num.replace(",", "")) * scale
        except ValueError:
            continue
        if not math.isfinite(v):
            continue
        if decimals == 0 and not unit and scale == 1.0 and not cur and abs(v) <= 12:
            continue  # list numbers, step counts, "3 levels", "2 tries"
        raw = (sign if sign in ("-", "−") else "") + cur + num + ({"%": "%", "R": "R", "x": "x"}.get(unit, ""))
        if scale != 1.0:
            raw += "k"
        if unit == "pips":
            raw += " pips"
        out.append(Claim(raw=raw, value=abs(v), decimals=decimals, unit=unit, approx=bool(_APPROX_BEFORE.search(before)),
                         scale=scale))
    return out


_ANY_NUM = re.compile(r"[-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?")
_GROUPED = re.compile(r"\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b")


def numbers_in_text(text: str) -> list[float]:
    s = (text or "").translate(BN_DIGITS)
    s = _GROUPED.sub(lambda m: m.group(0).replace(",", ""), s)  # 2,650.20 -> 2650.20, but [1,2] stays two numbers
    vals = []
    for m in _ANY_NUM.finditer(s):
        try:
            x = abs(float(m.group(0)))
        except ValueError:
            continue
        if math.isfinite(x):
            vals.append(x)
    return vals


def numbers_in(obj: Any, out: list[float] | None = None, depth: int = 0) -> list[float]:
    """Every number inside a tool result or argument (walks dicts and lists; reads numbers inside strings)."""
    out = [] if out is None else out
    if depth > 12:
        return out
    if isinstance(obj, bool) or obj is None:
        return out
    if isinstance(obj, (int, float)):
        if math.isfinite(obj):
            out.append(abs(float(obj)))
    elif isinstance(obj, str):
        out.extend(numbers_in_text(obj))
    elif isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(k, str) and any(ch.isdigit() for ch in k):
                out.extend(numbers_in_text(k))
            numbers_in(v, out, depth + 1)
    elif isinstance(obj, (list, tuple)):
        for v in obj:
            numbers_in(v, out, depth + 1)
    else:
        out.extend(numbers_in_text(str(obj)))
    return out


class Sources:
    """Sorted pool of source numbers for fast tolerance lookups. Each value may carry a label (which tool result,
    his message, his knowledge) so an answer's numbers can show where they came from; the first label wins, so
    objects added first (tool results) are preferred over text."""

    def __init__(self, values: Iterable[float] = (), label: Any = None):
        self._v: list[float] = []
        self._lab: dict[float, Any] = {}
        self.add(values, label)

    def add(self, values: Iterable[float], label: Any = None) -> None:
        vals = [round(x, 10) for x in values]
        if label is not None:
            for v in vals:
                self._lab.setdefault(v, label)
        self._v = sorted(set(self._v) | set(vals))

    def __len__(self) -> int:
        return len(self._v)

    def near(self, target: float, tol: float) -> bool:
        return self.find(target, tol) is not None

    def find(self, target: float, tol: float) -> Optional[float]:
        """The source value closest to target within tol (None when there is none)."""
        lo = bisect.bisect_left(self._v, target - tol)
        hi = bisect.bisect_right(self._v, target + tol)
        if lo >= hi:
            return None
        return min(self._v[lo:hi], key=lambda v: abs(v - target))

    def label_of(self, value: Optional[float]) -> Any:
        return None if value is None else self._lab.get(value)


def build_sources(texts: Iterable[str] = (), objects: Iterable[Any] = ()) -> Sources:
    vals: list[float] = []
    for t in texts:
        vals.extend(numbers_in_text(t))
    for o in objects:
        numbers_in(o, vals)
    return Sources(vals)


def build_labeled_sources(texts: Iterable[tuple[str, Any]] = (), objects: Iterable[tuple[Any, Any]] = ()) -> Sources:
    """Like build_sources, with a label per text or object. Objects (tool results) are added first."""
    src = Sources()
    for o, label in objects:
        src.add(numbers_in(o), label)
    for t, label in texts:
        src.add(numbers_in_text(t), label)
    return src


def claim_match(c: Claim, src: Sources) -> Optional[float]:
    """The source value that grounds a claim, or None."""
    tol = 0.5 * 10 ** -c.decimals * c.scale + 1e-9 * max(1.0, c.value)
    if c.approx:
        tol = max(tol, 0.003 * c.value)
    targets = [c.value]
    if c.unit == "%":
        targets.append(c.value / 100.0)        # 55% from 0.55
        tol_frac = tol / 100.0
    if c.unit == "pips":
        targets += [c.value / 10.0, c.value / 100.0, c.value / 10_000.0]  # gold 0.1, JPY 0.01, FX 0.0001 per pip
    for i, t in enumerate(targets):
        tt = tol
        if c.unit == "%" and i == 1:
            tt = tol_frac
        elif c.unit == "pips" and i > 0:
            tt = tol * t / c.value if c.value else tol
        hit = src.find(t, tt)
        if hit is not None:
            return hit
    return None


def claim_grounded(c: Claim, src: Sources) -> bool:
    return claim_match(c, src) is not None


def check(text: str, sources: Sources) -> GroundingResult:
    claims = extract_claims(text)
    bad: list[str] = []
    marks: list[dict[str, Any]] = []
    seen: set[str] = set()
    for c in claims:
        hit = claim_match(c, sources)
        if hit is None:
            if c.raw not in bad:
                bad.append(c.raw)
            continue
        label = sources.label_of(hit)
        if label is not None and c.raw not in seen:
            seen.add(c.raw)
            marks.append({"raw": c.raw, "value": hit, "source": label})
    return GroundingResult(checked=len(claims), unverified=bad, marks=marks)


def revise_message(unverified: list[str]) -> str:
    shown = ", ".join(unverified[:20])
    return ("[Automatic number check by the terminal, not a message from Junait] These numbers in your answer were not "
            f"found in any tool result, his knowledge base or memory, or his own messages: {shown}. "
            "Fetch each one with a tool, or remove it, or write that you don't have it. Do not guess. "
            "Then write your full corrected answer again (same language and format).")


# Grounding may trust tool results, his own messages and his own knowledge/memory, never the assistant's own
# earlier writing. Items marked source "ai" (memory it remembered, notes it saved) are dropped wherever they appear
# in a tool result, and for the tools whose arguments are its own writing only the listed keys are kept:
# (argument keys, result keys). save_analysis keeps its stated confidence and horizon (its own opinion, which it may
# repeat) and the price and ATR the tool read from the broker, never the levels, invalidation or summary it wrote.
UNTRUSTED_SOURCES = frozenset({"ai"})
SELF_WRITTEN_TOOLS: dict[str, tuple[frozenset[str], frozenset[str]]] = {
    "save_analysis": (frozenset({"confidence", "horizon_bars"}), frozenset({"ref_price", "atr", "scored_after_bars"})),
    "save_note": (frozenset(), frozenset()),
    "remember": (frozenset(), frozenset()),
}


def trusted(obj: Any, depth: int = 0) -> Any:
    """A copy of a tool result without the items the assistant wrote itself (dicts with source "ai")."""
    if depth > 12:
        return None
    if isinstance(obj, dict):
        if obj.get("source") in UNTRUSTED_SOURCES:
            return None
        return {k: trusted(v, depth + 1) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [trusted(v, depth + 1) for v in obj]
    return obj


def call_objects(calls: list[dict[str, Any]]) -> list[Any]:
    """Tool results and arguments of a ToolBox call list, as grounding source objects (see trusted())."""
    out: list[Any] = []
    for c in calls:
        args, result = c.get("args"), c.get("result")
        keep = SELF_WRITTEN_TOOLS.get(str(c.get("name") or ""))
        if keep is not None:
            out.append({k: v for k, v in (args or {}).items() if k in keep[0]} if isinstance(args, dict) else None)
            out.append({k: v for k, v in (result or {}).items() if k in keep[1]} if isinstance(result, dict) else None)
            continue
        out.append(trusted(result))
        out.append(trusted(args))
    return out


def labeled_call_objects(calls: list[dict[str, Any]]) -> list[tuple[Any, Any]]:
    """call_objects() with a label per object: which tool call (and its audit row, when the agent logged it)."""
    out: list[tuple[Any, Any]] = []
    for i, c in enumerate(calls):
        label = {"kind": "tool", "name": str(c.get("name") or ""), "call": i}
        if c.get("audit_id") is not None:
            label["audit_id"] = c["audit_id"]
        for o in call_objects([c]):
            out.append((o, label))
    return out


def dumps(obj: Any) -> str:
    return json.dumps(obj, default=str, ensure_ascii=False)
