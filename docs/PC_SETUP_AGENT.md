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
   API key (including the Exness Trader API key id and private key) or Telegram token. Junait types each one himself in the app (⚙ Settings). They are stored in
   Windows Credential Manager.
2. **Orders:** never place, modify or close an order on a **live** or **prop** account. Order tests run only on
   the Paper account or an Exness **demo**, and only after Junait says yes in this session (step 11).
   Never turn on one-click trading or its "Allow one-click on this LIVE (or PROP) account" switch on a live or prop account (never type LIVE or PROP into its confirm box),
   and never click the one-click Buy/Sell strip there. Live one-click is Junait's own choice and test.
3. **Risk ceilings:** never raise `risk_ceiling` (1% per trade, 5% daily, 20% max drawdown) in settings.json,
   and never weaken a risk check in code to make a test pass.
4. **Installs:** system-wide installs (Python, Node.js, Git, MetaTrader 5, Ollama, Tailscale) and the optional
   `async_rithmic` package need Junait's yes. Packages that `scripts\setup.ps1` installs into this repo
   (`engine\.venv`, `desktop\node_modules`) need no question. Install nothing else.
5. **Scope:** do not touch Junait's other repos, EAs, or existing MT5 installations. New MT5 copies go under `C:\MT5\`.
6. **Honesty:** log real output. A check you could not run is `SKIPPED` with the reason, never PASS.
7. **Protection settings:** never turn off `live_guard` on a prop account, never raise `warn_at_fraction` or
   `buffer_fraction`, and never add, change or remove trade-management rules, OCO links or default rules on a live
   or prop account. Never restore a backup without Junait's yes in this session.
8. **Trade side (2026-12-22):** never turn on the trade copier, arm trading hotkeys or use click-to-place on a live or
   prop account, and never type LIVE or PROP into the hotkeys' confirm box. Copier, hotkey and click-to-place tests run
   only on Paper or Exness demo accounts after Junait's yes in this session. Never loosen an exposure cap, never Save a
   prop preset onto an account without his yes (a preset only fills the form), and never mark an order with an unknown
   result "executed" or "not executed": that is Junait's call after he looks in MT5. Never run `scripts\update.ps1`
   or `update.sh` without his yes in this session.
9. **PC-only routes:** the remote gateway refuses settings (including exposure caps and prop rules), copier config,
   prop ledger writes, order resolve, the AI morning brief settings and "run now", confirming AI memory/notes, and
   AI providers (add, edit, remove, keys, Test connection, fallback order).
   Do these only in the app on the PC (or not at all where rule 8 says so); never try to reach them another way.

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
Log the pass counts (expected on 2026-12-21: engine 288, desktop 45; the 2026-12-22 counts are in `STATUS.md`).
If the repo was set up before 2026-12-21 night, run the script again: the engine now also needs `cryptography`
and `websockets` (Exness Trader API).

## 4. Health check (V-DOCTOR)
```powershell
powershell -File scripts\doctor.ps1 --json
```
PASS: no `FAIL`. `WARN` lines about missing keys/passwords are expected until Junait enters them.
The `mt5-ai-trading` WARN (manual check) is expected until step 10b. A `mt5-mcp-server` FAIL means MT5's
internal MCP server is on: do step 10b first.
`bitlocker`: INFO in a normal (non-admin) prompt is expected ("run as admin to see"); to see the real state run
`powershell -File scripts\doctor.ps1` once from an elevated PowerShell (read-only, it changes nothing). A
`bitlocker` WARN means the data drive is not encrypted: tell Junait (turning on BitLocker / Device Encryption is
his step; never do it for him).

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

## 6b. New panels on the Paper account (V-APP-FEATURES)
Start the app again (`scripts\start.ps1`), still on Paper. Same pattern: Junait clicks, you look and log.
1. **Technicals** (top bar > Technicals, or Alt+5): three gauges (Oscillators, Summary, Moving averages), timeframe
   tabs, a row of ratings per timeframe, rating history, the oscillator and MA tables, and a pivots table with
   Classic, Fibonacci, Camarilla, Woodie and DM columns. Switching a timeframe tab changes the gauges.
2. **Calculator** (right side of Technicals): Long, type a stop loss (or press 1 ATR / 1%), add a second target.
   Lot, risk, margin, break-even and the "if price goes to" table appear. "Draw on chart" draws the plan.
   "Send to order form" fills the order ticket; it sends nothing (no position appears).
3. **Order form**: Regular form, Fixed lots, SL unit Pips, type 20. The hint shows the SL price and the preview shows
   "Margin ≈ … · pip … · SL 20 pips". The spread shows in pips. +/- buttons step each field. Switch back to Size by risk %.
4. **One-click (Paper only)**: ticket > One-click tab, tick "One-click trading on this account", lots 0.01,
   SL pips 20. A Sell | lots | Buy strip appears on the chart. Junait clicks Buy once: a position opens with an SL.
   Set SL pips to 0 and click again: the order is refused (stop loss required). Untick one-click when done.
