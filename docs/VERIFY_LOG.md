# Verify log

Filled in on Junait's PC by the agent following `docs/PC_SETUP_AGENT.md`. Newest run at the top.
Never put a password, key or token here.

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
| V-PACKAGE | | exe name, Pine in exe | |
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
