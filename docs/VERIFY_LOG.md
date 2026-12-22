# Verify log

Filled in on Junait's PC by the agent following `docs/PC_SETUP_AGENT.md`. Newest run at the top.
Never put a password, key or token here.

## Run: 2026-12-22 evening (merge origin/main ccf5db4 AI provider presets into pc-fixes + automated verify; via PC SSH terminal, PC only)
- Commit: start `d4e6203` on `pc-fixes`; fetched `origin/main` = `ccf5db4` "AI provider presets: subscriptions, APIs, local, FreeLLMAPI, Antigravity CLI" (still the newest; no newer commits). Merged into `pc-fixes` -> merge `2d09740`. One conflict, `STATUS.md` only (PC handover pointer line vs the new AI-presets section at the top): kept both. No risk/order code conflict; risk ceilings 1%/5%/20%, prop guard and bench demo check untouched. `scripts\update.ps1` NOT run. No orders placed (no demo orders this run), no copier, no MT5 GUI/MCP, no secret entry, no AI provider/CLI login by the agent.
- New runbook read first: `AGENTS.md` + `docs/PC_SETUP_AGENT.md` section 14b (V-AI-PROVIDERS, VERIFY-ON-PC 44-51) + `STATUS.md` evening section. AI provider changes are PC-only; Junait types every key and logs in to every CLI himself; installing a CLI is a system-wide install (ask first); Test connection on a paid API spends a little.
- Dependencies: the `ccf5db4` diff changes no `requirements.txt`/`package.json`, so `scripts\setup.ps1` was not re-run and nothing was installed (no new system installs, no new dependencies).
- Untracked `.claude/STATE.md`, `.claude/file-cache.json`, `desktop/tsconfig.tsbuildinfo` left untouched. App was already open (portable exe, started 17:20) and was left open/as found; no Junait process killed.
- Disk C: free: 9,693,523,968 bytes (~9.03 GiB) at 17:46 before the merge.

| ID | Result (PASS / FAIL / SKIPPED) | Numbers and evidence | Fix commit |
| --- | --- | --- | --- |
| V-INSTALL (merge re-verify, no setup.ps1: no dependency change) | PASS (after 2 fix rounds) | Engine pytest round 1: **1 failed, 670 passed, 10 skipped** (368 s) - `test_antigravity_argv_denies_every_tool_and_reads_stdin`: test expected `os.path.join("/tmp/x", ...)` (backslash on Windows) while `build_argv` joins in the style of `aux_dir` itself (posix for `/tmp/x`, nt for a Windows path; production behaviour correct). Fix: test now asserts the posix-style path and adds a Windows-path assertion -> `fb47a17`; single test PASS. Desktop round 1: `npm test` **128 pass**, but typecheck/build FAIL TS1149/TS1261/TS2305: `AIProviders.tsx` vs `aiProviders.ts` case collision on Windows (same class as the earlier newsLock collision). Fix: renamed the logic file to `aiProviderPresets.ts` (test to `aiProviderPresets.test.ts`), updated imports + STATUS.md mentions -> `cfc3158`. Final: engine pytest **671 passed, 10 skipped** (359 s, exit 0), desktop `npm test` **128 pass / 0 fail**, `npm run typecheck` exit 0, `npm run build` exit 0 (427 modules, vite built in 51.15 s; chunk-size/dynamic-import warnings only). | `fb47a17`, `cfc3158` |
| V-DOCTOR | FAIL (unchanged cause) | `scripts\doctor.ps1` exit 1; 24 checks: **16 OK, 7 WARN, 1 FAIL**. FAIL `mt5-mcp-server`: MT5 internal MCP server ON (127.0.0.1:22346; `assistant.ini` `[MCP.MetaEditor] Enable=1` + `[MCP.MetaTrader] Enable=1`, two terminals) - Junait's MT5 clicks (step 10b), never an agent click inside MT5, never connect to MT5 MCP. WARN: `account:exness-demo-1` no password stored (SSH-session Credential Manager caveat, V-KEYRING), 4x AI key not stored (`custom`, `openrouter`, `openai`, `anthropic`), `mt5-ai-trading` manual check, `bitlocker` C: not encrypted. OK includes `settings: 2 account(s), 6 AI provider(s)`, `ai:claude-cli: CLI claude found`, credential store WinVaultKeyring. | |
| V-AI-PROVIDERS (runbook 14b, VERIFY-ON-PC 44-51) | PARTIAL PASS (read-only surfaces) / PENDING BOSS (44-51) | Read-only check on this PC (no key typed, no CLI run, no login, no Test connection pressed): preset catalogue loads, **21 presets** (subscription 5, api 12, local 3, router 1: claude-code, codex, gemini-cli, antigravity-cli, copilot-cli; anthropic, openai, gemini, openrouter, groq, deepseek, mistral, xai, azure-openai, together, fireworks, custom; ollama, lmstudio, llamacpp; freellmapi). CLI detection (PATH / `%LOCALAPPDATA%\agy\bin` presence only, nothing executed): claude found, antigravity (`agy`) found, copilot found; codex not found, gemini not found. Local servers: ollama 11434, LM Studio 1234, FreeLLMAPI 31415 and 3001 all not listening. `%LOCALAPPDATA%\TradingTerminal\settings.json` read-only: 6 existing provider entries (ollama, claude-cli, custom, openrouter, openai, anthropic); key entries carry `"key_ref": "ai:<id>"` and no key field/value in settings.json. Engine preset tests (`test_ai_presets.py` + `test_ai_presets_router_agy.py`, incl. FreeLLMAPI mock router and fake `agy`) and desktop `aiProviderPresets.test.ts` pass inside the suites above. PENDING BOSS: 44 Claude Code Add/Test/chat, 45 Codex install+`codex login`+Test, 46 Gemini CLI install+login+Test, 47 one API key typed by Junait + Test (paid API test spends a little), 48 Ollama running + Test, 49 fallback order, 50 FreeLLMAPI install by Junait + unified key + Test, 51 Antigravity `agy login` by Junait + Test. No CLI install was done (system-wide install = ask Junait first). | `fb47a17`, `cfc3158` |
| tests-ui/ui_ai_presets.mjs | SKIPPED (by design on this PC) | The script header says "Setup (Linux test machine; nothing here runs on Junait's PC)": it needs Playwright + a fake `claude`/`agy` + a test keyring backend + Vite. Not run on the PC; its 45 checks passed on the developing machine per STATUS.md. The same preset logic is covered here by the engine + desktop tests above. | |
| V-PUSH | PASS | `pc-fixes` pushed (never `main`) 2026-12-22 18:16 +06 via a one-time scheduled task in Junait's interactive session (`git push -u origin pc-fixes`, log `C:\Users\Junait\tt-push.log`, task deleted after). No credential prompt appeared and none was typed by the agent: Git Credential Manager already held a usable credential in the interactive session. Result: `* [new branch] pc-fixes -> pc-fixes`, exit 0; verified `origin/pc-fixes` == HEAD `a35b669` by fetch + `ls-remote`. | |
| V-CI | PENDING BOSS / next agent | `pc-fixes` is now on GitHub; check the Actions `CI` run (windows-latest + ubuntu-latest) and log the result. Agent did not open GitHub in a browser this run. | |