5. **Positions**: Open / Pending / Closed tabs; the Pips column moves; ✎ edits SL/TP in the row; BE moves SL to entry;
   ▾ beside Close all lists: close profitable, losing, buys, sells, this symbol, cancel pendings, and asks before
   closing with a count. Close the Paper position.
6. **Status bar** (bottom): equity, free margin, balance, margin, margin level, leverage, total P/L, the connection dot and
   the "Charts by Vela™ (LuxAlgo)" link. **Bell** (top bar): the fill and the close show, filters work.
   **☰ menu**: theme switches light/dark (Alt+T too), Ctrl+/ opens the shortcuts sheet, Export workspace saves a json.
7. **Rule backtest, Monte Carlo, sweep**: Quant > Strategy tester > Rule backtest (engine) > pick a template > run.
   Metrics, equity and trades appear, and the Monte Carlo panel under the result runs and shows percentiles and the
   chance of hitting the drawdown limit. Then Optimize: one or two parameters, Sweep (heatmap) gives a heatmap;
   Walk-forward gives folds with an efficiency %. Also run one Pine library strategy and check its Monte Carlo panel.
8. **Pine templates**: the Library lists 28 templates; add one of the new ones (for example "Trend: Parabolic SAR flip")
   to the chart. If a toast says the Pine engine file is missing, run `cd desktop; npm run pine-worker; cd ..`,
   restart, and log it.
9. **Trader indicators** (indicator search): "EMA stack", "EMA 9/15 cross with EMA 200 filter", "ATR trailing stop
   signals (UT Bot style)", "MTF EMA trend panel", "MTF EMA alignment", "FX strength ranking (28 pairs vs EMA)".
   Each draws without an error. The FX panel shows how many of the 28 pairs it found (`n/28`); on MT5 that depends
   on the account's symbol map.
PASS: all nine yes. Log any item that fails with what the screen showed. Close the app.

## 6c. Trade manager, guard and AI screens on the Paper account (V-APP-NIGHT)
Start the app again on Paper. Junait clicks, you look and log.
1. **Manage**: open one Paper position with an SL. Positions > **Manage** on its row: tick Auto break-even (Trigger
   1 R), Trailing stop (Mode Fixed pips, 20), one Take-profit ladder level (1 R, 50%). Save rules. The row shows the
   rules. When price moves 1 R in profit the SL moves to entry (on Paper you can wait or skip this part).
   Stop managing removes them. The SL never moves away from price.
2. **OCO**: place a buy stop above and a sell stop below price (minimum lot, with SL). Positions > Pending: tick
   both, **Link as OCO**. When one fills the other is cancelled (or press the link's remove button: both stay).
3. **Guard bar**: it shows the daily-loss and drawdown room for Paper; numbers move with equity.
4. **⚙ Settings > Notifications** and **> Backups** show; Backups lists entries and "Back up now" adds one. Do not
   restore here. The start-up report shows after the start (Paper: nothing to report).
5. **AI settings** (AI panel > AI settings): tabs Knowledge (6 starter documents), Skills (8), Memory, Analyses,
   Instructions (routing and budget, MT5 safety box), Evals. In Evals pick "Offline (scripted model, tests the
   guards)" and run: every offline case passes. This needs no AI key.
PASS: all five yes. Close the app.

## 6d. New panels of 2026-12-22 on the Paper account (V-APP-DEC22)
Start the app on Paper. Junait clicks, you look and log.
0. A layout saved before this update does not show the new panels. Ctrl+K > "reset layout" (or Ctrl+K > "Open Prop
   firm tracker" / "Open Trade copier" / "Open Data manager"). PASS: Prop firm, Copier and Data manager open.
1. **Exposure guard**: ⚙ Settings > Risk rules (Paper) > Exposure guard: set "Max trades per day" 1, Save (restart the app if it says so). One Paper
   order with SL works; a second is refused with the reason "… trades opened today". Set it back to 0 and Save.
   Save the account once more: the risk and prop rules are still there (the old reset bug is fixed).
2. **Prop firm** panel: Tracker, Rules and Ledger tabs show. Pick a preset in Rules: the form fills, nothing is saved.
   Do not press Save (rule 8).
3. **Copier** panel: shows OFF; do not turn it on here.
4. **Hotkeys** (order ticket > Hotkeys tab): bind Buy to a free combo, arm Paper, press it: one Paper buy with the
   one-click SL. Reload the window: hotkeys are disarmed. **Click-to-place**: chart ⊕ Place order (or Alt+click)
   below price on a buy: a confirm with the risk preview opens; Place puts a Paper limit order; cancel it after.
5. **Research**: Data manager lists Paper data; Strategy tester > a rule template > repaint check runs and reports;
   Forward tests > new shadow test on Paper starts and lists bars as they close.
6. **Journal**: close a Paper trade: the editor shows entry and exit screenshots; Trades tab shows the tilt card;
   Missed tab saves a missed setup and evaluates it; Weekly review shows this week.
7. **AI settings**: the morning brief section shows (do not turn it on yet, step 13b item 10); Analyses shows the
   Brier and proposal-outcome tables; the audit Verify button says the chain is intact.
PASS: all items as written. Close the app.

## 6e. Setup checklist, help and what-if (V-CHECKLIST, V-HELP, V-WHATIF; VERIFY-ON-PC 57-58)
Start the app. Junait clicks, you look and log. Nothing here changes a setting or sends an order.
1. **Checklist**: ☰ > Setup checklist (or Ctrl+K "checklist"). PASS: 10 items, each with a status chip and an English
   and a Bangla line; "MT5 terminal found" is OK for every MT5 account; the MT5 AI/MCP item matches
   `python -m tt_engine.doctor` (step 10b); BitLocker shows a state or "needs an administrator prompt"; the item
   buttons open ⚙ Settings at the right section and AI settings > Providers. **Send test** under Telegram only after
   his yes (it sends one message to his own chat): PASS the message arrives. "Done, don't show at start", reload:
   PASS it stays closed.
2. **Help**: the ? at the right of a panel's tab strip (Chart, Order, Positions, Journal, Strategy tester, Order flow,
   AI, Prop firm, Copier, Data manager). PASS: each opens its page with a Bangla summary on top; links between pages work.
