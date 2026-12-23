# Journal

> সংক্ষেপে: MT5 থেকে ট্রেড নিজে থেকে আসে। ক্যালেন্ডার, ব্রেকডাউন, সাপ্তাহিক রিভিউ, মিসড ট্রেড, এক্সিকিউশন আর What-if ট্যাবে নিজের ট্রেড থেকে শিখুন। What-if দেখায় অন্য SL/TP/BE/ট্রেইল নিয়মে একই ট্রেডগুলো কেমন হত।

Trades sync from the broker by themselves. **Sync** re-reads closed deals; **Import statement** reads an MT5 History
report (HTML or CSV) into its own source.

## Tabs
- **Trades**: every closed trade; click one to review it (setup, playbook checklist, mood, mistakes, notes, rating,
  screenshots). *Replay on chart* frames the trade with entry, exit, SL and TP; *Step through* starts bar replay just
  before the entry. The tilt meter (0-100) informs only; the risk rules' pause and cooldown are what stop orders.
- **Calendar**: P/L per day in your time zone, with week totals.
- **Breakdown**: by setup, symbol, weekday, hour, side and plan followed.
- **Weekly review**: one review per ISO week: stats, best and weakest setup, mistakes and their cost, exits, tilt.
- **Missed**: setups you saw and did not take; the outcome is read from M1 bars (both levels in one bar = the stop).
- **Execution**: round trip, slippage and rejects of orders this terminal sent; simulator fills kept apart.
- **What-if**: see below.
- **Playbooks**: your setups with rule checklists.

## What-if
Replays every closed trade on one-minute bars with other exit rules and sets the result beside what you did.
- Pick a preset (BE at 1R, TP 2R fixed, Trail 1.5 ATR, Time stop 4h) or make a custom rule set: stop loss yours, in R
  or in pips; take profit yours, none, in R or in pips; break-even at N R; trailing in pips or an ATR multiple; a time
  stop; and whether the trade still ends at your own exit or only by the rules (up to a horizon).
- Same entry, same size, same direction. 1R is your first stop loss distance. Commission counts on both sides; swap is
  left out.
- A bar that touches both the stop and the target counts as the stop (the cautious reading). The minute you entered
  is skipped. Bars are bid prices, so a sell's exits pay the spread (from stored ticks when there are some, else the
  fixed spread you type).
- Trades without price data are marked "no data" and left out; trades without a known stop are "no stop" unless you
  set a fallback 1R in pips. The counts show above the results.
- Results: net R, win rate, expectancy, max drawdown in R for you and each rule set, by setup and by session, an equity
  line chart and the trade list. It runs as one heavy job: while an optimisation or import runs it says so; try again.

See also: [Positions](help:positions).
