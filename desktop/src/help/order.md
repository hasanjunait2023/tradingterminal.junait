# Order form, one-click and hotkeys

> সংক্ষেপে: স্টপ লস দিন, লট আপনার রিস্ক % অনুযায়ী হিসাব হয়। কোনো নিয়ম আটকালে বোতাম বন্ধ থাকে ও কারণ দেখায়। One-click ও Hotkeys প্রতি অ্যাকাউন্টে আলাদা চালু করতে হয়; লাইভ বা প্রপ অ্যাকাউন্টে LIVE/PROP টাইপ করতে হয়।

Every order, from any place, goes through the engine's risk check: a stop loss is required, 1% per trade, 5% a day,
20% maximum drawdown, prop rules, news lock and the kill switch.

## Regular form
- Size by risk % or by fixed lots. Type the stop loss; with risk % the lot is worked out from it.
- SL and TP in price or pips; with fixed lots also in money or % of equity; TP also in R. The +/- buttons step each field.
- The form shows the spread in pips, the margin and the pip value. When a rule blocks the order the button stays off
  and says why.
- Buy and Sell on a LIVE or PROP account ask you to confirm before the order is sent.
- 1 pip = 10 points on 3/5-digit quotes and on 2-digit gold (XAUUSD $1 = 10 pips).

## Bracket templates
Bracket > + makes a named template: stop loss in pips or an ATR multiple (required), up to 5 targets in pips or R
adding up to 100%, break-even, trailing, and whether the last target goes to the broker as the TP. Pick it on the form,
in One-click or in Hotkeys. The order is still sized by your risk; after the fill the trade manager runs its rules.
Templates are edited on the PC only.

## One-click
Turn it on per account in the One-click tab (lots, SL pips, TP pips). Sell/Buy then sit on the chart and send a market
order without asking. A live or prop account needs one more switch where you type LIVE (or PROP), and a maximum lots per
click. The switches stay on only in that window until it reloads; turning one-click off in one window turns it off in all.

## Hotkeys
Hotkeys tab: buy, sell, flatten the symbol, break-even, cancel the symbol's pendings, reverse. Every key is unbound
until you bind it, and keys work only while armed (per account, per window, until reload). Orders use the one-click
lots and SL/TP pips.

## Calculator
Technicals workspace (Alt+5): lot, risk, margin, break-even and stop-out for up to 4 targets. "Send to order form"
fills the ticket; you still press Buy or Sell.

## Kill switch
Kill in the top bar blocks new orders and closes everything on that account.

See also: [Positions](help:positions), [Settings and risk](help:settings).