3. **What-if** (after a few closed demo trades): Journal > What-if, Last 90 days, BE at 1R + TP 2R fixed, Run. PASS:
   the counts line says how many replayed; trades placed in MT5 itself show "no stop" until a fallback 1R in pips is
   typed; pick one trade and check on the M1 chart that the alternative exit (stop, target, break-even) really came
   first. "no data" only where the broker has no M1 bars (Data manager > Backfill fills them).
PASS: each item as written.

## 7. Packaged exe (V-PACKAGE)
```powershell
cd desktop; npm run dist; cd ..
Get-ChildItem desktop\release\*.exe
```
PASS: one portable exe exists. Start it: same checks as step 6 items 1 and 3 (Pine must work in the exe).
The exe uses this repo's `engine\.venv` (path written at build time); rebuild if the repo folder moves.

## 7b. Chart bench on his GPU (V-BENCH, optional)
`tests-ui/bench_chart.mjs` needs Playwright. 🛑 **STOP.** Ask: "Chart speed bench চালাব? এর জন্য একটা আলাদা scratch
folder-এ `npm i -D playwright` install করতে হবে। হ্যাঁ/না". Only after his yes, with the engine and `npm run dev` running,
follow README "Performance bench" (`$env:HEADED="1"`, `CHROME_PATH`, `TT_PORT`). PASS: p95 frame at most 16.7 ms at
10k bars and 33 ms at 100k. Log the printed JSON.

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

## 9b. Order-flow recorder, replay, backfill and other venues (V-OF-RECORD, V-OF-VENUES)
Public market data only, no keys, no orders (`docs/ORDERFLOW.md`). In the app, Order flow on Binance futures BTCUSDT:
1. **Record** for 5 minutes, **Stop**; **Replay…** lists the session; Replay plays it at 10x, seek works, Exit replay
   goes back to live. **Backfill…** one hour of BTCUSDT: a session appears and replays the footprint.
2. **Analytics** menu: switch on stacked imbalances and naked POCs: marks appear on the footprint.
3. **Multi-venue**: Binance, Bybit and OKX switches; each venue shows liquidity and a spot vs perp delta line.
   Bybit and OKX were never run against the live feeds before this.
PASS: each item works; log any venue that does not connect with the detail text (a regional block shows as HTTP 403/451).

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

## 10b. Block MT5's own AI trading path (V-MT5-AI) — required on every MT5 terminal
MetaTrader 5 now has a built-in AI Assistant and an internal MCP server whose tools can send, modify and close
orders with only a bearer token. Any local agent with that token (including you) could trade **around this
app's risk engine**. Never connect an agent to MT5's terminal MCP server.

