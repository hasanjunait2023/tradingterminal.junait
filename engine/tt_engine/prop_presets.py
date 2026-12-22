"""Prop-firm presets, the rule tracker and the cost ledger.

Presets are data: each names the firm's own rules page and the day it was read (checked_on). A field the page did
not state is None and is left as it is in the form. A preset only fills the Prop rules form; nothing is saved
until the trader saves the account in Settings, and the engine never loosens a rule he typed. Firms change their
rules often: open the source page before relying on a preset.

The tracker reads the journal (trades rebuilt from broker deals) and the live account: progress to the target,
trading and profitable days, the best-day (consistency) share, the largest lot size, weekend holds and the
firm's news rule, plus the live loss-limit levels of the equity guard.

The ledger keeps what each prop account cost and paid: fees, resets, payouts, refunds; ROI = income - costs.
"""
from __future__ import annotations

import datetime as dt
from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field

from . import risk
from .db import now_ms
from .models import AccountConfig, PropRules

CHECKED_ON = "2026-12-22"

# ----- presets ---------------------------------------------------------------------------------------------------
# Only what each firm's own page says. None = not stated there (or not checked): the form keeps its value.
_FTMO_RESET = {"reset_tz_offset_min": 60, "reset_dst": "eu", "reset_hour": 0}  # "recalculated daily at 00:00 CE(S)T"
PRESETS: list[dict[str, Any]] = [
    {
        "id": "ftmo-2step-challenge", "firm": "FTMO", "program": "2-Step", "phase": "FTMO Challenge",
        "source_url": "https://ftmo.com/en/trading-objectives/", "checked_on": CHECKED_ON,
        "rules": {"daily_loss_pct": 5.0, "max_loss_pct": 10.0, "max_loss_type": "static", "profit_target_pct": 10.0,
                  "min_trading_days": 4, "daily_loss_basis": None, **_FTMO_RESET},
        "notes": "Max daily loss 5% and max loss 10% of the initial capital; equity may not drop below the limit.",
    },
    {
        "id": "ftmo-2step-verification", "firm": "FTMO", "program": "2-Step", "phase": "Verification",
        "source_url": "https://ftmo.com/en/trading-objectives/", "checked_on": CHECKED_ON,
        "rules": {"daily_loss_pct": 5.0, "max_loss_pct": 10.0, "max_loss_type": "static", "profit_target_pct": 5.0,
                  "min_trading_days": 4, "daily_loss_basis": None, **_FTMO_RESET},
        "notes": "Same loss limits as the Challenge, 5% target.",
    },
    {
        "id": "ftmo-1step", "firm": "FTMO", "program": "1-Step", "phase": "FTMO Challenge",
        "source_url": "https://ftmo.com/en/1-step-challenge/", "checked_on": CHECKED_ON,
        "rules": {"daily_loss_pct": 3.0, "max_loss_pct": 10.0, "max_loss_type": None, "profit_target_pct": 10.0,
                  "best_day_max_share_pct": 50.0, "min_trading_days": None, "daily_loss_basis": None, **_FTMO_RESET},
        "notes": "Best Day Rule 50%: the best day's profit may be at most half of the total profit. Check on the page "
                 "whether the max loss of your account is static or trailing.",
    },
    {
        "id": "fundednext-stellar-2step-p1", "firm": "FundedNext", "program": "Stellar 2-Step", "phase": "Phase 1",
        "source_url": "https://fundednext.com/cfds/stellar-2-step", "checked_on": CHECKED_ON,
        "rules": {"daily_loss_pct": 5.0, "max_loss_pct": 10.0, "max_loss_type": None, "profit_target_pct": 8.0,
                  "min_trading_days": 5, "news_trading_allowed": True, "weekend_holding_allowed": True,
                  "daily_loss_basis": None},
        "notes": "Trades on at least 5 separate days per phase. Unauthorised copy trading is forbidden.",
    },
    {
        "id": "fundednext-stellar-2step-p2", "firm": "FundedNext", "program": "Stellar 2-Step", "phase": "Phase 2",
        "source_url": "https://fundednext.com/cfds/stellar-2-step", "checked_on": CHECKED_ON,
        "rules": {"daily_loss_pct": 5.0, "max_loss_pct": 10.0, "max_loss_type": None, "profit_target_pct": 5.0,
                  "min_trading_days": 5, "news_trading_allowed": True, "weekend_holding_allowed": True,
                  "daily_loss_basis": None},
        "notes": "Trades on at least 5 separate days per phase. Unauthorised copy trading is forbidden.",
    },
    {
        "id": "the5ers-highstakes-step1", "firm": "The5ers", "program": "High Stakes", "phase": "Step 1",
        "source_url": "https://the5ers.com/high-stakes/", "checked_on": CHECKED_ON,
        "rules": {"daily_loss_pct": 5.0, "max_loss_pct": 10.0, "max_loss_type": None, "profit_target_pct": 10.0,
                  "min_trading_days": None, "min_profitable_days": 3, "profitable_day_min_pct": 0.5,
                  "weekend_holding_allowed": True, "daily_loss_basis": None},
        "notes": "A profitable day: closed profit of at least 0.5% of the initial balance. Overnight and weekend "
                 "holds allowed.",
    },
    {
        "id": "the5ers-highstakes-step2", "firm": "The5ers", "program": "High Stakes", "phase": "Step 2",
        "source_url": "https://the5ers.com/high-stakes/", "checked_on": CHECKED_ON,
        "rules": {"daily_loss_pct": 5.0, "max_loss_pct": 10.0, "max_loss_type": None, "profit_target_pct": 5.0,
                  "min_trading_days": None, "min_profitable_days": 3, "profitable_day_min_pct": 0.5,
                  "weekend_holding_allowed": True, "daily_loss_basis": None},
        "notes": "A profitable day: closed profit of at least 0.5% of the initial balance.",
    },
    {
        "id": "fundingpips-2step-pro", "firm": "FundingPips", "program": "2-Step Pro", "phase": "Phase 1 / Phase 2",
        "source_url": "https://help.fundingpips.com/hc/en-us/articles/34502027344017-2-Step-Pro",
        "checked_on": CHECKED_ON,
        "rules": {"daily_loss_pct": 3.0, "daily_loss_basis": "max_of_both", "max_loss_pct": 6.0,
                  "max_loss_type": "static", "profit_target_pct": 6.0, "min_trading_days": 0},
        "notes": "Daily limit 3% of the higher of the day's starting balance or equity; static 6% max loss; the "
                 "target counts only closed trades.",
    },
    {
        "id": "e8-classic", "firm": "E8 Markets", "program": "E8 Classic", "phase": "SimFi Challenge",
        "source_url": "https://help.e8markets.com/en/articles/18310577-e8-classic-v-2", "checked_on": CHECKED_ON,
        "rules": {"daily_loss_pct": 2.0, "daily_loss_basis": "max_of_both", "max_loss_pct": 4.0,
                  "max_loss_type": "static", "profit_target_pct": 8.0, "min_trading_days": None,
                  "news_trading_allowed": True},
        "notes": "2% daily drawdown option (a no-daily-drawdown option exists at checkout). Copy trading is allowed "
                 "between accounts that belong to you.",
    },
]

