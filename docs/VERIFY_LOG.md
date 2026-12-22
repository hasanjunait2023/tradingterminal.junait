# Verify log

Filled in on Junait's PC by the agent following `docs/PC_SETUP_AGENT.md`. Newest run at the top.
Never put a password, key or token here.

## Run: 2026-12-21 (phase 1: V-INSTALL, V-DOCTOR, V-KEYRING, V-FEEDS; phase 2: V-OF-BINANCE, V-PACKAGE, V-APP-DEV automated smoke; via PC SSH terminal, PC only)
- Commit: `7712760` (branch `pc-fixes`; pre-existing uncommitted changes left untouched: `engine/tt_engine/doctor.py` UTF-8 stdout fix + `engine/tests/test_doctor.py` from 21:13, `desktop/tsconfig.tsbuildinfo`)
- Windows: Microsoft Windows 11 Home Single Language, build 26300
- Python / Node / Git: Python 3.12.10 64-bit / Node v24.12.0 (npm 11.6.2) / git 2.53.0.windows.1
- Disk C: free: 7.04 GB (audit 21:32) -> 6.73 GB before setup -> 6.43 GB after phase 1 -> 6899261440 bytes at phase 2 start -> 6192263168 bytes after packaged-app smoke (22:06; portable extraction in Temp, nothing deleted)
- **Fix session (same date, later):** V-INSTALL was failing in second run with 9 pytest ERRORs (PermissionError on `C:\Users\Junait\AppData\Local\Temp\pytest-of-Junait`; locked by temp-extracted Electron PID 11120). Root cause: pytest's pathlib scans Temp/pytest-of-<user>/ to clean up old basetemp dirs, but that dir is locked. Fix: `engine/tests/conftest.py` → `pytest_configure` hook redirects `config.option.basetemp` to `engine/.pytest_tmp/` (repo-local, never system Temp); `engine/pytest.ini` created with `tmp_path_retention_count = 0`; `.pytest_tmp/` added to `.gitignore`. After fix: `scripts\setup.ps1` exit 0 again, engine pytest 91 passed 0 errors.