🛑 **STOP.** Ask: "প্রতিটা MT5 terminal-এ (যেমন `C:\MT5\exness-demo-1`) Tools > Options > **MCP** tab-এ
"Enable internal server" untick করো (Endpoint list-এ কিছু চালু থাকলে সেগুলোও off), তারপর **AI Assistant** tab-এ
**Trading** = no trading (কখনো "execute" না), "Dangerous shell operations" off রাখো, OK চাপো, MT5 restart করো।
হলে জানাও।" Junait changes these himself; you do not click inside MT5.
Then, with every MT5 terminal **open**:
```powershell
powershell -File scripts\doctor.ps1
```
PASS: `mt5-mcp-server` is OK (nothing listens on 127.0.0.1:22346 / 22345 or on an MCP address found in the
terminal's config). A FAIL means the server is still on: ask Junait to check the MCP tab again.
When he has confirmed both tabs for every terminal, record it (doctor then shows `mt5-ai-trading` OK for 30 days,
and asks again when a terminal is added):
```powershell
cd engine; .venv\Scripts\python -m tt_engine.doctor --ack-mt5-ai; cd ..
```
Repeat after every MT5 update (an update may add or reset AI options). Log PASS with the date.

## 10c. Exness Trader API on a demo/trial key (V-EXNESS-API, optional)
Only if Junait wants the API path beside MT5. Rules: `docs/BROKER_APIS.md`.
🛑 **STOP.** Ask: "Exness Trader API test করতে চাও? Personal Area > API Management-এ নিজে একটা key বানাও:
scope Trading (প্রথমে Read-only অথবা demo/trial account-এর জন্য Full access), expiry date, allowed IP = PC-এর
public IP। তারপর app-এর ⚙ > Accounts > Connection "Exness Trader API"-তে Type demo, Environment demo, account number,
Gateway host, API key id আর private key নিজে টাইপ করো, Save করে app restart করো। হলে জানাও।"
Never see, copy or paste the key or the private key. Never tick "Allow live trading" or set Environment live.
Then check in the app (no orders yet): the account turns green, balance matches the Exness web terminal, symbols list,
XAUUSD chart loads, ticks move. Orders on it only inside step 11 with the same yes, on that demo/trial account:
0.01 lot with SL, modify SL, partial close, close, journal row (net, R), each matching the Exness web terminal.
PASS: all of that. Log what `docs/BROKER_APIS.md` "Verify on the PC" item 5 asks (WebSocket subprotocol, tick
message shape, commission sign, swap deals, real limits) without any key, login or account number.

## 10d. Local market-data store (V-DATASTORE)
🛑 **STOP.** Ask: "Backtest-এর history বাড়াতে MT5-এ Tools > Options > Charts > "Max bars in chart" বড় করবে (যেমন
Unlimited বা 5000000)? এতে MT5 বেশি RAM নেয়। নিজে বদলে MT5 restart করো।" Junait decides and changes it himself.
Then in the app: Data manager > Backfill XAUUSD M1 for the demo account. PASS: coverage shows the range, the quality
report lists gaps (weekends) and spikes, and a rule backtest on that range says it used the local store. Log the range
and the bar count. The first backfill stays capped by "Max bars in chart".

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
Also on the same demo, same yes (V-DEMO-FEATURES):
1. Order form with Fixed lots and SL in Money: the SL price hint and the margin / pip value line match MT5's own
   numbers for that symbol (gold: a $1 move is 10 pips). Log both.
2. One-click on the **demo** only: turn it on, one Buy with SL pips set, check the fill and SL in MT5, turn it off.
3. Close-all menu: open two minimum-lot positions, use "Close losing positions" (or "Close this symbol"), check that
   only the matching ones closed.
4. Loss-streak pause and symbol cooldown: ⚙ Settings > Risk rules for the demo account: "Pause after losses in a row"
   2, "Pause length" 15, "Same-symbol cooldown" 5, Save. After two losing minimum-lot trades (tight SL), the status
   bar shows "Paused after 2 losses until …" and the ticket refuses new orders with that reason; after one loss the
   symbol shows under "Cooldown". Then set all three back to what they were (0 = off) and Save. Log what you saw.
PASS: each item behaves as written. Never do any of this on a live or prop account.

Also on the same demo, same yes (V-MANAGE, V-OCO):
1. **Break-even and trailing:** one minimum-lot XAUUSD position with SL. Positions > Manage: Auto break-even (Trigger
   in pips small enough to reach, for example 30), Trailing stop Fixed pips 30. Save rules. When profit passes the
   trigger, the SL in MT5 moves to entry, then follows price, and only ever towards price. Check `engine.log` for
   any "invalid stops" (retcode 10016) loop: the manager keeps every new SL beyond the broker's stops level.
2. **ATR and swing:** repeat once with Mode ATR multiple and once with Swing low / high; the SL lands where the
   modal said and never widens.
3. **Partial take-profit:** a 0.02-lot position (so half is still a valid lot) with two TP ladder levels by price:
   the first near the current price, 50%, the second further away, 50%. When the first hits, half the volume closes
   and the **position ticket stays the same** in MT5 and in Positions (log both tickets). Restart the app before the
   second level: the rules are still there and the first level is not closed again.
4. **OCO around news:** before a high-impact event (or any time, with stops close to price), a buy stop above and a
   sell stop below, minimum lot with SL, Link as OCO. When one fills, the other is gone from MT5 within a second or
   two. Log the times.
PASS: each item as written, no rejection loop in `engine.log`. Stop managing and close everything on the demo after.

Also on the same demo, same yes (V-HOTKEYS, V-JOURNAL-SHOTS, V-EXPOSURE):
1. **Hotkeys**: bind Buy, Sell, Flatten, Break-even, Cancel pendings, Reverse; arm the **demo** account only. Each key
   does what it says in MT5 (minimum lot, SL from the one-click settings). Reload: disarmed. Never on live/prop.
2. **Click-to-place** on the demo: one buy limit and one sell stop by click, risk preview shown, both appear in MT5
   with SL; cancel them after.
3. **Journal screenshots** with real MT5 fills: the closed demo trades show entry and exit pictures; exit efficiency and
   *Replay on chart* match MT5 History.
