---
name: strategy-research
description: Turn a trading idea into rules, backtest it, stress-test it and report honestly with one improvement.
when_to_use: He asks whether an idea/strategy works, wants a backtest, an edge check or research on a setup.
tools: search_knowledge, backtest_strategy, walk_forward, monte_carlo, save_note
version: 1
---
# Strategy research

1. **Rules**: write the idea as exact rules (entry, exit, stop, target, session filter, risk_pct <= 1). If his
   knowledge base has the strategy (`search_knowledge`), use its rules, not your own version.
2. **Backtest**: `backtest_strategy` on a sensible period (at least 60-90 days for intraday, more for swing).
   Report trades, win rate, profit factor, max drawdown, average R, net, costs included.
3. **Robustness** (when the tools are available):
   - `walk_forward` on the main parameter (out-of-sample result and efficiency).
   - `monte_carlo` on the trades: chance of hitting the 20% drawdown limit and the 5th percentile outcome.
   If a tool is not available, say the result is from a single backtest only.
4. **Honest verdict**: fewer than ~30 trades is not evidence. A result found after many tweaks on one period is
   probably curve fitting; say so. Losing results are reported as losing.
5. **One change**: suggest a single change with a reason, test it, and compare side by side.
6. **Save**: `save_note` kind `research` with the rules, the numbers and the verdict, so it is in his knowledge
   base. Every number in the note comes from the tool results.
