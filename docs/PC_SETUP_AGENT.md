# PC setup and verification runbook (for any coding agent on Junait's Windows PC)

Works with any agent that can run PowerShell commands and edit files (Codex, Claude Code, Cursor,
Gemini CLI, Copilot, Aider), or a person following it by hand.

Follow the steps in order. Each step has a command and a PASS check. Write every result into
`docs/VERIFY_LOG.md` (one row per check) as you go. On a FAIL: fix, re-test, log both (see "Fix loop").
Talk to Junait in Bangla with English technical terms. Keep messages short.

Steps marked **🛑 STOP** need Junait. Ask the question given there, wait for his answer, and do not work
around the step. Everything else you do without asking.

## 0. Rules that override everything else
1. **Secrets:** never ask for, type, read, print, log or commit a password, MT5 password, Rithmic password,
   API key or Telegram token. Junait types each one himself in the app (⚙ Settings). They are stored in
   Windows Credential Manager.
2. **Orders:** never place, modify or close an order on a **live** or **prop** account. Order tests run only on
   the Paper account or an Exness **demo**, and only after Junait says yes in this session (step 11).
3. **Risk ceilings:** never raise `risk_ceiling` (1% per trade, 5% daily, 20% max drawdown) in settings.json,
   and never weaken a risk check in code to make a test pass.
4. **Installs:** system-wide installs (Python, Node.js, Git, MetaTrader 5, Ollama, Tailscale) and the optional
   `async_rithmic` package need Junait's yes. Packages that `scripts\setup.ps1` installs into this repo
   (`engine\.venv`, `desktop\node_modules`) need no question. Install nothing else.
5. **Scope:** do not touch Junait's other repos, EAs, or existing MT5 installations. New MT5 copies go under `C:\MT5\`.
6. **Honesty:** log real output. A check you could not run is `SKIPPED` with the reason, never PASS.

## 1. Start the log
```powershell
git rev-parse --short HEAD
py -3.12 --version; node --version; git --version
(Get-CimInstance Win32_OperatingSystem).Caption
```
Copy `docs/VERIFY_LOG.md`'s header block, fill date, commit and versions.