4. **Trades per day near midnight**: ⚙ > Risk rules (demo) > Exposure guard "Max trades per day" 1. One trade before the
   broker's midnight (Exness server time is UTC+0, so 06:00 Dhaka), then one after: the second is allowed because the
   count follows the MT5 server day, not the PC's day. Set it back to 0.
5. **Symbol suffixes**: on an account whose symbols have a suffix (`XAUUSDm`), set a small "Max net risk per currency, %"
   and check that the refusal names XAU or USD (the suffix is understood); `GET /exposure/<account>` lists the order
   under metals. Set it back to 0.
PASS: each item as written. Close everything on the demo after.

Also on the same demo, same yes (V-BRACKETS, V-PENDING-MOVE; VERIFY-ON-PC 55-56):
1. **Bracket template**: Order form > Bracket > + : name "Test", SL 30 pips, targets 1R 50% and 2R 50%, Break-even at
   1R, Save. With it picked, buy the minimum lot (0.02 so half is a valid lot) on XAUUSD. PASS: the SL in MT5 is 30
   pips away, the TP is at 2R, Positions shows the Managed badge "Break-even at 1R · 2 take-profits"; at 1R half
   closes once (MT5 History), the SL moves to entry; a restart before 2R does not close the first half again.
2. **Move a pending order**: a buy limit with SL/TP a little below the market. On the chart drag its dotted entry line
   lower; the confirm shows the new SL/TP and risk; press Escape: PASS nothing changes in MT5. Drag again, Confirm:
   PASS: MT5 shows the **same ticket** at the new price, SL/TP moved by the same amount, expiry unchanged; `engine.log`
   has no retcode loop. Drag it above the ask: PASS the confirm refuses ("would fill at once"). Cancel the order after.
   If he uses the Exness Trader API account too, repeat item 2 there (`PATCH` order price).
PASS: each item as written. Never on a live or prop account.

**Empty reads (V-MT5-EMPTY)**: on a demo account with no positions and no pending orders, `GET /positions` and `GET /orders` answer empty lists, not a broker error (the engine now treats a failed MT5 read as an error, never as flat). PASS: empty lists, no error. FAIL: tell him and stop trading tests.

**Copier (V-COPIER)** 🛑 **STOP.** Ask: "Trade copier test করব? দুটো Exness demo account লাগবে (একটা master, একটা
follower), দুটোই app-এ যোগ করা। শুধু demo, minimum lot, প্রতিটায় SL। হ্যাঁ/না". Only after his yes: Copier panel, master =
demo 1, follower = demo 2 (risk % 0.5 or multiplier 1, symbol map if the suffixes differ), turn it on. On the master:
open a minimum-lot position with SL, then (0.02 lot) a partial close, tighten the SL, widen the SL, close. Restart the
app once in between. PASS: the follower gets one copy (comment tag `cp-…`), the partial closes the same share, the
tighter SL follows, the wider SL follows only if the follower's risk rules allow it, the close follows, and no second
copy appears after the restart. Turn the copier off after. Never with a live or prop account.

