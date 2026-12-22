# MCP Integration — connect your own Claude / ChatGPT / Codex

LuxAlgo-MCP-style (clean-room): your AI drives this terminal directly.
**Propose-only: there is no order execution tool.** `propose_trade` creates a
card you confirm in the UI; alerts are created inactive (you enable them).

## Connect
1. AI panel → **Connect AI** → Generate token (shown once; stored in Windows
   Credential Manager, ref `mcp:token`; Revoke anytime).
2. Copy the snippet for your client:
   - Claude Code: `claude mcp add --transport http trading-terminal http://127.0.0.1:<engine-port>/mcp --header "Authorization: Bearer <token>"`
   - Codex: `codex mcp add trading-terminal --url http://127.0.0.1:<engine-port>/mcp --bearer-token-env-var TT_MCP_TOKEN`
   - ChatGPT / Claude app: custom connector URL = the same `/mcp` URL + Bearer header.
   - Stdio (any client): `python engine/mcp_stdio.py` with env `TT_MCP_URL`, `TT_MCP_TOKEN`.
3. Green dot / client list in the panel shows who is connected.

Engine port: shown in the app status bar / engine log (random per start, 127.0.0.1 only).

## Tools
Chart: `read_chart`, `set_chart`, `mark_up_chart` (S/R/structure/key levels),
`list_drawings`, `remove_drawings`, `chart_screenshot`, `add_indicator`,
`set_indicator_settings`, `remove_indicator`.
Scripts: `generate_script`, `validate_script` (Pine v6; TradingView/LuxAlgo Pine
pastes in), `library_search`.
Research: `get_bars`, `analyze`, `screen_symbols`, `backtest_script`,
`plan_backtest_loop` → `start_backtest_loop` (IS search + held-out check,
background) → `backtest_loop_status`, `prop_simulation`.
Desk: `journal_log`, `journal_review`, `watchlist_list/save/delete`,
`layout_list/open/save`, `alerts_list/create/set_active/delete`,
`signals_latest`, `risk_status`, `get_account_state`, `get_positions`,
`get_quote`, `propose_trade`, news/calendar/strength/clock, knowledge search.

Separate from MT5's internal MCP server (warning-only in this terminal).
