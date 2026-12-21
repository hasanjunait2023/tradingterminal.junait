---
name: risk-check
description: Check a planned trade or the whole book against his risk rules: size, daily room, open risk, correlation.
when_to_use: He asks "can I take this", how big to trade, how much room is left today, or about exposure.
tools: get_risk_rules, get_account_state, get_positions, get_quote, propose_trade, search_knowledge, currency_strength
version: 2
---
# Risk check

1. `get_risk_rules`: his limits, today's room (daily loss and drawdown), lock, kill switch, loss-streak pause and
   symbol cooldowns, prop rules. `get_account_state` for equity and today's P/L.
2. `get_positions`: open risk (distance to SL x size) per position; positions without an SL are a red flag.
3. **Correlation**: positions or a new idea in the same currency direction (for example long EURUSD + long GBPUSD
   + short USDJPY is three times short USD) add up; gold and USD often move inversely. Point out stacking.
4. **Size**: for a new idea, the engine sizes it at <= 1% from the SL. Use `propose_trade` only when he wants a
   card; otherwise explain the size from the engine's preview numbers.
5. Verdict: allowed / allowed with smaller size / not allowed, with the rule that decides it (from his rules
   document, `search_knowledge` "risk rules").

Never suggest widening an SL, removing it, or splitting a trade to get around a limit.