PROP_FIELDS = set(PropRules.model_fields)


def presets() -> list[dict[str, Any]]:
    out = []
    for p in PRESETS:
        rules = dict(p["rules"])
        unverified = sorted(k for k, v in rules.items() if v is None)
        out.append({**p, "rules": rules, "unverified": unverified,
                    "fill": {**{k: v for k, v in rules.items() if v is not None},
                             "firm": p["firm"], "phase": f"{p['program']} {p['phase']}".strip(),
                             "preset_id": p["id"], "preset_checked_on": p["checked_on"]}})
    return out


def apply_preset(current: Optional[PropRules], preset_id: str) -> PropRules:
    """The account's prop rules with the preset's stated fields filled in (not saved)."""
    p = next((x for x in presets() if x["id"] == preset_id), None)
    if p is None:
        raise KeyError(f"no preset {preset_id}")
    base = current.model_dump() if current else PropRules().model_dump()
    base.update({k: v for k, v in p["fill"].items() if k in PROP_FIELDS})
    return PropRules.model_validate(base)


# ----- tracker -------------------------------------------------------------------------------------------------
def _day(cfg: AccountConfig, t_ms: int) -> str:
    return risk.firm_day(cfg, t_ms)[0]


def _weekend_inside(open_ms: int, close_ms: int) -> bool:
    """True when a Saturday (UTC) lies between the open and the close: the position was held over a weekend."""
    if not open_ms or not close_ms or close_ms <= open_ms:
        return False
    a = dt.datetime.fromtimestamp(open_ms / 1000, dt.timezone.utc).date()
    b = dt.datetime.fromtimestamp(close_ms / 1000, dt.timezone.utc).date()
    if (b - a).days >= 7:
        return True
    d = a
    while d <= b:
        if d.weekday() == 5:
            return True
        d += dt.timedelta(days=1)
    return False