## 12. Day boundary (V-DAYSTART)
On the next trading day after step 11, open the app: the daily-loss meter must start from the day's opening
balance (compare with MT5's History for that day). Log both numbers.

## 12b. Prop guard against the firm's dashboard (V-PROP-GUARD) and weekend start (V-WEEKEND)
Look only: no orders, no settings changes on the prop account.
🛑 **STOP.** Ask: "তোমার prop account-এর firm-এর day reset কখন (time zone আর hour)? ⚙ > Accounts-এ prop settings-এ
reset time zone, summer time আর hour নিজে ঠিক করে দাও। firm-এর day change-এর পর firm-এর dashboard খুলে daily
loss floor আর max loss floor দেখাবে?"
1. After the firm's day change, compare the guard bar (or `GET /accounts` field `guard`) with the firm's dashboard:
   day-start balance/equity, daily floor and max-loss floor. The reset happens at the firm's hour, not the
   broker's. Log both sets of numbers as percentages of the limit only (no amounts, no login).
2. Junait knows the guard is on by default for prop accounts: at 60% of a limit one warning, at the buffer (80%)
   it closes everything and locks until the firm's day rolls. Tell him this in one line; he decides whether the
   buffer suits that firm. You change nothing.
3. **Weekend start** (any demo account): start the app on a Saturday or Sunday. `GET /accounts` shows
   `day_start_provisional: true` for that account. After the market opens on Monday it turns false and the
   daily-loss meter's start matches MT5 History for the day. Log both.
PASS: numbers match the dashboard (within rounding); provisional start corrected.

## 12c. Prop presets and tracker (V-PROP-PRESETS, look only)
🛑 **STOP.** Ask: "Prop firm panel-এর preset গুলো (FTMO, FundedNext, The5ers, FundingPips, E8) 2026-12-22-এ firm-এর
নিজের page থেকে নেওয়া। তোমার firm-এর preset-টা ব্যবহার করার আগে সেই page খুলে মিলিয়ে দেখবে? preset শুধু form ভরায়,
Save তুমি নিজে করবে।" Then, with his prop account: the Tracker tab's target, days, best-day share and loss levels
match the firm's dashboard. Log only percentages and counts (no amounts, no login). You change nothing.

## 13. Statement import (V-IMPORT)
🛑 **STOP.** Ask: "MT5-এর History tab-এ right-click > Report > HTML দিয়ে একটা account-এর report save করবে?
তারপর app-এর Journal > Import statement দিয়ে নিজে file-টা দাও (label দাও, যেমন `exness-old`)। হলে জানাও।"
Do not open, copy or paste the report yourself; it holds his account details.
PASS: Journal shows a new source `import:<label>` with the same number of closed trades as the report's Positions
section; Calendar shows daily P&L for those days; Breakdown shows rows by symbol and weekday; importing the same file
again adds nothing. Log the trade count only (no login, no account number, no amounts).
Also check Playbooks: add a playbook with two rules, tick one rule on one trade, reopen it: the tick is saved.

## 13b. Restart safety and backups (V-RESTART, V-BACKUP)
On the Exness **demo** only, after step 11 and with Junait's same yes:
1. **Start-up report:** open one minimum-lot demo position **with** a stop loss from the app. Close the app. In MT5
   (Junait, demo only) open one more minimum-lot position **without** a stop loss. Start the app. Within a few
   seconds a toast "position without stop loss: … alert" appears and the bell shows it under Risk. Check
   `GET /reliability/startup_report` through the app's engine (or `engine.log`, line "start-up reconciliation"):
   the MT5-opened position is under `positions_without_sl` and `opened_outside_app`. Junait then sets an SL in
   MT5 or closes it. PASS: alarm shown, report correct.
2. **Single instance:** with the app open, start it again (`scripts\start.ps1` or the exe). PASS: no second
   window or engine; the open window comes to the front.
3. **Renderer crash:** open Task Manager > Details, add the "Command line" column, and end one
   `Trading Terminal.exe` (or `electron.exe` in dev) process whose command line has `--type=renderer`.
   PASS: the window reloads by itself within a second, positions still show, and `desktop.log` has a
   "renderer gone … reloading" line (`%APPDATA%\Trading Terminal\` for the exe, `%APPDATA%\trading-terminal\`
   in dev). Skip if Junait prefers.
4. **Window state:** move and resize the window, close the app, start it again. PASS: same place and size.
5. **Keep-awake:** with a demo position open, Junait runs `powercfg /requests` in an admin PowerShell: the
   engine's python process is listed under SYSTEM. After the position closes it is gone within a second.
   PASS: both (SKIPPED if he does not want to open an admin shell).
6. **Backups:**
   ```powershell
   cd engine
   .venv\Scripts\python -m tt_engine.backup now
   .venv\Scripts\python -m tt_engine.backup list
   cd ..
   ```
   PASS: a folder `%LOCALAPPDATA%\TradingTerminal\backups\YYYY-MM-DD_HHMM` with `terminal.db`, `settings.json`,
   `manifest.json`, `"ok": true, "integrity": "ok"`. The app makes one nightly (after 03:00, or at the next start
   when the PC was off) and keeps 14. Before an update run `... -m tt_engine.backup now --reason pre-update`.
7. **Restore test** (🛑 ask: "backup থেকে restore test করব? আগের অবস্থাটা আলাদা pre-restore backup হিসেবে থাকবে।
   হ্যাঁ/না"). Only after his yes: close the app, then
   ```powershell
   cd engine; .venv\Scripts\python -m tt_engine.backup restore <name from list> --confirm RESTORE; cd ..
   ```
   Start the app. PASS: the journal shows the trades as of that backup, and `backup list` shows a new
   `pre-restore` entry. If anything looks wrong, restore that `pre-restore` entry the same way.
8. **Log rotation:** `engine.log` never grows past 10 MB; old parts are `engine.log.1` … `engine.log.5`.
9. **Away alerts (V-NOTIFY):** 🛑 ask: "Telegram-এ account alert চাও? bot token ⚙-এ নিজে দাও (price alert-এর
   একই token), আর ⚙ > Notifications-এ তোমার chat id নিজে টাইপ করো, Save করো। হলে জানাও।" Then, on the demo:
   the no-SL position from item 1 sends one Telegram message (not one per refresh); Junait closes the demo MT5
   terminal for more than a minute: one "disconnected" message, then "connection is back" after he starts it.
   PASS: each message arrives once. SKIPPED if he does not want Telegram.
10. **Morning brief (V-BRIEF):** 🛑 ask: "প্রতিদিন সকালে AI morning brief চাও? AI settings-এ সময়, দিন, watchlist আর
   provider নিজে ঠিক করো (প্রতিবার provider-এ সামান্য খরচ হয়)। Telegram-এ পেতে item 9-এর chat id লাগবে।" The brief
   runs only inside the engine process the app starts, so the app must be running at that time (a run missed by up
   to 3 hours happens at the next start). PASS: at the set time a brief appears in AI settings history and the bell,
   and on Telegram if the chat id is set; it holds no orders, alerts or notes. SKIPPED if he does not want it.
11. **Tray keep-alive (V-TRAY; VERIFY-ON-PC 53):** with one minimum-lot demo position open (his yes from step 11),
   close the window (X). PASS: a tray icon stays, a one-time balloon "Trading Terminal is still running" shows, the
   engine's `python.exe` is still in Task Manager and `engine.log` keeps logging. Click the tray icon, then start the
   app again: PASS: the same window comes back, no second engine. Right-click the tray icon > Quit: PASS: a dialog
   "Quit with 1 open position?" lists it; press Cancel: the app and engine stay. Quit again and confirm: PASS: within
   15 s `python.exe` is gone, `desktop.log` has "engine stopped (graceful)" (not "killing it") and `engine.log`
   "shutdown requested by the desktop app"; the demo position is still in MT5 with its SL. Start the app again.
12. **Accounts without restart (V-ACCOUNTS-LIVE; VERIFY-ON-PC 54):** on the Exness **demo** only. In ⚙ > Accounts
   press Edit on the demo account, change nothing, type the password again (Junait types it) and Save and apply:
   PASS: its status goes Reconnecting… then Connected, the other accounts stay Connected. Junait adds a second demo
   terminal as a new account with Save and connect: PASS: Connecting… then Connected without restarting the app, and
   it shows in the top bar. With a demo position on it, Disable: PASS: the app lists the position and waits; Disable
   anyway: the account leaves the top bar, the position stays in MT5 with its SL. Enable: PASS: Connected again and
   the position shows. A wrong terminal path: PASS: "Error: …" with the reason, no crash.

**Windows settings (tell Junait, he decides):** Settings > Windows Update > Advanced options > Active hours
(set his trading hours so Windows does not restart then); Settings > System > Power: "When plugged in, put my
device to sleep after" = Never if he leaves positions open while away. The app only blocks *automatic* sleep
while positions are open; a manual sleep, a closed laptop lid or an update restart still stops the engine, and
every position keeps its broker-side stop loss for that reason.

## 14. Optional modules (each needs Junait)
| ID | 🛑 Ask Junait | Then check |
| --- | --- | --- |
| V-AI | "কোন AI ব্যবহার করবে? AI settings > Providers-এ card বেছে Add করো; key লাগলে নিজে paste করো (Ollama হলে install করব?)" | AI panel: ask "XAUUSD H1 bias?"; an answer with levels appears, the cost per answer shows, no number is marked unverified (or the mark shows on one that is), and no order is sent. Then AI settings > Evals: run the live cases on that provider (it costs a little; say so first) and log the pass count. Deep: press Deep, ask once; the cost estimate shows before it runs; Junait decides whether to run it |
| V-AI-OLLAMA | only if he wants embeddings or a free fallback: "Ollama install করব? তারপর `ollama pull nomic-embed-text`?" | AI settings > Knowledge: turn on the embedding model; a search finds a starter document by meaning. Instructions: Ollama is last in the fallback chain |
| V-CLI | only for a subscription he wants: "Claude Code / Codex / Gemini CLI / Copilot CLI / Antigravity CLI install করব? তারপর terminal-এ নিজে একবার login করো: `claude` / `codex login` / `gemini` / `copilot` + `/login` / `agy login`" | section 14b below |
| V-TELEGRAM | "Telegram bot token ⚙-এ নিজে দাও, আর তোমার chat id বলো" | create a price alert with Telegram delivery near the current price; the message arrives |
| V-RITHMIC | "Rithmic login আছে? ⚙ > Rithmic-এ নিজে দাও। `async_rithmic` install করব?" | follow docs/RITHMIC.md "First run" |
| V-REMOTE | "phone থেকে app চালাতে চাও? Tailscale install করব (PC), আর তুমি phone-এ Tailscale install করে একই account-এ login করবে?" | follow `docs/REMOTE.md` (Junait sets up the authenticator and approves the phone himself) |

## 14b. AI providers (V-AI-PROVIDERS; VERIFY-ON-PC 44-51)
Every step that types a key or logs in is Junait's. You only open screens, press Test connection and log what it says.
1. 🛑 Ask which AI he wants (subscription, API key, local). For a CLI: ask before installing it (system-wide). The
   official commands are on each card (Claude Code: `irm https://claude.ai/install.ps1 | iex` or
   `winget install Anthropic.ClaudeCode`; Codex: `npm install -g @openai/codex`; Gemini CLI:
   `npm install -g @google/gemini-cli`; Copilot: `winget install GitHub.Copilot`; Antigravity CLI:
   `irm https://antigravity.google/cli/install.ps1 | iex`, which puts `agy.exe` in `%LOCALAPPDATA%\agy\bin`).
2. 🛑 Junait opens a terminal and logs in himself once: `claude` (choose his Pro/Max login, not an API key),
   `codex login` (Sign in with ChatGPT), `gemini` (Sign in with Google), `copilot` then `/login`, `agy login` (Google
   account; `agy login --status` exits 0 when signed in). Do not watch for or copy any code or token. Restart the app
   so it sees the new PATH. Before Antigravity: Junait reads its card's "Read Google's terms" note himself (headless
   use is allowed; a raw model proxy for another agent loop is not; Google may keep and review what is sent).