## Run: 2026-12-22 afternoon (merge origin/main into pc-fixes + automated re-verify + demo bench; via PC SSH terminal, PC only)
- Commit: start `a89eb6a` on `pc-fixes`; merged `origin/main` `6aad1b7` (5 Dec-22 commits) -> merge `fbcc3b0`, no conflicts (auto-merged `docs/VERIFY_LOG.md`, `engine/tt_engine/doctor.py`, `engine/tt_engine/orderflow/sources.py`; the Binance routed-WS fix survived, verified `FUT_PUBLIC_WS`/`FUT_MARKET_WS` present). Fixes this run: `82bbbfb`, `e4a9628`, `33e51ee`, `d130602`. Not pushed to `main`; `pc-fixes` push at end of run (see handover doc).
- Pre-merge: working-tree `docs/VERIFY_LOG.md` encoding-mojibake diff (4 lines) stashed as `stash@{0}: verify-log encoding mojibake 2026-12-22 pre-merge` (kept, not dropped). Untracked `.claude/STATE.md`, `.claude/file-cache.json`, `desktop/tsconfig.tsbuildinfo` left untouched.
- Windows: Microsoft Windows 11 Home Single Language, build 26300
- Python / Node / Git: Python 3.12.10 64-bit / Node v24.12.0 (npm 11.6.2) / git 2.53.0.windows.1
- Disk C: free: 14.41 GB at 15:56 -> 10.67 GB after setup runs -> 10.06 GB after `npm run dist` (node_modules + win-unpacked + portable exe). C: pressure is a standing problem; see handover doc.
- Boss yes in this session (2026-12-22 16:13 +06) for demo order tests and for pushing `pc-fixes` (never `main`). `scripts\update.ps1` NOT run (it would pull origin/main and undo the pc-fixes merge state).

