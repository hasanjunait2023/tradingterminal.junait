# STATUS: Trading Terminal

Updated 2026-12-21 14:15 UTC. Repo: github.com/hasanjunait2023/tradingterminal.junait (private). PRD: Claude Doc "Trading Terminal PRD". Parity tracker: `PARITY.md` (281 of 296 items present, 9 partial, 6 impossible without paid/closed data).

## Phase 1: done in this container
| Area | What works | Verified how |
| --- | --- | --- |
| Risk engine | 1%/trade, 5% daily, 20% max DD, 3% total open risk, SL required, worst-case checks (every SL hit), prop daily/max loss (static/trailing, buffer), news lock, kill switch, locks, day roll, day-start rebuilt from deal history, stale-price guard (30 s) | 49 pytest tests |
| Orders | market/limit/stop/stop-limit, SL/TP, modify (any added risk re-checked like a new order), partial close, close all, break-even, group orders per-account sizing, idempotent `client_order_id`, unknown outcome reconciled by broker comment and blocks new orders until resolved | pytest + browser test |
| Accounts | one worker process per account (MT5 needs it), watchdog restart, simulator paper account | child-process test |
| MT5 adapter | initialize (portable, login), symbols, ticks, positions, orders, deals, bars, filling-mode fallback, server-time offset | fake MetaTrader5 module tests |
| Journal | deals -> trades, net, R multiple, MAE/MFE from M1 bars, notes/setup/rating, stats (win rate, PF, avg R, max DD) | pytest + UI |
| AI | providers: OpenAI-compatible (OpenAI, OpenRouter, Ollama, Gemini, own proxy), Anthropic, CLI subscription (`claude -p`, sandboxed); tools: account, quotes, bars, analysis (structure/BOS/CHoCH, S/R, FVG, sessions, liquidity, ATR), chart draw/set/clear/screenshot, Pine indicator run, propose_trade, journal; audit log, monthly budget cap; no order tool; chat bound to one account | pytest + browser test with mock LLM |
| UI | Vela workspace chart (70+ indicators, 79 drawing tools, replay, multi-chart), engine data provider with live candles, order ticket with live risk preview, positions (close/part/BE/cancel), SL/TP lines on chart (drag to move), journal, AI chat + proposal cards, watchlist, settings (MT5 accounts, AI keys -> Windows Credential Manager), 3 workspaces (Chart/Market/Quant) with saved layouts, Ctrl+K command bar, kill switch, new window per monitor, phone layout + PWA manifest | headless Chrome tests (`tests-ui/`) |

## Phase 2: research, parity and order flow (done here)
| Area | What works | Verified how |
| --- | --- | --- |
| Parity | 39 native indicators, 9 chart types (Renko, Kagi, P&F, line break, range, hollow, volume candles, HLC area, high-low), 19 drawing tools added on top of Vela | 23 unit tests + headless Chrome, no errors |
| Alerts | price/indicator/drawing/custom JSON conditions, on tick or bar close, once/once per bar/every time, expiry; in-app toast + sound, Telegram (token in Credential Manager), https webhook | pytest + browser test |
| Backtester | JSON rule strategies, next-bar-open fills, 1-minute bar magnifier for SL/TP order, 1% risk sizing like the live ticket, spread and commission, metrics + equity + trades; Pine v5/v6 strategies run on the chart (PineTS in a worker) | pytest + browser test |
| Market | screener with technical rating, ForexFactory calendar feeding the news lock, RSS news, currency strength + pair heatmap | parser tests; live feeds VERIFY-ON-PC |
| Order flow | Binance spot/USD-M futures public streams (free), documented diff-depth sync with gap resync, footprint bid x ask with diagonal imbalances and POC, depth heatmap with trade bubbles, DOM ladder with traded volume, delta, CVD, simulator source; "Order flow" workspace | 7 pytest + 3 unit tests + browser test (worst frame 17 ms) |
| Workspaces | Chart, Market (Bloomberg-style), Quant, Order flow | browser tests |
| Rithmic | CME futures order flow through async_rithmic (market data only), settings + Credential Manager password | parsing tests; live login VERIFY-ON-PC |
| Remote + PWA | gateway on 127.0.0.1 for Tailscale Serve: TOTP sign-in with replay and rate limits, new devices approved on the PC, HttpOnly/SameSite cookies, origin checks, settings/secrets never writable remotely, trading off unless allowed, kill switch always; service worker app shell | 5 pytest + phone-size browser test (login, approve, app loads, order refused) |
| More parity | seconds (5S) and tick (100T) charts from MT5 tick history, indicator on indicator, crypto derivatives panel (funding, OI, long/short, taker ratio, basis), liquidations on the heatmap, TPO market profile | 85 pytest + 28 unit tests + browser tests |
| PC tools | `tt_engine.verify` (read-only checks), `tt_engine.bench` (demo-only latency), agent runbook for any coding agent (AGENTS.md, docs/PC_SETUP_AGENT.md) | pytest + simulator runs |

