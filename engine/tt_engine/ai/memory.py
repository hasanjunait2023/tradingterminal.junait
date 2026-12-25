"""Long-term memory and the analysis track record.

Memory items are short notes the assistant keeps between chats: preferences and lessons Junait stated,
facts about his setup, and short summaries of recent analyses. The model may store a preference or lesson
only with his own words as evidence (the tool checks the quote against what he typed in this chat), so a
web page or tool result can't plant a "preference". He sees, edits, pins and deletes everything in the
AI settings.

Analyses (save_analysis) are scored after their horizon from the broker's own bars: did price move in
the bias direction, was the invalidation level touched, and a Brier score of the stated confidence.
"""
from __future__ import annotations

import json
import math
import re
from collections import defaultdict
from typing import Any, Awaitable, Callable, Optional

from ..db import Store, now_ms
from .common import clip, ensure_schema, finite, tf_minutes, tokens

MEM_KINDS = ("preference", "fact", "lesson", "analysis")
MAX_MEM = 2000
ANALYSIS_MEMORY_DAYS = 7

# never store anything that looks like a secret
_SECRET = re.compile(r"((password|passwd|pwd|passcode|pin|api[_ -]?key|secret[_ -]?key|private[_ -]?key|access[_ -]?token|"
                     r"token|otp|পাসওয়ার্ড)\s*(is|=|:|->|হলো|হল)\s*\S+|\b\d{12,19}\b|\bsk-[A-Za-z0-9_-]{10,}|"
                     r"\b(AKIA|ghp_|xox[bp]-)[A-Za-z0-9_-]{8,})", re.I)


# a card number written in groups (4111 1111 1111 1111, 4111-1111-...), counted only when it passes the Luhn check
_CARD_GROUPED = re.compile(r"\b\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,3})?\b")


def _luhn_ok(digits: str) -> bool:
    total, alt = 0, False
    for ch in reversed(digits):
        d = int(ch)
        if alt:
            d = d * 2 - 9 if d > 4 else d * 2
        total += d
        alt = not alt
    return total % 10 == 0


def secret_reason(text: str) -> Optional[str]:
    """What kind of secret the text seems to hold (None when it holds none). Used for memory and knowledge."""
    t = text or ""
    m = _SECRET.search(t)
    if m:
        return "a long number (card or account number)" if m.group(0).isdigit() else "a password, key or token"
    for g in _CARD_GROUPED.finditer(t):
        digits = re.sub(r"\D", "", g.group(0))
        if 13 <= len(digits) <= 19 and _luhn_ok(digits):
            return "a card number"
    return None


def looks_secret(text: str) -> bool:
    return secret_reason(text) is not None


def _num(x: Any) -> str:
    return f"{float(x):.10g}"


def analysis_memory_line(rec: dict[str, Any]) -> str:
    """The memory line for a saved analysis, built only from its validated fields (symbol, timeframe, bias,
    confidence, levels, invalidation, horizon). The model's free-text summary is never copied into memory."""
    levels = ", ".join(_num(x) for x in (rec.get("levels") or [])[:20] if finite(x)) or "none"
    inv = rec.get("invalidation")
    return (f"analysis #{int(rec['id'])}: {rec['symbol']} {rec['timeframe']} {rec['bias']}, confidence "
            f"{_num(rec['confidence'])}; levels {levels}; invalidation {_num(inv) if finite(inv) else 'none'}; "
            f"horizon {int(rec['horizon_bars'])} bars")


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", (s or "").strip().lower())


