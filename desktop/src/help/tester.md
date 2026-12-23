# Strategy tester

> সংক্ষেপে: চার্টে Pine স্ট্র্যাটেজি আর ইঞ্জিনে JSON রুল স্ট্র্যাটেজি চালান। খরচ (স্প্রেড, কমিশন, স্লিপেজ, সোয়াপ) যোগ করুন। মন্টে কার্লো, অপ্টিমাইজার, ওয়াক-ফরওয়ার্ড, রিপেইন্ট চেক ও ফরওয়ার্ড টেস্ট আছে।

Quant workspace (Alt+3) > Strategy tester runs Pine strategies on the chart and JSON rule strategies in the engine.

- **Costs**: spread, commission, slippage and swap per lot per night (`swap_long`, `swap_short`; triple swap on
  Wednesday by default).
- **Monte Carlo** under every result reshuffles or resamples the trades: the chance of hitting your drawdown limit and
  of reaching a prop target first.
- **Optimiser**: sweeps up to 2 parameters (heatmap, 400 runs at most) or runs a walk-forward test.
- **Realism**: variable spread from stored quotes and stop/target fills tick by tick (optimise, walk-forward and
  forward tests use the fixed spread).
- **Repaint check**: reruns the strategy on cut histories and lists bars that repaint or read future bars.
- **Forward tests**: a saved rule strategy runs on live bars as they close, shadow (no orders) or paper (simulator
  account only), and compares itself with the backtest of the same period.
- Heavy jobs (optimise, Monte Carlo, imports, what-if) run one at a time; a second one is refused until the first ends.
- Backtests use the [Data manager](help:data)'s local bars when they cover the range.