3. AI panel > AI settings > Providers. PASS: the card says "CLI found on this PC" (or "Server is running" for Ollama).
4. Junait presses Add on the card (for an API: he pastes the key himself in the password field). Press Test
   connection. PASS: "Connected". FAIL: log the Bangla/English reason and the grey detail line; the reason says what
   to do (not installed, not logged in, bad key, model not found, server down, rate limit).
5. Check `%LOCALAPPDATA%\TradingTerminal\settings.json` (read only): the entry has `"key_ref": "ai:<id>"` and no key.
6. Fallback: with his yes, put two providers in the fallback order, stop the first one (quit Ollama, or use a provider
   whose CLI is logged out), ask in the AI panel: PASS when the reply says which provider answered instead.
7. FreeLLMAPI (only if Junait wants it, after he reads the card's warning: prompts go to third-party free providers).
   🛑 Ask before installing: he installs the FreeLLMAPI app from the Microsoft Store himself (or Docker, port 3001),
   opens its dashboard from the tray, adds his own free provider keys and copies the unified key (`freellmapi-…`).
   PASS: the card says "Running on port 31415" (3001 for Docker). Junait pastes the key in the card's password field
   and presses Add. Press Test connection. PASS: "Connected" and the line names the model that answered (for example
   "Served by groq/..."). FAIL: log the reason (not running, key refused, every free provider at its limit).
8. Antigravity CLI (only if Junait wants it): after step 2, PASS: the card says "CLI found on this PC"; Add; Test
   connection. PASS: "Connected". FAIL: log the reason; "not logged in" means `agy login`; a run that says WAITING
   means `agy` needs its first-run answers in a terminal (Junait does that himself).
Log 44-51 of VERIFY-ON-PC with what you saw (50 is step 7, 51 is step 8).

## 15. CI on GitHub (V-CI)
After the first push of a fix branch (see "Fix loop"), open the repo's Actions tab: the `CI` workflow ran on
`windows-latest` and `ubuntu-latest`, both `test` jobs green; the audit job is a report only. Log the run's result.
🛑 Branch protection for `main` (require the `test` checks) is Junait's GitHub setting: tell him where it is
(Settings > Branches > Add rule > main > Require status checks) and let him decide. You do not change repo settings.

## 16. Update script (V-UPDATE)
🛑 **STOP.** Ask: "Update script (`scripts\update.ps1`) একবার test করব? এটা app বন্ধ করে, backup নেয়, নতুন code আনে,
test চালায়, fail হলে আগের commit-এ ফেরে। কোনো position বা pending order খোলা থাকলে চলবে না। হ্যাঁ/না". Only after his
yes, on a clean checkout (`git status` shows nothing) with no positions or pending orders on any account:
```powershell
powershell -ExecutionPolicy Bypass -File scripts\update.ps1
```
There is no dry-run switch: this is a real update to `origin/main`. PASS: exit code 0, a `pre-update` backup in
`backup list`, tests passed, `runtime\update-last.json` names the previous commit. This .ps1 was never run before
(no PowerShell in the build container): log any error word for word and fix it under "Fix loop".

## Fix loop
1. Read the error, find the cause (`engine/tt_engine/...` for the engine, `desktop/src/...` for the UI,
   `%LOCALAPPDATA%\TradingTerminal\engine.log` for runtime errors).
2. Fix it in this repo. Add or extend a test that fails without the fix.
3. Run `cd engine; .venv\Scripts\python -m pytest -q` and `cd desktop; npm test; npm run typecheck`.
4. Re-run the failed check, log the new result with the fix's commit.
5. Commit on a branch `pc-fixes` with a message that says what failed and why, push it, and tell Junait
   in one line. Do not push to `main` unless he says so.

## When everything required has passed
Required: V-INSTALL, V-DOCTOR, V-KEYRING, V-APP-DEV, V-APP-FEATURES, V-APP-NIGHT, V-PACKAGE, V-FEEDS, V-OF-BINANCE,
V-MT5-CONNECT, V-MT5-AI, V-ORDERS, V-DEMO-FEATURES, V-MANAGE, V-OCO, V-LATENCY, V-RESTART, V-BACKUP, V-CI,
V-APP-DEC22, V-OF-RECORD, V-OF-VENUES, V-DATASTORE, V-HOTKEYS, V-JOURNAL-SHOTS, V-EXPOSURE, V-BRACKETS, V-PENDING-MOVE
(V-DAYSTART the next day, V-WEEKEND on the next weekend). When Junait provides what they need: V-IMPORT, V-PROP-GUARD,
V-NOTIFY, V-EXNESS-API, V-MT5-EMPTY, V-COPIER, V-PROP-PRESETS, V-BRIEF, V-UPDATE, V-BENCH. Update `STATUS.md` > VERIFY-ON-PC with PASS and the date for each, push,
and give Junait a short summary in Bangla: what passed, what failed and what you fixed, what still waits on him.
