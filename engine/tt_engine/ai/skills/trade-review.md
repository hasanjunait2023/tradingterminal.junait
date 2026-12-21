---
name: trade-review
description: Review one trade (open or closed): plan vs execution, R, what to repeat or change.
when_to_use: He asks to review a specific trade, why a trade lost/won, or whether to hold/close a position.
tools: query_journal, get_positions, get_bars, analyze, recall, remember
version: 1
---
# Trade review

1. Find the trade: `get_positions` for an open one, `query_journal` for a closed one (symbol, side, entry, SL,
   TP, R, notes, mistakes).
2. Rebuild the context at entry: `get_bars`/`analyze` structure and levels on the entry timeframe and one HTF.
3. Judge the process, not the outcome: was it with the HTF bias, at a level, with a trigger, SL at
   invalidation, size within 1%, news checked?
4. For an open trade: say what would invalidate it now and what the plan says (trail, partial, hold). You
   cannot modify or close it; he does that.
5. One lesson. If he agrees, `remember` kind `lesson` with his words as the quote.