| ID | Result (PASS / FAIL / SKIPPED) | Numbers and evidence | Fix commit |
| --- | --- | --- | --- |
| V-INSTALL | PASS (after 3 fix rounds) | Final `scripts\setup.ps1` exit 0 "Setup finished" 16:39-16:46: engine pytest **605 passed, 5 skipped** (STATUS.md says 606; collected 610 on this PC), desktop `npm test` **117 pass**, build done (425 modules). Round 1 FAIL: 2 engine tests (Ctrl+C signal, update.sh ref) -> `82bbbfb`. Round 2 FAIL: `npm ci` 404 from PC-wide npmmirror registry config + desktop typecheck/build case collision `NewsLockRules.tsx` vs `newsLockRules.ts` -> `e4a9628`. Round 3 FAIL: update.sh ref test WSL cold-start timeout 30 s -> `33e51ee` (120 s). | `82bbbfb`, `e4a9628`, `33e51ee` |
| V-DOCTOR | FAIL | `scripts\doctor.ps1 --json` exit 1; 25 checks: 17 OK, 7 WARN, **1 FAIL** `mt5-mcp-server`: MT5 internal MCP server ON (127.0.0.1:22346 listening; `assistant.ini` `[MCP.MetaEditor] Enable=1` + `[MCP.MetaTrader] Enable=1`, two terminals). WARN: `account:exness-demo-1` "no password stored" (SSH network-logon session cannot read Credential Manager, see V-KEYRING; password was stored and verified in the interactive session 2026-12-21), 4x AI key not stored, `mt5-ai-trading` manual check, `bitlocker` C: not encrypted. Fix is Boss's MT5 clicks (step 10b), never an agent click inside MT5. | |
| V-KEYRING | FAIL (SSH session only) | `tt_engine.verify keyring` exit 1: `(1312, 'CredRead', 'A specified logon session does not exist...')` in the SSH network-logon session; backend WinVaultKeyring. Same as 2026-12-21. Store itself proven in interactive session 2026-12-21 (MT5 password write+read). Needs one interactive-desktop re-run to log PASS. | |
| V-APP-DEV | PENDING BOSS | Automated smoke PASS: portable exe launched 17:19 via one-time scheduled task in the interactive session (task removed after); PC tunnel was offline ~17:22-17:38 during extraction, re-checked 17:40: 5 Trading Terminal processes in SessionId 1, engine.log active (slow exness-demo-1 refresh warnings 17:26-17:27, no crash). App left OPEN for Boss. Visual items 1-5 still PENDING BOSS. | |
| V-APP-FEATURES | SKIPPED (PENDING BOSS) | Paper GUI clicks, step 6b items 1-9. Not done by agent. | |
| V-APP-NIGHT | SKIPPED (PENDING BOSS) | Paper GUI clicks, step 6c items 1-5 (incl. offline AI evals). | |
| V-APP-DEC22 | SKIPPED (PENDING BOSS) | Paper GUI clicks, step 6d items 0-7. Note: exposure-guard item places Paper orders; Boss click/yes. | |
| V-PACKAGE | PASS (automated) / PENDING BOSS (visual) | `npm run dist` exit 0 17:02-17:11: one portable exe `desktop\release\Trading Terminal 0.1.0.exe` 118,115,497 bytes, mtime 2026-12-22 17:11:45; `release\win-unpacked` rebuilt too. Launch smoke PASS (see V-APP-DEV; app left open). Visual step 6 items 1+3 in exe PENDING BOSS. | |
| V-BENCH | SKIPPED (PENDING BOSS) | Step 7b: needs Playwright install in scratch folder, Boss yes. | |
| V-FEEDS | PASS | `tt_engine.verify feeds` exit 0; calendar_events 50, headlines 55. | |
| V-OF-BINANCE | PASS | Futures 600 s exit 0: trades 9381, crossed_samples 0, status live. Spot 120 s exit 0: trades 1974, crossed_samples 0. | |
| V-OF-RECORD | SKIPPED (PENDING BOSS) | Step 9b GUI record/replay/backfill clicks. | |
| V-OF-VENUES | SKIPPED (PENDING BOSS) | Step 9b GUI multi-venue (Bybit/OKX live never run). | |
| V-MT5-CONNECT | PASS | Read-only re-verify, no login by agent: `tt_engine.verify mt5 --account exness-demo-1 --symbol XAUUSD` exit 0; login 464351375, server Exness-MT5Trial17, currency USD, trade_mode demo, digits 3, tick_value 0.1, min_lot 0.01, bid/ask 3588.659/3588.799, tick_age_s 0.8, last_m1_lag_s -37.58, market_open true. Doctor "password stored" line cannot show in SSH session (V-KEYRING caveat). | |
| V-MT5-AI | FAIL / PENDING BOSS | Doctor `mt5-mcp-server` FAIL (see V-DOCTOR). Boss must untick MCP internal server + AI Assistant Trading = no trading in every MT5 terminal (step 10b), restart MT5, then agent re-runs doctor + `--ack-mt5-ai`. Agent never connects to MT5 MCP. | |
| V-EXNESS-API | SKIPPED (PENDING BOSS) | Step 10c: Boss creates/types demo key himself. Never tick Allow live trading. | |
| V-DATASTORE | SKIPPED (PENDING BOSS) | Step 10d: Boss raises MT5 Max bars himself, then GUI backfill. | |
| V-ORDERS | PASS (bench) / PENDING BOSS (app actions) | Boss yes 16:13. Bench run 1 17:14: stopped at order 5/20, close retcode 10004 requote, position left to close by hand (checked after: 0 positions, balance $995.99), exit 0 despite failure. Fix `d130602`: close retries requotes, completed/failures reported, exit 1 if incomplete; new `tests/test_bench.py` 3 passed. Bench run 2 17:18: **20/20 completed, failures 0**, lot 0.01, retcodes [10004, 10009], positions after 0, balance $995.99 -> $993.02 (spread cost). App-click actions (limit+cancel, SL/TP drag, partial, BE, close all, kill switch, journal R) PENDING BOSS. | `d130602` |
| V-LATENCY | PASS | Bench run 2: send_ms p50 117.1 / p95 147.8 (< 300) / max 290.1; close_ms p50 119.6 / p95 528.4 / max 592.3 (includes requote retries); slippage mean 0.0 worst 0.0. | `d130602` |
| V-DEMO-FEATURES | SKIPPED (PENDING BOSS) | Step 11 GUI demo clicks. | |
| V-MANAGE | SKIPPED (PENDING BOSS) | Step 11 GUI demo clicks. | |
| V-OCO | SKIPPED (PENDING BOSS) | Step 11 GUI demo clicks. | |
| V-HOTKEYS | SKIPPED (PENDING BOSS) | Step 11 GUI demo clicks (hotkeys + click-to-place on demo only). | |
| V-JOURNAL-SHOTS | SKIPPED (PENDING BOSS) | Step 11 GUI, needs app demo trades. | |
| V-EXPOSURE | SKIPPED (PENDING BOSS) | Step 11; trades-per-day part needs broker-midnight timing. | |
| V-MT5-EMPTY | SKIPPED (PENDING BOSS) | Needs app/engine running with demo flat; not run this session. | |
| V-COPIER | SKIPPED (PENDING BOSS) | Needs separate yes + second demo account. | |
| V-DAYSTART | SKIPPED | Next trading day after demo orders; compare meter vs MT5 History. | |
| V-PROP-GUARD | SKIPPED (PENDING BOSS) | Look-only vs firm dashboard, Boss sets reset time. | |
| V-WEEKEND | SKIPPED | Next weekend start. | |
| V-PROP-PRESETS | SKIPPED (PENDING BOSS) | Look-only, Boss opens firm page. | |
| V-IMPORT | SKIPPED (PENDING BOSS) | Boss exports MT5 History report and imports himself. | |
| V-RESTART | SKIPPED (PENDING BOSS) | Step 13b GUI/demo items. | |
| V-BACKUP | SKIPPED (PENDING BOSS) | Step 13b item 6 backup now/list not run this session; restore needs Boss yes. | |
| V-NOTIFY | SKIPPED (PENDING BOSS) | Boss types Telegram token + chat id himself. | |
| V-BRIEF | SKIPPED (PENDING BOSS) | Boss sets schedule/provider himself. | |
| V-AI | SKIPPED (PENDING BOSS) | Boss pastes AI key himself (claude-cli provider found by doctor). | |
| V-AI-OLLAMA | SKIPPED (PENDING BOSS) | Install needs Boss yes. | |
| V-CLI | SKIPPED (PENDING BOSS) | Doctor: claude CLI found; AI panel test is Boss GUI. | |
| V-TELEGRAM | SKIPPED (PENDING BOSS) | Boss types bot token himself. | |
| V-RITHMIC | SKIPPED (PENDING BOSS) | Boss login + async_rithmic install yes. | |
| V-REMOTE | SKIPPED (PENDING BOSS) | Tailscale install/login Boss. | |
| V-CI | SKIPPED (PENDING PUSH) | Check GitHub Actions after pc-fixes push; branch protection is Boss's setting. | |
| V-UPDATE | SKIPPED (do not run yet) | `scripts\update.ps1` would pull origin/main and undo the pc-fixes merge state; needs Boss yes + clean checkout + nothing open. `update.sh` ref refusal now tested on this PC (see V-INSTALL). | |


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
