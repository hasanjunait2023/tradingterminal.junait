"""Exit efficiency per trade and the weekly auto review.

Exit efficiency: how much of the best open profit (MFE) the exit kept, how much was left on the
table, and how much of the planned stop distance the trade sat through (MAE against the initial
risk). The weekly review is plain arithmetic over the week's journal (no AI), stored per ISO week
in the user's time zone, so it reads the same every time and the AI can quote it.
"""
from __future__ import annotations

import json
from datetime import date, datetime, timedelta, timezone
from typing import Any, Optional

from . import journal, missed, tilt
from .db import Store, now_ms

SCHEMA = """
CREATE TABLE IF NOT EXISTS weekly_reviews (
    account_id TEXT NOT NULL,
    week TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    final INTEGER NOT NULL DEFAULT 0,
    body TEXT NOT NULL,
    PRIMARY KEY (account_id, week)
);
"""
VERSION = 1
AUTO_WEEKS = 12


def ensure(store: Store) -> None:
    if SCHEMA not in getattr(store, "_scripts", []):
        store.executescript(SCHEMA)


# ----- exit efficiency ------------------------------------------------------------------------
def exit_efficiency(t: dict[str, Any]) -> dict[str, Optional[float]]:
    """captured: gross P/L as a share of MFE (1 = sold the top, below 0 = a winner turned loser);
    left: MFE money not kept; mae_of_risk: MAE as a share of the initial risk (1 = sat through the
    whole stop distance). None where the inputs are missing."""
    mfe, mae = t.get("mfe"), t.get("mae")
    gross = t.get("gross") if t.get("gross") is not None else t.get("net")
    risk = t.get("initial_risk")
    captured = left = mae_r = None
    if mfe is not None and gross is not None and mfe > 0:
        captured = round(max(-5.0, min(1.0, gross / mfe)), 3)
        left = round(max(0.0, mfe - gross), 2)
    if mae is not None and risk:
        mae_r = round(mae / risk, 3)
    return {"captured": captured, "left": left, "mae_of_risk": mae_r}


# ----- ISO weeks in the user's time zone --------------------------------------------------------
def week_key(ms: int, tz_min: int) -> str:
    local = datetime.fromtimestamp(ms / 1000, tz=timezone.utc) + timedelta(minutes=tz_min)
    y, w, _ = local.date().isocalendar()
    return f"{y}-W{w:02d}"


def week_bounds(key: str, tz_min: int) -> tuple[int, int]:
    """[start, end) in UTC ms of the ISO week ``YYYY-Www`` in the user's time zone."""
    try:
        y, w = key.split("-W")
        monday = date.fromisocalendar(int(y), int(w), 1)
    except (ValueError, AttributeError) as e:
        raise ValueError("week must look like 2026-W51") from e
    start = datetime(monday.year, monday.month, monday.day, tzinfo=timezone.utc) - timedelta(minutes=tz_min)
    s = int(start.timestamp() * 1000)
    return s, s + 7 * 86_400_000


def _list(v: Any) -> list[Any]:
    return tilt._list(v)