## 2. Prerequisites
| Tool | Check | PASS |
| --- | --- | --- |
| Python 3.12 64-bit | `py -3.12 -c "import struct;print(struct.calcsize('P')*8)"` | prints `64` |
| Node.js 20+ (22 LTS best) | `node --version` | v20 or higher |
| Git | `git --version` | any |
| MetaTrader 5 | `Test-Path "C:\Program Files\MetaTrader 5\terminal64.exe"` | True (or the broker's own MT5 folder) |

🛑 **STOP if anything is missing.** Ask: "PC-তে <tool> নেই। আমি `winget install <id>` দিয়ে install করব?"
(ids: `Python.Python.3.12`, `OpenJS.NodeJS.LTS`, `Git.Git`). MetaTrader 5 comes from Exness's site; ask Junait
to install it himself if missing.

If your tool cannot run a command itself, show Junait the exact command, let him run it, and read the output he pastes.

## 3. Install and test (V-INSTALL)
```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```
PASS: ends with "Setup finished", engine pytest all passed, desktop `npm test` all passed, build done.
Log the pass counts.

## 4. Health check (V-DOCTOR)
```powershell
powershell -File scripts\doctor.ps1 --json
```
PASS: no `FAIL`. `WARN` lines about missing keys/passwords are expected until Junait enters them.

## 5. Credential store (V-KEYRING)
```powershell
cd engine; .venv\Scripts\python -m tt_engine.verify keyring; cd ..
```
PASS: `"result": "PASS"` and backend `WinVaultKeyring`.

## 6. App on the Paper account (V-APP-DEV)
```powershell
powershell -File scripts\start.ps1
```
The window opens with the Paper (simulator) account. Ask Junait to confirm these (he looks, you log):
1. Chart moves, top bar shows equity and the daily/max-DD meters.
2. Order ticket: type a stop loss, the lot size appears, Buy works, the position shows in Positions, Close works,
   the trade shows in Journal.
3. Top bar > Quant > Strategy tester > Pine Editor > Library "MA cross" > Add to chart: metrics and trades appear.
4. Top bar > Order flow: Binance futures BTCUSDT shows a heatmap with bubbles; Footprint shows bid x ask numbers.
5. Top bar > Market: screener rows, calendar and news are filled.
PASS: all five yes. Close the app.

## 7. Packaged exe (V-PACKAGE)
```powershell
cd desktop; npm run dist; cd ..
Get-ChildItem desktop\release\*.exe
```
PASS: one portable exe exists. Start it: same checks as step 6 items 1 and 3 (Pine must work in the exe).
The exe uses this repo's `engine\.venv` (path written at build time); rebuild if the repo folder moves.

## 8. Calendar and news feeds (V-FEEDS)
```powershell
cd engine; .venv\Scripts\python -m tt_engine.verify feeds; cd ..
```
PASS: calendar_events > 0 and headlines > 0.

## 9. Crypto order flow live (V-OF-BINANCE)
```powershell
cd engine; .venv\Scripts\python -m tt_engine.verify orderflow --source binance-futures --symbol BTCUSDT --seconds 600; cd ..
```
PASS: status live, trades > 0, crossed_samples 0 over 10 minutes. Repeat with `--source binance-spot --seconds 120`.
If the status keeps saying resync/reconnecting, log the detail text; a regional block of Binance shows as HTTP 451/403.

## 10. MT5 account (V-MT5-CONNECT)
For each account Junait wants, starting with an Exness **demo**:
```powershell
powershell -File scripts\new-mt5-terminal.ps1 -Source "C:\Program Files\MetaTrader 5" -Name exness-demo-1
```
🛑 **STOP.** Ask: "`C:\MT5\exness-demo-1\terminal64.exe /portable` চালিয়ে তোমার Exness demo-তে login করো,
Ctrl+E (Algo Trading) চালু করো, terminal বন্ধ করো। তারপর app-এর ⚙ > Add MT5 account-এ server, login,
terminal path, symbol map (যেমন `XAUUSD=XAUUSDm`) দিয়ে password নিজে টাইপ করো। হলে জানাও।"
Then, with the desktop app closed:
```powershell
powershell -File scripts\doctor.ps1
cd engine; .venv\Scripts\python -m tt_engine.verify mt5 --account exness-demo-1 --symbol XAUUSD; cd ..
```
PASS: doctor line "password stored"; verify PASS with `trade_mode: demo`, tick_value > 0, and during market hours
`last_m1_lag_s` between -90 and 180 (proves the server-time offset is handled). If the market is closed, log SKIPPED
for the time part and re-run when it opens. Log login (not password), server, currency, digits, tick_value.

## 11. Demo orders (V-ORDERS, V-LATENCY)
🛑 **STOP.** Ask: "Exness demo account-এ test order চালাব? (minimum lot, প্রতিটায় stop loss, শুধু demo) হ্যাঁ/না"
Only after his yes, with the desktop app closed:
```powershell
cd engine; .venv\Scripts\python -m tt_engine.bench --account exness-demo-1 --symbol XAUUSD --orders 20 --confirm-demo; cd ..
```
PASS: 20 orders, retcodes only 10009 (done) / 10008 (placed), send_ms p95 under 300 on a normal connection.
Log the JSON. The bench refuses live/prop accounts and any terminal that is not a demo; never edit that check.
Then in the app on the demo (Junait clicks, you watch the Positions panel and engine.log): limit order + cancel,
SL/TP drag on chart, partial close, break-even, close all, kill switch. PASS: each does what it says; the journal
shows the closed trades with R multiple.

## 12. Day boundary (V-DAYSTART)
On the next trading day after step 11, open the app: the daily-loss meter must start from the day's opening
balance (compare with MT5's History for that day). Log both numbers.

## 13. Optional modules (each needs Junait)
| ID | 🛑 Ask Junait | Then check |
| --- | --- | --- |
| V-AI | "কোন AI ব্যবহার করবে? key-টা ⚙ > AI keys-এ নিজে paste করো (Ollama হলে install করব?)" | AI panel: ask "XAUUSD H1 bias?"; an answer with levels appears and no order is sent |
| V-CLI | only if he uses the Claude Code subscription provider | `claude -p --help` lists `--tools`; AI panel answers with that provider |
| V-TELEGRAM | "Telegram bot token ⚙-এ নিজে দাও, আর তোমার chat id বলো" | create a price alert with Telegram delivery near the current price; the message arrives |
| V-RITHMIC | "Rithmic login আছে? ⚙ > Rithmic-এ নিজে দাও। `async_rithmic` install করব?" | follow docs/RITHMIC.md "First run" |
| V-REMOTE | "phone থেকে app চালাতে চাও? Tailscale install করব (PC), আর তুমি phone-এ Tailscale install করে একই account-এ login করবে?" | follow `docs/REMOTE.md` (Junait sets up the authenticator and approves the phone himself) |

## Fix loop
1. Read the error, find the cause (`engine/tt_engine/...` for the engine, `desktop/src/...` for the UI,
   `%LOCALAPPDATA%\TradingTerminal\engine.log` for runtime errors).
2. Fix it in this repo. Add or extend a test that fails without the fix.
3. Run `cd engine; .venv\Scripts\python -m pytest -q` and `cd desktop; npm test; npm run typecheck`.
4. Re-run the failed check, log the new result with the fix's commit.
5. Commit on a branch `pc-fixes` with a message that says what failed and why, push it, and tell Junait
   in one line. Do not push to `main` unless he says so.

## When everything required has passed
Required: V-INSTALL, V-DOCTOR, V-KEYRING, V-APP-DEV, V-PACKAGE, V-FEEDS, V-OF-BINANCE, V-MT5-CONNECT, V-ORDERS,
V-LATENCY (V-DAYSTART the next day). Update `STATUS.md` > VERIFY-ON-PC with PASS and the date for each, push,
and give Junait a short summary in Bangla: what passed, what failed and what you fixed, what still waits on him.