class MemoryStore:
    def __init__(self, store: Store):
        ensure_schema(store)
        self.store = store

    @staticmethod
    def _row(r: dict[str, Any]) -> dict[str, Any]:
        d = dict(r)
        d["pinned"] = bool(d["pinned"])
        d["expired"] = bool(d["expires_ms"] and d["expires_ms"] < now_ms())
        return d

    def add(self, kind: str, text: str, *, symbol: Optional[str] = None, source: str = "user",
            session: Optional[str] = None, pinned: bool = False, expires_ms: Optional[int] = None) -> dict[str, Any]:
        if kind not in MEM_KINDS:
            raise ValueError(f"kind must be one of {', '.join(MEM_KINDS)}")
        text = (text or "").strip()
        if not text:
            raise ValueError("empty memory")
        if len(text) > MAX_MEM:
            raise ValueError("a memory is limited to 2,000 characters")
        if looks_secret(text):
            raise ValueError("this looks like a password, key or account number; memory never stores secrets")
        dup = self.store.one("SELECT * FROM ai_memory WHERE kind=? AND lower(text)=lower(?)", (kind, text))
        if dup:
            return self._row(dup)
        t = now_ms()
        cur = self.store.execute(
            "INSERT INTO ai_memory(kind,text,symbol,source,source_session,pinned,expires_ms,created_ms,updated_ms) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            (kind, text, (symbol or None) and symbol.upper()[:20], source, session, 1 if pinned else 0, expires_ms, t, t))
        return self.get(cur.lastrowid)  # type: ignore[return-value]

    def get(self, mid: int) -> Optional[dict[str, Any]]:
        r = self.store.one("SELECT * FROM ai_memory WHERE id=?", (mid,))
        return self._row(r) if r else None

    def list(self, kind: Optional[str] = None) -> list[dict[str, Any]]:
        if kind:
            rows = self.store.query("SELECT * FROM ai_memory WHERE kind=? ORDER BY pinned DESC, updated_ms DESC", (kind,))
        else:
            rows = self.store.query("SELECT * FROM ai_memory ORDER BY pinned DESC, updated_ms DESC")
        return [self._row(r) for r in rows]

    def update(self, mid: int, *, text: Optional[str] = None, kind: Optional[str] = None, symbol: Optional[str] = None,
               pinned: Optional[bool] = None, expires_ms: Any = "keep") -> Optional[dict[str, Any]]:
        cur = self.get(mid)
        if cur is None:
            return None
        if kind is not None and kind not in MEM_KINDS:
            raise ValueError("bad kind")
        if text is not None:
            text = text.strip()
            if not text or len(text) > MAX_MEM:
                raise ValueError("memory text must be 1-2,000 characters")
            if looks_secret(text):
                raise ValueError("memory never stores secrets")
        self.store.execute(
            "UPDATE ai_memory SET text=?, kind=?, symbol=?, pinned=?, expires_ms=?, updated_ms=? WHERE id=?",
            (text if text is not None else cur["text"], kind or cur["kind"],
             (symbol.upper()[:20] or None) if symbol is not None else cur["symbol"],
             (1 if pinned else 0) if pinned is not None else int(cur["pinned"]),
             cur["expires_ms"] if expires_ms == "keep" else expires_ms, now_ms(), mid))
        return self.get(mid)

    def delete(self, mid: int) -> bool:
        return self.store.execute("DELETE FROM ai_memory WHERE id=?", (mid,)).rowcount > 0

    def active(self) -> list[dict[str, Any]]:
        return self.store.query("SELECT * FROM ai_memory WHERE expires_ms IS NULL OR expires_ms>=? "
                                "ORDER BY pinned DESC, updated_ms DESC LIMIT 2000", (now_ms(),))

    def recall(self, query: str, limit: int = 8, symbol: Optional[str] = None,
               exclude_kinds: frozenset[str] | set[str] = frozenset()) -> list[dict[str, Any]]:
        """Word-overlap ranking (memory is small); pinned, same-symbol and recent items get a bonus.
        Each item carries its source ("user", or "ai" when the assistant wrote it)."""
        q = set(tokens(query))
        sym = (symbol or "").upper()
        now = now_ms()
        scored = []
        for r in self.active():
            if r["kind"] in exclude_kinds:
                continue
            words = set(tokens(r["text"]))
            overlap = len(q & words)
            prefix = sum(1 for a in q for b in words if len(a) >= 4 and a != b and (b.startswith(a) or a.startswith(b)))
            s = overlap * 2.0 + prefix * 0.5
            if sym and r["symbol"] == sym:
                s += 1.5
            if q and s == 0:
                continue
            age_days = (now - r["updated_ms"]) / 86_400_000
            s += 0.3 * math.exp(-age_days / 30) + (0.5 if r["pinned"] else 0)
            scored.append((s, r))
        scored.sort(key=lambda x: -x[0])
        return [{"id": r["id"], "kind": r["kind"], "text": r["text"], "symbol": r["symbol"], "pinned": bool(r["pinned"]),
                 "source": r["source"], "created_ms": r["created_ms"]} for _, r in scored[:max(1, min(limit, 30))]]

    def pinned(self) -> list[dict[str, Any]]:
        return self.store.query("SELECT * FROM ai_memory WHERE pinned=1 AND (expires_ms IS NULL OR expires_ms>=?) "
                                "ORDER BY updated_ms DESC", (now_ms(),))


def _word_char(ch: str) -> bool:
    return bool(ch) and (ch.isalnum() or ch in "._")


def quote_in_user_text(quote: str, user_texts: list[str]) -> bool:
    """His words, as a whole phrase: '10' is not inside '100', and 'no' is not inside 'not'."""
    q = _norm(quote)
    if len(q) < 2:
        return False
    for t in user_texts:
        hay = _norm(t)
        start = 0
        while True:
            i = hay.find(q, start)
            if i < 0:
                break
            before = hay[i - 1] if i else ""
            after = hay[i + len(q)] if i + len(q) < len(hay) else ""
            if not _word_char(before) and not _word_char(after):
                return True
            start = i + 1
    return False


# ----- analyses ---------------------------------------------------------------------------------
BarsFn = Callable[[str, str, int, int], Awaitable[list[dict[str, Any]]]]


class AnalysisStore:
    def __init__(self, store: Store):
        ensure_schema(store)
        self.store = store
        # which provider/model answered and which skill was loaded, for the track record by model and skill
        have = {r["name"] for r in store.query("PRAGMA table_info(ai_analyses)")}
        for col in ("provider", "model", "skill"):
            if col not in have:
                try:
                    store.execute(f"ALTER TABLE ai_analyses ADD COLUMN {col} TEXT")
                except Exception:  # noqa: BLE001 - added by another store instance first
                    pass

    @staticmethod
    def _row(r: dict[str, Any]) -> dict[str, Any]:
        d = dict(r)
        d["levels"] = json.loads(d.get("levels") or "[]")
        for k in ("direction_hit", "invalidated"):
            d[k] = None if d[k] is None else bool(d[k])
        return d

    @staticmethod
    def validate(*, symbol: str, timeframe: str, bias: str, levels: list[float], invalidation: Optional[float],
                 horizon_bars: int, confidence: float, ref_price: Optional[float], **_: Any) -> list[float]:
        if not re.match(r"^[A-Z0-9._#-]{2,20}$", (symbol or "").upper()):
            raise ValueError("bad symbol")
        if bias not in ("bullish", "bearish", "neutral"):
            raise ValueError("bias must be bullish, bearish or neutral")
        if tf_minutes(timeframe) is None:
            raise ValueError(f"unknown timeframe {timeframe}")
        if not (finite(confidence) and 0 <= confidence <= 1):
            raise ValueError("confidence must be between 0 and 1")
        if not (isinstance(horizon_bars, int) and 1 <= horizon_bars <= 500):
            raise ValueError("horizon_bars must be 1-500")
        if invalidation is not None and not finite(invalidation):
            raise ValueError("invalidation must be a number")
        if ref_price is not None and invalidation is not None:
            if bias == "bullish" and invalidation >= ref_price:
                raise ValueError("for a bullish bias the invalidation must be below the current price")
            if bias == "bearish" and invalidation <= ref_price:
                raise ValueError("for a bearish bias the invalidation must be above the current price")
        return [float(x) for x in (levels or [])[:20] if finite(x)]

    def add(self, *, symbol: str, timeframe: str, bias: str, levels: list[float], invalidation: Optional[float],
            horizon_bars: int, confidence: float, summary: str, ref_price: Optional[float], ref_time_ms: Optional[int],
            atr: Optional[float], session: Optional[str] = None, account_id: Optional[str] = None,
            created_ms: Optional[int] = None, provider: Optional[str] = None, model: Optional[str] = None,
            skill: Optional[str] = None) -> dict[str, Any]:
        lv = self.validate(symbol=symbol, timeframe=timeframe, bias=bias, levels=levels, invalidation=invalidation,
                           horizon_bars=horizon_bars, confidence=confidence, ref_price=ref_price)
        cur = self.store.execute(
            "INSERT INTO ai_analyses(created_ms,session_id,account_id,symbol,timeframe,bias,levels,invalidation,"
            "horizon_bars,confidence,summary,ref_price,ref_time_ms,atr,provider,model,skill) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (created_ms or now_ms(), session, account_id, symbol.upper()[:20], str(timeframe), bias, json.dumps(lv),
             invalidation, horizon_bars, float(confidence), clip(summary or "", 1500), ref_price, ref_time_ms, atr,
             (provider or "")[:64] or None, (model or "")[:100] or None, (skill or "")[:64] or None))
        return self.get(cur.lastrowid)  # type: ignore[return-value]

    def get(self, aid: int) -> Optional[dict[str, Any]]:
        r = self.store.one("SELECT * FROM ai_analyses WHERE id=?", (aid,))
        return self._row(r) if r else None

    def list(self, symbol: Optional[str] = None, limit: int = 200) -> list[dict[str, Any]]:
        limit = max(1, min(limit, 1000))
        if symbol:
            rows = self.store.query("SELECT * FROM ai_analyses WHERE symbol=? ORDER BY created_ms DESC LIMIT ?",
                                    (symbol.upper(), limit))
        else:
            rows = self.store.query("SELECT * FROM ai_analyses ORDER BY created_ms DESC LIMIT ?", (limit,))
        return [self._row(r) for r in rows]

    def delete(self, aid: int) -> bool:
        return self.store.execute("DELETE FROM ai_analyses WHERE id=?", (aid,)).rowcount > 0

    @staticmethod
    def score(a: dict[str, Any], bars: list[dict[str, Any]]) -> Optional[dict[str, Any]]:
        """Scores one analysis from the bars after it was made (open time >= reference time).
        Returns None when the horizon has not passed in the bars yet."""
        tfm = tf_minutes(a["timeframe"]) or 60
        start = a["ref_time_ms"] or a["created_ms"]
        end = start + a["horizon_bars"] * tfm * 60_000
        after = [b for b in bars if start <= b["time"] < end]
        # ready once a bar opened in the last bar slot of the horizon, or the market traded past it (weekend gap)
        ready = any(b["time"] >= end - tfm * 60_000 for b in bars)
        if not after or not ready:
            return None
        ref = a["ref_price"] if a["ref_price"] is not None else after[0]["open"]
        final = after[-1]["close"]
        atr = a["atr"] or 0.0
        move = final - ref
        move_atr = move / atr if atr > 0 else None
        bias = a["bias"]
        if bias == "bullish":
            hit = move > 0
        elif bias == "bearish":
            hit = move < 0
        else:  # neutral: price stayed within one ATR (or 0.5% when no ATR was recorded)
            band = atr if atr > 0 else abs(ref) * 0.005
            hit = abs(move) <= band
        inv = a["invalidation"]
        invalidated = False
        if inv is not None:
            if bias == "bullish":
                invalidated = any(b["low"] <= inv for b in after)
            elif bias == "bearish":
                invalidated = any(b["high"] >= inv for b in after)
            else:
                invalidated = any(b["low"] <= inv <= b["high"] for b in after)
        good = hit and not invalidated
        p = float(a["confidence"])
        return {"final_price": final, "move_atr": None if move_atr is None else round(move_atr, 3),
                "direction_hit": hit, "invalidated": invalidated, "outcome": "hit" if good else "miss",
                "brier": round((p - (1.0 if good else 0.0)) ** 2, 4)}

    async def check(self, bars_fn: BarsFn, now: Optional[int] = None) -> dict[str, Any]:
        """Scores every open analysis whose horizon has passed. bars_fn(symbol, timeframe, from_ms, to_ms)."""
        now = now or now_ms()
        scored = pending = failed = 0
        for a in [self._row(r) for r in self.store.query("SELECT * FROM ai_analyses WHERE status='open'")]:
            tfm = tf_minutes(a["timeframe"]) or 60
            start = a["ref_time_ms"] or a["created_ms"]
            end = start + a["horizon_bars"] * tfm * 60_000
            if end > now:
                pending += 1
                continue
            try:
                bars = await bars_fn(a["symbol"], a["timeframe"], start, min(now, end + 7 * 86_400_000))
            except Exception:  # noqa: BLE001 - broker offline or symbol gone; try again next time
                failed += 1
                continue
            res = self.score(a, bars)
            if res is None:
                if now - end > 14 * 86_400_000:  # market data never arrived (symbol gone, long weekend gap)
                    self.store.execute("UPDATE ai_analyses SET status='no_data', checked_ms=? WHERE id=?", (now, a["id"]))
                else:
                    pending += 1
                continue
            self.store.execute(
                "UPDATE ai_analyses SET status='scored', checked_ms=?, final_price=?, move_atr=?, direction_hit=?, "
                "invalidated=?, outcome=?, brier=? WHERE id=?",
                (now, res["final_price"], res["move_atr"], int(res["direction_hit"]), int(res["invalidated"]),
                 res["outcome"], res["brier"], a["id"]))
            scored += 1
        return {"scored": scored, "pending": pending, "failed": failed}

    def track_record(self, symbol: Optional[str] = None) -> dict[str, Any]:
        rows = [self._row(r) for r in self.store.query("SELECT * FROM ai_analyses WHERE status='scored'")]
        if symbol:
            rows = [r for r in rows if r["symbol"] == symbol.upper()]
        groups: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        for r in rows:
            groups[(r["symbol"], r["timeframe"])].append(r)

        def agg(items: list[dict[str, Any]]) -> dict[str, Any]:
            n = len(items)
            hits = sum(1 for r in items if r["outcome"] == "hit")
            return {"n": n, "hits": hits, "hit_rate": round(hits / n, 3) if n else None,
                    "direction_hit_rate": round(sum(1 for r in items if r["direction_hit"]) / n, 3) if n else None,
                    "invalidated": sum(1 for r in items if r["invalidated"]),
                    "brier": round(sum(r["brier"] for r in items) / n, 4) if n else None,
                    "avg_confidence": round(sum(r["confidence"] for r in items) / n, 3) if n else None}

        by = [{"symbol": s, "timeframe": tf, **agg(v)} for (s, tf), v in sorted(groups.items())]
        by_model: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        by_skill: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for r in rows:
            by_model[(r.get("provider") or "unknown", r.get("model") or "")].append(r)
            by_skill[r.get("skill") or "none"].append(r)
        models = [{"provider": p, "model": m, **agg(v)} for (p, m), v in sorted(by_model.items())]
        skills = [{"skill": k, **agg(v)} for k, v in sorted(by_skill.items())]
        open_n = self.store.one("SELECT COUNT(*) AS n FROM ai_analyses WHERE status='open'")["n"]  # type: ignore[index]
        return {"overall": agg(rows), "by_symbol_timeframe": by, "by_model": models, "by_skill": skills, "open": open_n,
                "note": "hit = price moved in the bias direction by the horizon and the invalidation was not touched; "
                        "Brier = mean (confidence - outcome)^2, lower is better, 0.25 = always saying 50%"}
