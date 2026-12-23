"""First-run checklist (ROADMAP 12): read-only checks the app shows in its Setup checklist panel.

    GET  /setup/checklist          every item with status ok / needs_you / info / not_this_os
    POST /setup/telegram-test      sends one test message to his own Telegram chat (his click; PC only)

Nothing here changes a setting, an account or MT5: each item says what was found and which settings
panel fixes it. The doctor's slower checks (MT5 MCP ports, BitLocker) are cached for a minute.
Hints are one line in English and one in Bangla.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Callable, Optional

from fastapi import Header, HTTPException

from . import doctor
from .db import now_ms

OK, NEEDS, INFO, NOT_OS = "ok", "needs_you", "info", "not_this_os"
CEILING = {"risk_per_trade_pct": 1.0, "daily_loss_pct": 5.0, "max_dd_pct": 20.0}
BACKUP_STALE_MS = 2 * 86_400_000
_DOCTOR_MAP = {"OK": OK, "WARN": NEEDS, "FAIL": NEEDS, "INFO": INFO, "SKIP": NOT_OS}
_RANK = {NEEDS: 3, INFO: 2, OK: 1, NOT_OS: 0}


def from_doctor(status: str) -> str:
    """doctor.Check status -> checklist status."""
    return _DOCTOR_MAP.get(str(status).upper(), INFO)


def worst(statuses: list[str]) -> str:
    return max(statuses, key=lambda s: _RANK.get(s, 0)) if statuses else INFO


def item(iid: str, title: str, status: str, detail: str, en: str, bn: str, action: Optional[dict[str, str]] = None,
         **extra: Any) -> dict[str, Any]:
    return {"id": iid, "title": title, "status": status, "detail": detail, "hint_en": en, "hint_bn": bn,
            "action": action, **extra}


def _ago(ms: int, now: int) -> str:
    m = max(0, (now - ms) // 60_000)
    if m < 60:
        return f"{m} min ago"
    if m < 48 * 60:
        return f"{m // 60} h ago"
    return f"{m // 1440} days ago"


# ----- individual checks (each reads, never writes) ------------------------------------------------------
def check_data(base: Optional[Path], db_path: str) -> dict[str, Any]:
    if base is None:
        return item("data", "Engine and data folder", INFO, "the engine runs on an in-memory database (test mode)",
                    "Nothing to do here in test mode.", "টেস্ট মোডে এখানে কিছু করার নেই।")
    ok = base.exists() and os.access(base, os.W_OK)
    return item("data", "Engine and data folder", OK if ok else NEEDS,
                f"{base} ({'writable' if ok else 'not writable'}); database {Path(db_path).name}",
                "The engine is running and can write its data folder." if ok else
                "The data folder is not writable: check its permissions or set TT_DATA_DIR.",
                "ইঞ্জিন চলছে, ডেটা ফোল্ডারে লিখতে পারছে।" if ok else "ডেটা ফোল্ডারে লেখা যাচ্ছে না: পারমিশন দেখুন।")


def check_mt5_path(settings: Any, platform: str) -> dict[str, Any]:
    act = {"panel": "settings", "section": "Accounts"}
    mt5 = [a for a in settings.accounts if a.platform == "mt5"]
    if platform != "win32":
        return item("mt5_path", "MT5 terminal found", NOT_OS, "MT5 runs only on Windows; checked on the PC",
                    "On the PC: each MT5 account points at a portable terminal64.exe.",
                    "পিসিতে: প্রতিটি MT5 অ্যাকাউন্ট একটি portable terminal64.exe দেখায়।", act)
    if not mt5:
        return item("mt5_path", "MT5 terminal found", NEEDS, "no MT5 account configured",
                    "Add your Exness MT5 demo account with its portable terminal64.exe path.",
                    "Exness MT5 ডেমো অ্যাকাউন্ট যোগ করুন, সাথে portable terminal64.exe এর পাথ।", act)
    missing = [a.name or a.id for a in mt5 if not a.terminal_path or not Path(a.terminal_path).exists()]
    if missing:
        return item("mt5_path", "MT5 terminal found", NEEDS, "terminal64.exe not found for: " + ", ".join(missing),
                    "Fix the terminal path of these accounts (docs/PC_SETUP_AGENT.md step 5).",
                    "এই অ্যাকাউন্টগুলোর terminal path ঠিক করুন।", act)
    return item("mt5_path", "MT5 terminal found", OK, f"{len(mt5)} MT5 terminal(s) found",
                "Every MT5 account points at an existing terminal.", "সব MT5 অ্যাকাউন্টের টার্মিনাল পাওয়া গেছে।", act)


def check_demo(settings: Any, runtimes: dict[str, Any]) -> dict[str, Any]:
    act = {"panel": "settings", "section": "Accounts"}
    demos = [a for a in settings.accounts if a.kind == "demo" and a.platform in ("mt5", "exness_api")]
    if not demos:
        sim = any(a.platform == "sim" for a in settings.accounts)
        return item("demo", "MT5 demo account connects", NEEDS,
                    "no MT5 demo account yet" + (" (only the simulator)" if sim else ""),
                    "Add an Exness MT5 demo account and test orders there before any real money.",
                    "আসল টাকার আগে একটি Exness MT5 ডেমো অ্যাকাউন্ট যোগ করে সেখানে অর্ডার টেস্ট করুন।", act)
    up = [a for a in demos if getattr(runtimes.get(a.id), "status", "") == "connected"]
    if up:
        return item("demo", "MT5 demo account connects", OK, "connected: " + ", ".join(a.name or a.id for a in up),
                    "Your demo account is connected.", "ডেমো অ্যাকাউন্ট কানেক্টেড।", act)
    errs = []
    for a in demos:
        rt = runtimes.get(a.id)
        st = getattr(rt, "status", "not started") if rt is not None else ("disabled" if not a.enabled else "not started")
        err = getattr(rt, "error", "") if rt is not None else ""
        errs.append(f"{a.name or a.id}: {st}{' (' + str(err)[:80] + ')' if err else ''}")
    return item("demo", "MT5 demo account connects", NEEDS, "; ".join(errs),
                "Open MT5 once, log in, then Reconnect the account in Settings.",
                "MT5 একবার খুলে লগইন করুন, তারপর Settings থেকে Reconnect দিন।", act)


def check_risk(settings: Any) -> dict[str, Any]:
    act = {"panel": "settings", "section": "Risk rules"}
    c = settings.risk_ceiling
    ceil = {k: float(getattr(c, k)) for k in CEILING}
    over = []
    for a in settings.accounts:
        r = a.risk
        for k, lim in ceil.items():
            if float(getattr(r, k)) > lim + 1e-9:
                over.append(f"{a.name or a.id} {k.replace('_pct', '').replace('_', ' ')} {getattr(r, k)}% > {lim}%")
    rules = "; ".join(f"{a.name or a.id}: {a.risk.risk_per_trade_pct}% / {a.risk.daily_loss_pct}% / {a.risk.max_dd_pct}%"
                      for a in settings.accounts) or "no accounts"
    looser = any(ceil[k] > v for k, v in CEILING.items())
    detail = (f"ceilings {ceil['risk_per_trade_pct']:g}% per trade, {ceil['daily_loss_pct']:g}% daily, "
              f"{ceil['max_dd_pct']:g}% max drawdown; your rules {rules}")
    if over or looser:
        return item("risk", "Risk ceilings and your rules", NEEDS,
                    detail + ("; above the ceiling: " + ", ".join(over) if over else "; the ceiling is looser than 1/5/20"),
                    "Bring these rules back within 1% per trade, 5% daily, 20% max drawdown.",
                    "নিয়মগুলো ১% প্রতি ট্রেড, ৫% দৈনিক, ২০% সর্বোচ্চ ড্রডাউনের মধ্যে আনুন।", act, ceilings=ceil)
    return item("risk", "Risk ceilings and your rules", OK, detail,
                "Every account is within 1% per trade, 5% daily, 20% max drawdown.",
                "সব অ্যাকাউন্ট ১% / ৫% / ২০% সীমার মধ্যে আছে।", act, ceilings=ceil)


def check_mt5_ai(checks: list[Any], platform: str) -> dict[str, Any]:
    act = {"panel": "help", "section": "settings"}
    if platform != "win32":
        return item("mt5_ai", "MT5 AI Assistant trading and MCP server off", NOT_OS, "checked on the PC (MT5 is Windows only)",
                    "On the PC: MT5 > Tools > Options > MCP: untick Enable internal server; AI Assistant: no trading.",
                    "পিসিতে: MT5 > Tools > Options > MCP: Enable internal server বন্ধ; AI Assistant: no trading।", act)
    sts = [from_doctor(c.status) for c in checks]
    st = worst(sts)
    detail = "; ".join(c.detail for c in checks)
    return item("mt5_ai", "MT5 AI Assistant trading and MCP server off", st, detail,
                "MT5's own AI and MCP server can trade around this app's risk engine: turn both off, then "
                "run python -m tt_engine.doctor --ack-mt5-ai." if st != OK else "Both are off.",
                "MT5-এর নিজের AI ও MCP সার্ভার রিস্ক ইঞ্জিন এড়িয়ে ট্রেড করতে পারে: দুটোই বন্ধ করুন।" if st != OK
                else "দুটোই বন্ধ আছে।", act)


def check_telegram(has_token: bool, chat_id: str) -> dict[str, Any]:
    act = {"panel": "settings", "section": "Notifications"}
    if has_token and chat_id:
        return item("telegram", "Telegram alerts", OK, f"bot token stored, chat id {chat_id[:4]}…",
                    "Press Send test to check that a message reaches your phone.",
                    "ফোনে মেসেজ আসে কিনা দেখতে Send test চাপুন।", act, test=True)
    missing = [x for x, ok in (("bot token", has_token), ("chat id", bool(chat_id))) if not ok]
    return item("telegram", "Telegram alerts", NEEDS, "missing: " + ", ".join(missing),
                "Paste the bot token and your chat id in Settings > Notifications (optional, for alerts when away).",
                "Settings > Notifications-এ বট টোকেন ও চ্যাট আইডি দিন (বাইরে থাকলে অ্যালার্টের জন্য)।", act, test=False)


def check_ai(store: Any, providers: list[Any], now: int) -> dict[str, Any]:
    act = {"panel": "ai_settings", "section": "providers"}
    if not providers:
        return item("ai", "An AI provider passes Test connection", NEEDS, "no AI provider set up",
                    "AI Settings > Providers: add one (Claude Code, Codex, Gemini CLI, an API key or Ollama) and press Test.",
                    "AI Settings > Providers-এ একটি প্রোভাইডার যোগ করে Test চাপুন।", act)
    passed, failed = [], []
    for p in providers:
        try:
            r = store.one("SELECT kind, time_ms FROM ai_calls WHERE name='connection_test' AND provider=? ORDER BY id DESC LIMIT 1",
                          (p.id,))
        except Exception:  # noqa: BLE001 - no ai_calls table yet
            r = None
        label = p.label or p.id
        if r and r["kind"] == "model":
            passed.append(f"{label} ({_ago(int(r['time_ms']), now)})")
        elif r:
            failed.append(label)
    if passed:
        return item("ai", "An AI provider passes Test connection", OK, "passed: " + ", ".join(passed),
                    "At least one AI provider answers.", "অন্তত একটি AI প্রোভাইডার কাজ করছে।", act)
    return item("ai", "An AI provider passes Test connection", NEEDS,
                (f"last test failed: {', '.join(failed)}" if failed else f"{len(providers)} provider(s), none tested yet"),
                "AI Settings > Providers: press Test on one provider.", "AI Settings > Providers-এ একটি প্রোভাইডারে Test চাপুন।",
                act)


def check_backup(root: Optional[Path], now: int) -> dict[str, Any]:
    act = {"panel": "settings", "section": "Backups"}
    if root is None:
        return item("backup", "Backups", INFO, "in-memory database: backups are off", "Nothing to do in test mode.",
                    "টেস্ট মোডে কিছু করার নেই।", act)
    from . import backup
    rows = [b for b in backup.list_backups(root) if b.get("ok")]
    if not rows:
        return item("backup", "Backups", NEEDS, f"no backup yet in {root}",
                    "Settings > Backups: press Back up now once (nightly backups run on their own).",
                    "Settings > Backups-এ একবার Back up now চাপুন।", act)
    last = rows[0]
    stale = now - int(last["created_ms"]) > BACKUP_STALE_MS
    return item("backup", "Backups", NEEDS if stale else OK,
                f"{root}; last {last['name']} ({_ago(int(last['created_ms']), now)}), {len(rows)} kept",
                "The last backup is older than two days: was the app closed at night? Press Back up now." if stale
                else "Backups are recent.", "শেষ ব্যাকআপ দুই দিনের বেশি পুরনো: Back up now চাপুন।" if stale
                else "ব্যাকআপ হালনাগাদ আছে।", act)


def check_bitlocker(c: Any) -> dict[str, Any]:
    st = from_doctor(c.status)
    return item("bitlocker", "Disk encryption (BitLocker)", st, c.detail,
                "The journal database is plain SQLite: keep the drive encrypted." if st != NOT_OS else
                "Checked on the PC (Windows only).",
                "জার্নাল ডেটাবেস এনক্রিপ্ট করা নয়: ড্রাইভটি BitLocker দিয়ে এনক্রিপ্ট রাখুন।" if st != NOT_OS
                else "পিসিতে চেক হবে (শুধু Windows)।", {"panel": "help", "section": "settings"})


def check_update(base: Optional[Path], repo: Path) -> dict[str, Any]:
    branch = ""
    try:
        head = (repo / ".git" / "HEAD").read_text(encoding="utf-8").strip()
        branch = head.split("refs/heads/", 1)[1] if head.startswith("ref:") else f"detached at {head[:12]}"
    except (OSError, IndexError):
        pass
    last = ""
    if base is not None:
        try:
            j = json.loads((base / "runtime" / "update-last.json").read_text(encoding="utf-8"))
            last = f"; last update to {j.get('target')} {_ago(int(j.get('time_ms', 0)), now_ms())}"
        except (OSError, ValueError, TypeError):
            last = "; no update run yet"
    where = f"the {branch} branch" if branch and not branch.startswith("detached") else (branch or "the main branch")
    return item("update", "Update channel", INFO, f"updates follow {where}{last}",
                "Update with scripts\\update.ps1 (it refuses while positions or orders are open).",
                "scripts\\update.ps1 দিয়ে আপডেট করুন (পজিশন খোলা থাকলে আপডেট হবে না)।", {"panel": "help", "section": "settings"})


# ----- the whole list ------------------------------------------------------------------------------------
class Checklist:
    CACHE_S = 60.0
    FRESH_MIN_S = 10.0  # "Check again" re-runs the doctor checks (PowerShell, file scans) at most this often

    def __init__(self, engine: Any, platform: Optional[str] = None,
                 mt5_ai: Optional[Callable[[], list[Any]]] = None, bitlocker: Optional[Callable[[], Any]] = None) -> None:
        self.engine = engine
        self.platform = platform or sys.platform
        db = str(engine.store.path)
        self.base = Path(db).parent if db != ":memory:" else None
        self._mt5_ai = mt5_ai or self._doctor_mt5_ai
        self._bitlocker = bitlocker or (lambda: doctor.bitlocker_check(str(self.base or doctor.data_dir()), platform=self.platform))
        self._cache: dict[str, tuple[float, Any]] = {}
        self._fresh_at = -1e18

    def _doctor_mt5_ai(self) -> list[Any]:
        terms = [a.terminal_path for a in self.engine.settings.accounts if a.platform == "mt5"]
        base = self.base or doctor.data_dir()
        return doctor.mt5_ai_checks(terms, base, doctor.mt5_config_dirs(terms, os.environ.get("APPDATA")))

    def _cached(self, key: str, fn: Callable[[], Any]) -> Any:
        hit = self._cache.get(key)
        if hit and time.monotonic() - hit[0] < self.CACHE_S:
            return hit[1]
        try:
            val = fn()
        except Exception as e:  # noqa: BLE001 - a check never breaks the list
            val = e
        self._cache[key] = (time.monotonic(), val)
        return val

    def build(self, fresh: bool = False) -> dict[str, Any]:
        if fresh and time.monotonic() - self._fresh_at >= self.FRESH_MIN_S:
            # a GET the phone may send too: a loop of ?fresh=true must not start a process per request
            self._fresh_at = time.monotonic()
            self._cache.clear()
        e = self.engine
        s = e.settings
        now = now_ms()
        from . import secrets
        from .alerts import TELEGRAM_REF
        try:
            has_tok = secrets.has_secret(TELEGRAM_REF)
        except Exception:  # noqa: BLE001
            has_tok = False
        chat = e.notifier.settings().telegram_chat_id if getattr(e, "notifier", None) else ""
        items = [check_data(self.base, str(e.store.path)), check_mt5_path(s, self.platform),
                 check_demo(s, getattr(e, "accounts", {}) or {}), check_risk(s)]
        if self.platform == "win32":
            ai = self._cached("mt5_ai", self._mt5_ai)
            items.append(check_mt5_ai(ai, self.platform) if isinstance(ai, list) else
                         item("mt5_ai", "MT5 AI Assistant trading and MCP server off", INFO, f"couldn't check: {ai}",
                              "Run python -m tt_engine.doctor on the PC.", "পিসিতে doctor চালান।"))
        else:
            items.append(check_mt5_ai([], self.platform))
        items.append(check_telegram(has_tok, chat))
        items.append(check_ai(e.store, list(s.ai.providers), now))
        from . import backup
        items.append(check_backup(backup.backups_root(self.base) if self.base else None, now))
        bl = self._cached("bitlocker", self._bitlocker)
        items.append(check_bitlocker(bl) if not isinstance(bl, Exception) else
                     item("bitlocker", "Disk encryption (BitLocker)", INFO, f"couldn't check: {bl}", "", ""))
        items.append(check_update(self.base, Path(__file__).resolve().parents[2]))
        counts = {k: sum(1 for i in items if i["status"] == k) for k in (OK, NEEDS, INFO, NOT_OS)}
        return {"items": items, "counts": counts, "platform": self.platform, "time_ms": now}


def register(app: Any, engine: Any, deps: list[Any]) -> Checklist:
    cl = Checklist(engine)
    app.state.checklist = cl

    @app.get("/setup/checklist", dependencies=deps)
    async def checklist(fresh: bool = False):
        return await asyncio.to_thread(cl.build, fresh)

    @app.post("/setup/telegram-test", dependencies=deps)
    async def telegram_test(x_tt_remote: str = Header(default="")):
        if x_tt_remote == "1":
            raise HTTPException(403, "a Telegram test can only be sent from the PC")
        from . import secrets
        from .alerts import TELEGRAM_REF
        chat = engine.notifier.settings().telegram_chat_id
        tok = secrets.get_secret(TELEGRAM_REF)
        if not tok or not chat:
            raise HTTPException(400, "set the bot token and your chat id in Settings > Notifications first")
        ok = await engine.alerts._post(f"https://api.telegram.org/bot{tok}/sendMessage",
                                       {"chat_id": chat, "text": "Trading Terminal: test message from the setup checklist."})
        return {"ok": bool(ok), "detail": "sent: check your phone" if ok else "Telegram did not accept it: check the token and chat id"}

    return cl