## Measured here (simulator, headless Chrome with software GL)
- Order API round trip (risk check + send + refresh): 3-5 ms. Chart first paint after load: 0.7-0.9 s. Idle frame rate 55-58 fps on software rendering (a real GPU will be higher).
- Not yet measured: 100k-bar pan/zoom fps on his GPU, tick-to-paint on MT5, click-to-terminal on MT5.

## VERIFY-ON-PC (needs Windows, MT5 or Junait's accounts)
1. MT5 connect with portable terminal, login, and the server-time offset (Exness UTC+0; prop firms often UTC+2/+3).
2. Order send/modify/close on an Exness demo: filling modes, deviation, retcodes, comment = client id.
3. 100 demo orders to measure real latency (UI -> engine -> terminal -> broker).
4. Windows Credential Manager storing MT5 passwords and AI keys (keyring).
5. Electron packaging (`npm run dist`) and the engine start from the app.
6. `claude -p --tools ""` flag on his installed Claude Code version (CLI provider).
7. Day-start rebuild from deals at the broker's day boundary.
8. Live Binance order flow (blocked from this build container): `python -m tt_engine.verify orderflow`.
9. Calendar and news feeds (also blocked here): `python -m tt_engine.verify feeds`.
10. Packaged exe on Windows (`npm run dist`). The app:// loading, engine start and Pine worker were checked here in Electron on Linux.
11. Rithmic live data with his login (docs/RITHMIC.md).
12. Remote access through Tailscale from his phone (docs/REMOTE.md).
The agent runbook with exact commands and PASS checks for all of these: `docs/PC_SETUP_AGENT.md`.

## Review pass (fresh-context subagent, 15 findings)
Fixed: pending-order SL widening bypassed risk (1); SL widening ignored daily/DD/prop/lock (2); unknown send result could duplicate (3, comment + reconcile + block); AI could pick another account and the card hid it (4); 1%-exact market orders refused after one tick (5, `max_volume`); ticket could send a stale lot (6); stale tick sizing (7); group order abort (8); CLI provider unrestricted (9); MT5 pending filling fallback and stop-limit modify, "keep" semantics for SL/TP (10); day start mid-day (12); double accept marked failed (13); chart lines after account switch + duplicate AI drawings across windows (14); orders without SL never allowed (15).
Open: (11) server-offset re-detection after a weekend start and instrument `tick_value` refresh for crosses and non-USD accounts (do in the MT5 phase).
Known: the simulator resets its balance on restart while the stored peak equity stays, so the DD meter can show a little used on the paper account.

## Review pass 2 (fresh-context subagent, 8 findings, all fixed)
Binance spot sync dropped u == lastUpdateId too late and resynced without backoff (1); the latency bench could trade a prop challenge on a demo server: now needs the exact configured login and server, re-checked before every order (2); a remote device could release the kill switch (3); the Rithmic settings route could send another stored secret to any host: password ref fixed, rithmic.com only, MT5 refs fixed (4); device approval now expires after 10 minutes and uses a non-blocking banner (5); with remote.host set only that name and origin are accepted (6); static path check uses is_relative_to (7); a signed-out phone goes to the login page instead of reconnecting (8).

## Next
1. Phase 2 (MT5 on his PC): run the setup guide, connect an Exness demo, run the VERIFY-ON-PC list, fix finding 11.
2. Done: Rithmic connector (market data only), settings, `verify`/`bench` tools, packaging config, agent runbook.
3. Done: remote access + PWA (docs/REMOTE.md).
4. Seconds/tick timeframes on the main chart, packaging config, final review pass.
