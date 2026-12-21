# STATUS: Trading Terminal

Updated 2026-12-21 13:35 UTC. PRD: Claude Doc "Trading Terminal PRD". Parity tracker: `PARITY.md`.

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

## Review pass (fresh-context subagent, 15 findings)
Fixed: pending-order SL widening bypassed risk (1); SL widening ignored daily/DD/prop/lock (2); unknown send result could duplicate (3, comment + reconcile + block); AI could pick another account and the card hid it (4); 1%-exact market orders refused after one tick (5, `max_volume`); ticket could send a stale lot (6); stale tick sizing (7); group order abort (8); CLI provider unrestricted (9); MT5 pending filling fallback and stop-limit modify, "keep" semantics for SL/TP (10); day start mid-day (12); double accept marked failed (13); chart lines after account switch + duplicate AI drawings across windows (14); orders without SL never allowed (15).
Open: (11) server-offset re-detection after a weekend start and instrument `tick_value` refresh for crosses and non-USD accounts (do in the MT5 phase).
Known: the simulator resets its balance on restart while the stored peak equity stays, so the DD meter can show a little used on the paper account.

## Next
1. Phase 2 (MT5 on his PC): run the setup guide, connect an Exness demo, run the VERIFY-ON-PC list, fix finding 11.
2. Parity build-out: native indicators and chart types marked 🔧 in PARITY.md, alerts, Pine editor and strategy tester.
3. Remote access + PWA: engine serves the web UI behind a separate gateway (passkey/TOTP, device approval) reached through Tailscale.
4. Order flow module (crypto exchanges free, then Rithmic).
