# Positions

> সংক্ষেপে: Open / Pending / Closed ট্যাব। ✎ দিয়ে SL/TP বদলান, BE দিলে SL এন্ট্রিতে যায়, Part দিয়ে আংশিক ক্লোজ, Manage দিয়ে ব্রেক-ইভেন, ট্রেইলিং ও আংশিক টিপি নিয়ম।

Open, Pending and Closed tabs for the active account.

## On a row
- ✕ closes the position. ✎ edits SL/TP in the row. **BE** moves the SL to the entry. **Part** closes part of it (lots
  above 0 and below the position's size).
- **Manage** opens the trade-management rules for that position (the engine runs them while it is running, also with
  the window closed to the tray):
  - Auto break-even once profit reaches N R or N pips, with an optional offset.
  - Trailing stop by fixed pips, an ATR multiple or the swing low/high of the last N closed bars; it can wait for some
    R or pips of profit first.
  - Take-profit ladder: up to 5 levels by price or R, each closing a % of the position; optional SL to break-even after
    the first.
  - Save as default puts the same rules on every new position of that account; Clear default stops that.
- Rules only ever tighten the stop and never remove the broker-side SL.

## Bulk close
▾ beside Close all: close profitable, losing, buys, sells, this symbol, or cancel pendings. Buys, sells and this symbol
close positions only; pendings stay until you cancel them.

## OCO
Pending tab: tick two pending orders (for example a buy stop and a sell stop around news) and press **Link as OCO**.
When one fills or leaves the book the engine cancels the other.

## Unknown orders
When a send broke off midway the account is blocked and a banner lists the order. Look in MT5, then mark it executed
or not executed (PC only).

See also: [Order form](help:order), [Journal](help:journal).
