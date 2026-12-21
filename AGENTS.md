# AGENTS.md: Trading Terminal

For any coding agent (Codex, Claude Code, Cursor, Gemini CLI, Copilot, Aider, or a person). Plain
PowerShell commands only; nothing here needs a specific tool.

Junait's personal Windows trading terminal: Electron + React + Vela charts (`desktop/`) and a Python
engine (`engine/`) that talks to MetaTrader 5 (one portable terminal per account), runs the risk engine,
journal, alerts, backtests, AI agent and order flow. Talk to Junait in Bangla with English technical terms.

## If Junait asks you to install, set up, run or verify this on his PC (start here)
Follow `docs/PC_SETUP_AGENT.md` step by step and log results in `docs/VERIFY_LOG.md`. That runbook marks
the points where you stop and ask him (🛑). Its rules section overrides anything else.

## Hard rules (always)
- Never ask for, type, print, log or commit passwords, API keys or tokens. Junait types secrets in the app's
  ⚙ Settings; they live in Windows Credential Manager.
- Never place, modify or close orders on live or prop accounts. Demo/Paper order tests only with his yes in
  that session. The AI in the app proposes trades; Junait confirms. Never add an order tool to the AI.
- Never turn on one-click trading or its "Allow one-click on this LIVE (or PROP) account" switch (never type LIVE or PROP into its confirm box), and never click the one-click
  Buy/Sell strip, except on Paper or an Exness demo after his yes. Live one-click is his own choice and test.
- Never raise the risk ceilings (1%/trade, 5% daily, 20% max DD) or weaken a risk check to pass a test.
- Never turn off the prop live equity guard (`live_guard`, on by default for prop accounts) or loosen its fractions,
  and never set trade-management rules, OCO links or default rules on a live or prop account.
- Exness Trader API: Junait creates the key and types the key id and private key in ⚙ himself; never tick
  "Allow live trading" or set Environment live. Restoring a backup needs his yes in that session.
- Ask before system-wide installs and before adding dependencies. Don't touch his other repos or MT5 installs.

## Folder rules
`engine/AGENTS.md` and `desktop/AGENTS.md` hold the rules for code in those folders. Read the one for the folder you change.

## Layout
- `engine/tt_engine/`: `server.py` (HTTP + WebSocket, token auth, 127.0.0.1 only), `engine.py`, `risk.py`,
  `brokers/` (mt5, sim, worker processes), `journal.py`, `alerts.py`, `backtest.py`, `conditions.py`,
  `market.py`, `orderflow/` (Binance, Rithmic, simulator), `ai/`, `doctor.py`, `verify.py`, `bench.py`,
  `technicals.py` (ratings, pivots), `planner.py` (calculator, pip rule), `optimize.py` (sweep, walk-forward),
  `montecarlo.py`, `statement.py` (MT5 History report import), `trade_manager.py` (break-even, trailing, TP ladder,
  OCO), `backup.py`, `reliability.py` (start-up report, no-SL alarm), `keepawake.py`, `brokers/exness_api.py`
  (Exness Trader API, `docs/BROKER_APIS.md`), `ai/` (agent, providers, tools, knowledge, skills, memory, grounding,
  pending confirm cards, deep analysis, evals).
- `desktop/`: `electron/main.cjs` (starts the engine, serves the UI at app://local), `src/panels/`
  (incl. `OrderTicket.tsx`, `OneClick.tsx`, `Positions.tsx`, `AppChrome.tsx` status bar/bell/menu, `Technicals.tsx`,
  `Calculator.tsx`, `ManagePosition.tsx`, `AISettings.tsx`; pure rules in `tradeRules.ts` and `manageRules.ts`), `src/orderflow/`, `src/plugins/` (indicators incl. `indicators/trader.ts`, chart types, drawings
  added to Vela), `src/lib/pineLibrary.ts` + `pineStrategies.ts` (28 Pine templates), `test/`.
- `tests-ui/`: headless Chrome tests (`ui_reference.mjs` for the order form, one-click, positions, status bar,
  Technicals, Calculator, Pine templates and trader indicators; `ui_tester.mjs` for backtest, Monte Carlo, sweep;
  `ui_ai.mjs` and `ui_ai_settings.mjs` for the AI chat and settings with a mock model; `ui_manage.mjs` for the
  trade manager, guard bar, Notifications, Backups and start-up report).
- `.github/workflows/ci.yml`: CI on Windows and Linux (tests, type check, build, audits as reports).
- `scripts/*.ps1`: setup, start, doctor, new MT5 terminal copy. `STATUS.md`: what is done and what to verify.
  `PARITY.md`: TradingView feature parity checklist.

## Commands
```powershell
cd engine; .venv\Scripts\python -m pytest -q          # engine tests (288)
cd desktop; npm test; npm run typecheck; npm run build # UI tests (45), types, bundle
cd desktop; npm run pine-worker                         # rebuild public/pine-worker.js if the app says it is missing
powershell -File scripts\start.ps1                      # run the app (Paper account)
powershell -File scripts\doctor.ps1                     # health check
cd engine; .venv\Scripts\python -m tt_engine.backup list   # backups (now / restore <name> --confirm RESTORE)
```

## New features to check on the PC (2026-12-21 evening)
`docs/PC_SETUP_AGENT.md` holds the commands and PASS checks: step 6b (V-APP-FEATURES, Paper) for the Technicals
workspace, Calculator, order form units, one-click, Positions bulk close menu, status bar and bell, rule backtest with
Monte Carlo and a sweep, Pine templates and trader indicators; step 11 (V-DEMO-FEATURES, Exness demo, after his yes)
for margin/pip value against MT5, one-click on the demo, the close-all filters and the loss-streak pause / symbol
cooldown; step 13 (V-IMPORT) for the MT5 History report import, which Junait does himself.

## New features to check on the PC (2026-12-21 night)
`docs/PC_SETUP_AGENT.md`: step 3 (re-run setup: new engine packages `cryptography`, `websockets`); step 6c
(V-APP-NIGHT, Paper) for the Manage modal, OCO link, guard bar, Notifications and Backups sections and the AI settings
with the offline evals; step 10c (V-EXNESS-API, 🛑 Junait creates the demo/trial key and types it himself); step 11
(V-MANAGE, V-OCO, demo after his yes: break-even and trailing within the stops level, partial take-profit keeps the
ticket, OCO cancels the twin); step 12b (V-PROP-GUARD, look only, 🛑 Junait sets the firm's reset time and compares
with the firm's dashboard; V-WEEKEND); step 13b items 9 (V-NOTIFY, 🛑 Junait types the Telegram token and chat id)
and 7 (restore, 🛑 his yes); step 14 (V-AI live evals and Deep, V-AI-OLLAMA); step 15 (V-CI, branch protection is
his setting).

## Conventions
- Every fix gets a test. Keep the engine read-only where it says so (order flow, verify, doctor).
- UI changes must stay smooth: no React state per tick; canvas/raf redraws only when data changed.
- Commit on a branch (`pc-fixes`) unless Junait says to push to main.