def tracker(engine: Any, account_id: str, since: Optional[str] = None) -> dict[str, Any]:
    rt = engine.rt(account_id)
    cfg: AccountConfig = rt.cfg
    pr = cfg.prop or PropRules()
    start_day = since or pr.phase_started_on or ""
    rows = engine.store.query("SELECT * FROM trades WHERE account_id=? ORDER BY COALESCE(close_ms, open_ms)", (account_id,))
    trades = [t for t in rows if t["open_ms"] and _day(cfg, t["open_ms"]) >= start_day]
    info = rt.info
    base = pr.initial_balance or (info.balance - sum((t["net"] or 0) for t in trades if t["status"] == "closed")
                                  if info else 0.0)
    now = now_ms()

    traded_days: set[str] = {_day(cfg, t["open_ms"]) for t in trades}
    for p in rt.positions:
        if p.open_time_ms and _day(cfg, p.open_time_ms) >= start_day:
            traded_days.add(_day(cfg, p.open_time_ms))
    daily: dict[str, float] = {}
    for t in trades:
        if t["status"] == "closed" and t["close_ms"]:
            k = _day(cfg, t["close_ms"])
            daily[k] = daily.get(k, 0.0) + float(t["net"] or 0.0)
    closed_profit = sum(daily.values())
    pos_days = {k: v for k, v in daily.items() if v > 0}
    best_day, best_val = (max(pos_days.items(), key=lambda kv: kv[1]) if pos_days else (None, 0.0))
    min_day_money = base * (pr.profitable_day_min_pct or 0.0) / 100.0
    profitable_days = sorted(k for k, v in daily.items() if v > 0 and v >= min_day_money - 1e-9)

    checks: list[dict[str, Any]] = []

    def add(rule: str, status: str, detail: str, **extra: Any) -> None:
        checks.append({"rule": rule, "status": status, "detail": detail, **extra})

    target = None
    if pr.profit_target_pct and base > 0:
        tm = base * pr.profit_target_pct / 100.0
        prog = closed_profit / tm * 100 if tm else 0.0
        floating = (info.equity - info.balance) if info else 0.0
        target = {"target_money": round(tm, 2), "closed_profit": round(closed_profit, 2),
                  "floating": round(floating, 2), "progress_pct": round(prog, 1),
                  "left": round(max(0.0, tm - closed_profit), 2)}
        add("profit_target", "ok" if closed_profit >= tm - 1e-9 else "info",
            f"{closed_profit:.2f} of {tm:.2f} closed profit ({prog:.0f}%)")
    if pr.min_trading_days is not None:
        have, need = len(traded_days), pr.min_trading_days
        add("min_trading_days", "ok" if have >= need else "info", f"{have} of {need} trading days",
            have=have, need=need)
    if pr.min_profitable_days is not None:
        have, need = len(profitable_days), pr.min_profitable_days
        add("min_profitable_days", "ok" if have >= need else "info",
            f"{have} of {need} profitable days (each at least {min_day_money:.2f})", have=have, need=need)
    consistency = None
    if pr.best_day_max_share_pct:
        cap = pr.best_day_max_share_pct
        if closed_profit > 0 and best_day:
            share = best_val / closed_profit * 100
            need_total = best_val / (cap / 100.0)
            consistency = {"best_day": best_day, "best_day_profit": round(best_val, 2), "share_pct": round(share, 1),
                           "cap_pct": cap, "total_needed": round(need_total, 2),
                           "more_needed": round(max(0.0, need_total - closed_profit), 2)}
            add("best_day", "ok" if share <= cap + 1e-9 else "warn",
                f"best day {best_day} is {share:.0f}% of the profit (at most {cap:g}%)"
                + ("" if share <= cap + 1e-9 else f"; {need_total - closed_profit:.2f} more profit spreads it out"))
        else:
            add("best_day", "na", f"best day at most {cap:g}% of the profit: counts once the account is in profit")
    largest = max([float(t["volume"] or 0) for t in trades] + [p.volume for p in rt.positions] + [0.0])
    if pr.max_lots:
        over = [t["position_id"] for t in trades if (t["volume"] or 0) > pr.max_lots + 1e-9]
        add("max_lots", "warn" if over else "ok", f"largest position {largest:g} lots (at most {pr.max_lots:g} per order)",
            over=over)
    weekend_held = [t["position_id"] for t in trades if t["status"] == "closed" and _weekend_inside(t["open_ms"], t["close_ms"])]
    tnow = dt.datetime.fromtimestamp(now / 1000, dt.timezone.utc)
    open_into_weekend = bool(rt.positions) and (tnow.weekday() >= 5 or (tnow.weekday() == 4 and tnow.hour >= 18))
    if pr.weekend_holding_allowed is False:
        status = "warn" if (weekend_held or open_into_weekend) else "ok"
        add("weekend", status, "no weekend holds allowed" + (f"; held over a weekend: {len(weekend_held)}" if weekend_held else "")
            + ("; positions are open into the weekend" if open_into_weekend else ""), held=weekend_held)
    elif pr.weekend_holding_allowed is True:
        add("weekend", "ok", "weekend holds allowed")
    news_next = []
    for ev in sorted(getattr(engine, "news", []) or [], key=lambda e: e.time_ms):
        if ev.time_ms >= now - 60_000:
            news_next.append({"time_ms": ev.time_ms, "title": ev.title, "symbols": ev.symbols})
        if len(news_next) >= 5:
            break
    if pr.news_trading_allowed is False or pr.news_lock_minutes:
        add("news", "info", f"news lock {pr.news_lock_minutes} min around high-impact events" if pr.news_lock_minutes
            else "the firm restricts news trading: set a news lock in the prop rules")
    elif pr.news_trading_allowed is True:
        add("news", "ok", "news trading allowed")

    return {
        "account_id": account_id, "firm": pr.firm, "phase": pr.phase, "preset_id": pr.preset_id,
        "preset_checked_on": pr.preset_checked_on, "is_prop": cfg.prop is not None, "since": start_day or None,
        "initial_balance": round(base, 2) if base else None,
        "balance": info.balance if info else None, "equity": info.equity if info else None,
        "target": target, "days_traded": sorted(traded_days), "profitable_days": profitable_days,
        "daily_pnl": {k: round(v, 2) for k, v in sorted(daily.items())}, "consistency": consistency,
        "largest_lots": largest, "weekend_held": weekend_held, "news_next": news_next,
        "guard": rt.guard, "checks": checks, "trades": len(trades),
    }