| ID | Result (PASS / FAIL / SKIPPED) | Numbers and evidence | Fix commit |
| --- | --- | --- | --- |
| V-INSTALL | PASS | `scripts\setup.ps1` exit 0, ends "Setup finished"; engine pytest 91 passed (92 after fix commit + 2 binance routing tests), 0 failed, 2 warnings (pytest cache write; non-fatal) in ~32-41s; desktop `npm test` 28 pass / 0 fail / 0 skipped; typecheck exit 0; build done (tsc + vite, built in 46s); npm added 412 packages. Note: earlier same-day run showed 89 engine tests (pre-routing fix). | pytest basetemp fix this session |
| V-DOCTOR | PASS | `scripts\doctor.ps1 --json` exit 0; 21 checks: 17 OK, 4 WARN, 0 FAIL; WARN = ai:custom, ai:openrouter, ai:openai, ai:anthropic "no key stored" (expected until keys are entered in the app) | |
| V-KEYRING | FAIL | backend WinVaultKeyring, but `tt_engine.verify keyring` exit 1: `(1312, 'CredRead', 'A specified logon session does not exist. It may already have been terminated.')` in the SSH (network logon) session; dummy `tt:selftest` write + delete OK, read-back blocked. Needs re-run in an interactive desktop PowerShell session; not PASS until then | |
| V-APP-DEV | PENDING BOSS | Automated smoke only (packaged exe, Paper account; dev `scripts\start.ps1` not also launched): app + engine started, engine listening on 127.0.0.1:54015, `engine.log` created with calendar fetch HTTP 200, no crash in 45 s. Visual items 1-5 PENDING BOSS in interactive desktop session: (1) chart moves, equity + daily/max-DD meters; (2) Paper order ticket SL -> lot size, Buy, Positions, Close, Journal; (3) Quant > Strategy tester > Pine Editor > Library "MA cross" > Add to chart metrics/trades; (4) Order flow Binance futures BTCUSDT heatmap/bubbles + Footprint bid x ask; (5) Market screener/calendar/news filled | |
| V-PACKAGE | PENDING BOSS | Automated part PASS, visual part pending: exactly one portable exe in `desktop\release\` root (not rebuilt): `Trading Terminal 0.1.0.exe`, 117807629 bytes, mtime 2026-12-21T21:28:58+06:00, SHA256 `1BCA8637EF842F2A813AEF91A1665A8FC45D75DFD5A328D48CC6DC8B8F70614C`. Launch smoke 22:04:19+06 PID 8516 from release path; after 45 s Electron main/renderer/gpu/network processes running (Temp-extracted), engine `engine\.venv\Scripts\python.exe -m tt_engine` PID 17992, child python listening 127.0.0.1:54015; `%LOCALAPPDATA%\TradingTerminal\engine.log` created, 128 bytes, tail: `2026-12-21 22:05:11,852 INFO httpx HTTP Request: GET https://nfs.faireconomy.media/ff_calendar_thisweek.json "HTTP/1.1 200 OK"`. CloseMainWindow returned False / MainWindowHandle 0 (SSH session); stopped only portable stub PID 8516 (release path) + engine PID 17992 (.venv path); Temp Electron children then exited by themselves, no TT process at 22:06:01. PENDING BOSS visual: step 6 items 1 and 3 in the exe (chart/equity/meters; Pine "MA cross" in exe)  Launch for Boss 2026-12-21: Desktop shortcut `C:\Users\Junait\OneDrive\Desktop\Trading Terminal.lnk` created 22:20+06 pointing at the portable exe; app launched in Boss interactive session (one-time scheduled task, task definition deleted after launch) and left OPEN: Electron main pid 11120 start 22:31:36, engine python pid 19900 start 22:32:06 listening 127.0.0.1:50175, engine.log calendar HTTP 200 at 22:32:47 (portable extraction was slow, ~7 min). Window behind Boss foreground Chrome at screenshot 22:32; visual confirmation still PENDING BOSS. | |
| V-FEEDS | PASS | `tt_engine.verify feeds` exit 0; calendar_events 50, headlines 55 | |
| V-OF-BINANCE | FAIL, then PASS after fix | Futures 600 s 21:47:59-21:58:13+06 exit 1: `{"check": "orderflow", "result": "FAIL", "source": "binance-futures", "symbol": "BTCUSDT", "status": "live", "detail": "", "history_bars": 11, "bars": 11, "trades": 0, "book_levels": 80, "crossed_samples": 0, "statuses": ["live"]}` (status live, crossed_samples 0, but trades 0; no resync/451/403 detail). Spot 120 s 21:58:31-22:00:46+06 exit 0 PASS: `{"check": "orderflow", "result": "PASS", "source": "binance-spot", "symbol": "BTCUSDT", "status": "live", "detail": "", "history_bars": 11, "bars": 13, "trades": 1728, "book_levels": 80, "crossed_samples": 0, "statuses": ["live"]}`  Fix loop 2026-12-21 (Team Member E, PC only): root cause = Binance USD-M futures websocket routing split; legacy `wss://fstream.binance.com/stream` combined subscription silently delivers only /public streams (depth), while aggTrade/forceOrder push only on `/market`. Raw probe on PC 15 s each: legacy depth 147 / aggTrade 0; `/market/stream` aggTrade 158; `/public/stream` depth 147. Fix in `engine/tt_engine/orderflow/sources.py`: futures now opens two routed connections (`/market` aggTrade+forceOrder, `/public` depth@100ms) with independent reconnect; spot single combined connection unchanged; `parse_agg_trade` extracted. New tests `test_binance_futures_stream_routing` + `test_parse_futures_agg_trade_payload` failed before fix (ImportError, exit 2), pass after. Suites 22:16:52-22:17:27+06: engine pytest 91 passed, desktop npm test 28 pass, typecheck exit 0. Futures 60 s 22:15:23-22:16:29 exit 0 PASS trades 1248 crossed 0. Futures 600 s re-run 22:17:42-22:27:52 exit 0: `{"check": "orderflow", "result": "PASS", "source": "binance-futures", "symbol": "BTCUSDT", "status": "live", "detail": "", "history_bars": 11, "bars": 21, "trades": 11938, "book_levels": 80, "crossed_samples": 0, "statuses": ["live"]}`. Spot 120 s re-run (shared run path touched) 22:27:52-~22:29:57 PASS: `{"check": "orderflow", "result": "PASS", "source": "binance-spot", "symbol": "BTCUSDT", "status": "live", "detail": "", "history_bars": 12, "bars": 14, "trades": 1360, "book_levels": 80, "crossed_samples": 0, "statuses": ["live"]}` (final exit echo lost to SSH broken pipe after JSON printed). | this commit |
| V-MT5-CONNECT | PENDING BOSS LOGIN | 2026-12-21 23:24 +06 prep done: portable copy created at `C:\MT5\exness-demo-1` (229 MB, from `C:\Program Files\MetaTrader 5`, program files only) via scripts\new-mt5-terminal.ps1; launched /portable in interactive session (pid 14320, SessionId 1, left open); Desktop shortcut "MT5 Exness Demo 1". Boss to: log in to Exness DEMO himself, Ctrl+E Algo Trading on, keep terminal open, then app Settings > Add MT5 account (server, login, terminal path `C:\MT5\exness-demo-1\terminal64.exe`, symbol map e.g. `XAUUSD=XAUUSDm`, password typed by Boss himself). Then agent runs doctor + `tt_engine.verify mt5 --account exness-demo-1 --symbol XAUUSD` | |
| V-ORDERS | PENDING BOSS | Not run; no orders placed. Boss action: after V-MT5-CONNECT, explicitly say yes to Exness demo test orders (minimum lot, wide stop loss, demo only), and click in app: limit order + cancel, SL/TP drag, partial close, break-even, close all, kill switch; agent watches Positions/engine.log/Journal | |
| V-LATENCY | PENDING BOSS | Not run; no orders placed. Boss action: same explicit demo yes as V-ORDERS, after V-MT5-CONNECT, with desktop app closed agent runs `tt_engine.bench --account exness-demo-1 --symbol XAUUSD --orders 20 --confirm-demo` and logs send/close ms + retcodes | |
| V-DAYSTART | SKIPPED | Next trading day after demo orders (step 11) only; compare daily-loss meter opening balance with MT5 History that day | |
| V-AI | SKIPPED (PENDING BOSS) | Optional; needs Boss to paste his AI key himself in Settings > AI keys (or approve Ollama install), then AI panel test "XAUUSD H1 bias?" with no order sent | |
| V-TELEGRAM | SKIPPED (PENDING BOSS) | Optional; needs Boss to enter Telegram bot token himself in Settings and give chat id, then price-alert delivery test | |
| V-RITHMIC | SKIPPED (PENDING BOSS) | Optional; needs Boss Rithmic login himself in Settings > Rithmic and his yes to install `async_rithmic`, then docs/RITHMIC.md first run | |
| V-REMOTE | SKIPPED (PENDING BOSS) | Optional; needs Boss yes to Tailscale install on PC + phone, his login, authenticator setup and phone approval himself, then docs/REMOTE.md check | |

