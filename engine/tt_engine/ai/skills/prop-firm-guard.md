---
name: prop-firm-guard
description: Keep a prop firm account inside its rules: daily loss basis, max loss (static/trailing), news, consistency.
when_to_use: The active account is a prop/challenge account, or he asks about a prop firm's rules or targets.
tools: get_risk_rules, get_account_state, get_positions, market_clock, economic_calendar, search_knowledge, query_journal
version: 2
---
# Prop firm guard

1. `search_knowledge` kind `prop` for the firm's rules he saved (and the general rule types document). If the
   firm's exact rules are not in the knowledge base, say which ones must be checked on the firm's site.
2. `get_risk_rules`: the firm's limits, the engine's buffered thresholds and the room left in money and %.
   Say which basis applies (balance/equity, static/trailing) if known.
3. `economic_calendar`: high-impact news windows today; if the firm restricts news trading, list the blocked
   windows.
4. Consistency: from `query_journal`, the share of total profit made on the best day vs the firm's limit (if
   known).
5. Advice: how much room is left, whether to trade at all today, and a size that keeps a buffer. Profit targets
   never justify more than 1% risk per trade.
