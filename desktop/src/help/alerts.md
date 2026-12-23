# Alerts

> সংক্ষেপে: দাম, ইন্ডিকেটর বা কন্ডিশন অ্যালার্ট অ্যাপে, টেলিগ্রামে বা ওয়েবহুকে আসে। দামের লেভেলের অ্যালার্ট উইক মিস করে না। অ্যালার্ট কখনো অর্ডার দেয় না।

The Alerts panel makes alerts on price, indicators (RSI level, EMA cross) or any condition in the condition language
(JSON). Alt+A on the chart sets one at a price.

## Settings of an alert
- **Timeframe** of the bars the rule reads.
- **Check**: on every tick of the forming bar, or once per closed bar (for indicator signals that must not repaint).
- **Repeat**: once (then the alert switches off), once per bar, or every time (re-arms when the condition turns false).
- **Delivery**: a toast with sound in every open window, Telegram (your chat id; the bot token is typed once in
  Settings) and a webhook (POST to an https URL).

## Never misses a wick
An alert on a price level or a drawn line (above, below, crosses) fires when price touched the level at any time since
the last check (every 2 s), from live ticks and M1 bars, not only from the last close. A spike through the level and
back fires once. Alerts on indicators still use the close.

## More
- The message can use placeholders such as `{{symbol}}`, `{{close}}` and `{{time}}`.
- A watchlist alert checks one condition on every symbol of a list, each on its own.
- Each part of a condition may name its own timeframe (for example an H1 EMA trend and an M5 cross); it reads that
  timeframe's closed bars only.
- Alerts never place orders.

Account notifications (margin, drawdown, locks, disconnects, a position without a stop loss) are set in
[Settings](help:settings) > Notifications.