## Run: YYYY-MM-DD
- Commit: `abc1234`
- Windows: ...
- Python / Node / Git: ... / ... / ...

| ID | Result (PASS / FAIL / SKIPPED) | Numbers and evidence | Fix commit |
| --- | --- | --- | --- |
| V-INSTALL | | engine N passed, desktop N passed | |
| V-DOCTOR | | | |
| V-KEYRING | | backend | |
| V-APP-DEV | | items 1-5 | |
| V-PACKAGE | | exe name, Pine in exe  Launch for Boss 2026-12-21: Desktop shortcut `C:\Users\Junait\OneDrive\Desktop\Trading Terminal.lnk` created 22:20+06 pointing at the portable exe; app launched in Boss interactive session (one-time scheduled task, task definition deleted after launch) and left OPEN: Electron main pid 11120 start 22:31:36, engine python pid 19900 start 22:32:06 listening 127.0.0.1:50175, engine.log calendar HTTP 200 at 22:32:47 (portable extraction was slow, ~7 min). Window behind Boss foreground Chrome at screenshot 22:32; visual confirmation still PENDING BOSS. | |
| V-FEEDS | | events, headlines | |
| V-OF-BINANCE | | trades, crossed_samples over 600 s | |
| V-MT5-CONNECT | | server, currency, digits, tick_value, last_m1_lag_s | |
| V-ORDERS | | each app action | |
| V-LATENCY | | send_ms p50/p95, close_ms p50/p95, retcodes | |
| V-DAYSTART | | meter vs MT5 history | |
| V-AI | | answer with levels, cost shown, live evals N/N, Deep estimate shown | |
| V-TELEGRAM | | price alert message arrived | |
| V-RITHMIC | | | |
| V-REMOTE | | phone loads, trading refused when off | |
| V-APP-FEATURES | | items 1-9 | |
| V-APP-NIGHT | | Manage, OCO link, guard bar, Notifications/Backups sections, AI settings + offline evals passed N/N | |
| V-MT5-AI | | MCP tab off, AI Trading = no trading, doctor mt5-mcp-server OK, ack date | |
| V-EXNESS-API | | account green, balance match, ticks; order steps on demo/trial; item 5 findings (no keys) | |
| V-DEMO-FEATURES | | margin/pip value vs MT5, one-click demo, close-all filter, loss-streak/cooldown | |
| V-MANAGE | | BE and trailing (pips/ATR/swing) moved SL, no 10016 loop, partial TP ticket before/after, restart resumes | |
| V-OCO | | twin cancelled, seconds from fill to cancel | |
| V-PROP-GUARD | | guard floors vs firm dashboard (% of limit only), reset hour | |
| V-WEEKEND | | day_start_provisional true on weekend start, corrected after open | |
| V-IMPORT | | trade count only | |
| V-RESTART | | start-up report, single instance, crash reload, window state, keep-awake | |
| V-BACKUP | | backup now/list ok, integrity ok; restore test (only with his yes) | |
| V-NOTIFY | | no-SL and disconnect/back messages arrived once each | |
| V-AI-OLLAMA | | embeddings search, Ollama last in fallback | |
| V-CLI | | | |
| V-CI | | GitHub Actions run, windows + ubuntu result | |