# ----- ledger --------------------------------------------------------------------------------------------------
LEDGER_SCHEMA = """
CREATE TABLE IF NOT EXISTS prop_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  firm TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL CHECK (kind IN ('fee','reset','payout','refund','other_cost','other_income')),
  amount REAL NOT NULL CHECK (amount >= 0),
  currency TEXT NOT NULL DEFAULT 'USD',
  date TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS prop_ledger_acc ON prop_ledger(account_id, date);
"""
COSTS = ("fee", "reset", "other_cost")
INCOME = ("payout", "refund", "other_income")


class LedgerEntry(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False, extra="forbid")
    account_id: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9 _.:#-]{1,64}$")
    firm: str = Field("", max_length=64)
    kind: Literal["fee", "reset", "payout", "refund", "other_cost", "other_income"]
    amount: float = Field(ge=0, le=10_000_000)
    currency: str = Field("USD", pattern=r"^[A-Z]{3}$")
    date: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}$")
    note: str = Field("", max_length=500)


class Ledger:
    def __init__(self, store: Any) -> None:
        self.store = store
        store.executescript(LEDGER_SCHEMA)

    def add(self, e: LedgerEntry) -> dict[str, Any]:
        t = now_ms()
        cur = self.store.execute(
            "INSERT INTO prop_ledger(account_id,firm,kind,amount,currency,date,note,created_ms,updated_ms) "
            "VALUES(?,?,?,?,?,?,?,?,?)", (e.account_id, e.firm, e.kind, e.amount, e.currency, e.date, e.note, t, t))
        return self.get(int(cur.lastrowid))  # type: ignore[arg-type]

    def get(self, entry_id: int) -> Optional[dict[str, Any]]:
        return self.store.one("SELECT * FROM prop_ledger WHERE id=?", (entry_id,))

    def update(self, entry_id: int, e: LedgerEntry) -> Optional[dict[str, Any]]:
        if self.get(entry_id) is None:
            return None
        self.store.execute("UPDATE prop_ledger SET account_id=?, firm=?, kind=?, amount=?, currency=?, date=?, note=?, "
                           "updated_ms=? WHERE id=?", (e.account_id, e.firm, e.kind, e.amount, e.currency, e.date,
                                                       e.note, now_ms(), entry_id))
        return self.get(entry_id)

    def delete(self, entry_id: int) -> bool:
        return self.store.execute("DELETE FROM prop_ledger WHERE id=?", (entry_id,)).rowcount > 0

    def list(self, account_id: Optional[str] = None) -> list[dict[str, Any]]:
        if account_id:
            return self.store.query("SELECT * FROM prop_ledger WHERE account_id=? ORDER BY date DESC, id DESC", (account_id,))
        return self.store.query("SELECT * FROM prop_ledger ORDER BY date DESC, id DESC")

    def summary(self, account_id: Optional[str] = None) -> dict[str, Any]:
        """Per account and currency (never mixed): costs, income, net = income - costs, ROI % of costs."""
        rows = self.list(account_id)
        per: dict[tuple[str, str], dict[str, float]] = {}
        for r in rows:
            k = (r["account_id"], r["currency"])
            s = per.setdefault(k, {"costs": 0.0, "income": 0.0, **{x: 0.0 for x in (*COSTS, *INCOME)}})
            s[r["kind"]] += r["amount"]
            s["costs" if r["kind"] in COSTS else "income"] += r["amount"]
        accounts = []
        totals: dict[str, dict[str, float]] = {}
        for (acc, cur), s in sorted(per.items()):
            net = s["income"] - s["costs"]
            accounts.append({"account_id": acc, "currency": cur, **{k: round(v, 2) for k, v in s.items()},
                             "net": round(net, 2), "roi_pct": round(net / s["costs"] * 100, 1) if s["costs"] else None})
            t = totals.setdefault(cur, {"costs": 0.0, "income": 0.0})
            t["costs"] += s["costs"]
            t["income"] += s["income"]
        total = [{"currency": cur, "costs": round(t["costs"], 2), "income": round(t["income"], 2),
                  "net": round(t["income"] - t["costs"], 2),
                  "roi_pct": round((t["income"] - t["costs"]) / t["costs"] * 100, 1) if t["costs"] else None}
                 for cur, t in sorted(totals.items())]
        return {"accounts": accounts, "total": total}