# ----- the review -------------------------------------------------------------------------------
def build(store: Store, account_id: str, week: str, tz_min: int = 0, now: Optional[int] = None) -> dict[str, Any]:
    now = now or now_ms()
    s, e = week_bounds(week, tz_min)
    closed = journal.closed_between(store, account_id, s, e - 1)
    full = {(r["account_id"], r["position_id"]): r for r in store.query(
        "SELECT t.*, j.plan_followed, j.mistakes, j.emotion, j.setup, j.strategy, j.checklist FROM trades t LEFT JOIN "
        "journal_entries j ON j.account_id=t.account_id AND j.position_id=t.position_id WHERE t.account_id=? AND "
        "t.open_ms BETWEEN ? AND ?", (account_id, s - 21 * 86_400_000, e))}
    st = journal.stats(closed)
    by_setup = journal.breakdown(closed, tz_min).get("setup", []) if closed else []
    ranked = sorted((r for r in by_setup if r.get("trades")), key=lambda r: r.get("net", 0))
    best = ranked[-1] if ranked and ranked[-1].get("net", 0) > 0 else None
    worst = ranked[0] if ranked and ranked[0].get("net", 0) < 0 else None

    # mistakes: how often and what they cost
    mist: dict[str, dict[str, Any]] = {}
    for t in closed:
        for m in _list(t.get("mistakes")):
            x = mist.setdefault(str(m), {"tag": str(m), "count": 0, "net": 0.0})
            x["count"] += 1
            x["net"] = round(x["net"] + (t["net"] or 0), 2)
    mistakes = sorted(mist.values(), key=lambda x: (-x["count"], x["net"]))

    # rule adherence: the plan flag and the playbook checklist
    books = {b.get("name"): b for b in (store.kv_get("journal.playbooks", []) or []) if isinstance(b, dict)}
    marked = [t for t in closed if t.get("plan_followed") in (0, 1)]
    followed = [t for t in marked if t["plan_followed"] == 1]
    broke = [t for t in marked if t["plan_followed"] == 0]
    fracs = []
    for t in closed:
        b = books.get(t.get("strategy"))
        if b and b.get("rules"):
            met = [i for i in _list(t.get("checklist")) if isinstance(i, int) and 0 <= i < len(b["rules"])]
            fracs.append(len(set(met)) / len(b["rules"]))
    adherence = {
        "marked": len(marked), "followed": len(followed), "broke": len(broke),
        "rate": round(len(followed) / len(marked), 3) if marked else None,
        "net_followed": round(sum(t["net"] or 0 for t in followed), 2),
        "net_broke": round(sum(t["net"] or 0 for t in broke), 2),
        "checklist_avg": round(sum(fracs) / len(fracs), 3) if fracs else None,
        "checklist_trades": len(fracs),
    }

    # exits
    effs = [exit_efficiency(t) for t in closed]
    caps = [x["captured"] for x in effs if x["captured"] is not None]
    lefts = [x["left"] for x in effs if x["left"] is not None]
    maes = [x["mae_of_risk"] for x in effs if x["mae_of_risk"] is not None]
    exits = {"avg_captured": round(sum(caps) / len(caps), 3) if caps else None,
             "left_on_table": round(sum(lefts), 2) if lefts else 0.0,
             "avg_mae_of_risk": round(sum(maes) / len(maes), 3) if maes else None, "trades": len(caps)}

    # tilt by day (Mon..Sun, up to now for the running week)
    blocked: dict[int, int] = {}
    for r in store.query("SELECT time_ms FROM risk_events WHERE account_id=? AND action='blocked' AND time_ms BETWEEN ? AND ?",
                         (account_id, s, e)):
        k = tilt.day_bounds(r["time_ms"], tz_min)[0]
        blocked[k] = blocked.get(k, 0) + 1
    rows = list(full.values())
    end = min(e - 1, now)
    days_in = max(1, min(7, (end - s) // 86_400_000 + 1))
    trend = tilt.history(rows, end, int(days_in), tz_min, blocked)
    peak = max(trend, key=lambda d: d["score"]) if trend else None

    # days
    days: dict[str, dict[str, Any]] = {}
    for t in closed:
        d = (datetime.fromtimestamp(t["close_ms"] / 1000, tz=timezone.utc) + timedelta(minutes=tz_min)).strftime("%Y-%m-%d")
        x = days.setdefault(d, {"date": d, "net": 0.0, "trades": 0})
        x["net"] = round(x["net"] + (t["net"] or 0), 2)
        x["trades"] += 1

    miss = missed.summary(missed.list_missed(store, account_id, s, e - 1))

    body = {
        "version": VERSION, "account_id": account_id, "week": week, "from_ms": s, "to_ms": e,
        "final": now >= e, "stats": st,
        "best_setup": best, "worst_setup": worst, "setups": by_setup,
        "mistakes": mistakes, "adherence": adherence, "exits": exits,
        "tilt": {"days": trend, "peak": peak, "avg": round(sum(d["score"] for d in trend) / len(trend), 1) if trend else 0},
        "days": sorted(days.values(), key=lambda x: x["date"]), "missed": miss,
    }
    body["notes"] = observations(body)
    return body


def _money(v: Optional[float]) -> str:
    return "—" if v is None else f"{v:+.2f}"


def observations(b: dict[str, Any]) -> list[str]:
    """Short plain sentences from the numbers above (deterministic, nothing invented)."""
    out: list[str] = []
    st = b["stats"]
    if not st.get("trades"):
        out.append("No closed trades this week.")
    else:
        pf = st.get("profit_factor")
        out.append(f"{st['trades']} trades, win rate {st['win_rate'] * 100:.0f}%, net {_money(st['net'])}"
                   + (f", profit factor {pf:.2f}" if pf is not None else "") + ".")
    if b["best_setup"]:
        x = b["best_setup"]
        out.append(f"Best setup: {x['key']} ({_money(x['net'])} over {x['trades']} trade{'s' if x['trades'] != 1 else ''}).")
    if b["worst_setup"]:
        x = b["worst_setup"]
        out.append(f"Weakest setup: {x['key']} ({_money(x['net'])} over {x['trades']} trade{'s' if x['trades'] != 1 else ''}).")
    if b["mistakes"]:
        m = b["mistakes"][0]
        out.append(f"Most frequent mistake: {m['tag']} ({m['count']}x, trades with it netted {_money(m['net'])}).")
    a = b["adherence"]
    if a["marked"]:
        out.append(f"Plan followed on {a['followed']} of {a['marked']} marked trades "
                   f"(followed {_money(a['net_followed'])}, broke {_money(a['net_broke'])}).")
    if a["checklist_avg"] is not None:
        out.append(f"Playbook checklists were {a['checklist_avg'] * 100:.0f}% met on average.")
    ex = b["exits"]
    if ex["avg_captured"] is not None:
        out.append(f"Exits kept {ex['avg_captured'] * 100:.0f}% of the best open profit on average; "
                   f"{ex['left_on_table']:.2f} was left on the table.")
    pk = b["tilt"]["peak"]
    if pk and pk["score"] >= 25:
        out.append(f"Tilt peaked at {pk['score']:.0f} ({pk['level']}) on {pk['date']}.")
    ms = b["missed"]
    if ms["count"]:
        out.append(f"{ms['count']} missed setup{'s' if ms['count'] != 1 else ''} logged"
                   + (f"; the {ms['decided']} decided would have made {ms['total_r']:+.2f}R." if ms["decided"] else "."))
    return out


def save(store: Store, body: dict[str, Any]) -> None:
    ensure(store)
    store.execute("INSERT INTO weekly_reviews(account_id,week,created_ms,final,body) VALUES(?,?,?,?,?) "
                  "ON CONFLICT(account_id,week) DO UPDATE SET created_ms=excluded.created_ms,final=excluded.final,"
                  "body=excluded.body", (body["account_id"], body["week"], now_ms(), int(bool(body["final"])), json.dumps(body)))


def load(store: Store, account_id: str, week: str) -> Optional[dict[str, Any]]:
    ensure(store)
    r = store.one("SELECT body, created_ms FROM weekly_reviews WHERE account_id=? AND week=?", (account_id, week))
    if not r:
        return None
    body = json.loads(r["body"])
    body["generated_ms"] = r["created_ms"]
    return body


def get_or_build(store: Store, account_id: str, week: str, tz_min: int = 0, regenerate: bool = False,
                 now: Optional[int] = None) -> dict[str, Any]:
    """A finished week is built once and kept; the running week is rebuilt on each read."""
    now = now or now_ms()
    cur = None if regenerate else load(store, account_id, week)
    if cur and cur.get("final") and cur.get("version") == VERSION:
        return cur
    body = build(store, account_id, week, tz_min, now)
    save(store, body)
    body["generated_ms"] = now_ms()
    return body


def list_weeks(store: Store, account_id: str, tz_min: int = 0, now: Optional[int] = None,
               weeks: int = AUTO_WEEKS) -> list[dict[str, Any]]:
    """The last ``weeks`` ISO weeks that hold closed trades or missed setups (the running week
    always), newest first. Finished weeks without a stored review are generated here, so the
    review appears on its own after the week ends."""
    now = now or now_ms()
    ensure(store)
    missed.ensure(store)
    cur_key = week_key(now, tz_min)
    s_cur, _ = week_bounds(cur_key, tz_min)
    first = s_cur - (weeks - 1) * 7 * 86_400_000
    keys = {week_key(r["close_ms"], tz_min) for r in store.query(
        "SELECT close_ms FROM trades WHERE account_id=? AND status='closed' AND close_ms BETWEEN ? AND ?", (account_id, first, now))}
    keys |= {week_key(r["time_ms"], tz_min) for r in store.query(
        "SELECT time_ms FROM missed_trades WHERE account_id=? AND time_ms BETWEEN ? AND ?", (account_id, first, now))}
    keys.add(cur_key)
    out = []
    for k in sorted(keys, reverse=True):
        b = get_or_build(store, account_id, k, tz_min, now=now)
        st = b["stats"]
        out.append({"week": k, "from_ms": b["from_ms"], "to_ms": b["to_ms"], "final": b["final"],
                    "trades": st.get("trades", 0), "net": st.get("net", 0.0), "tilt_peak": (b["tilt"]["peak"] or {}).get("score")})
    return out
