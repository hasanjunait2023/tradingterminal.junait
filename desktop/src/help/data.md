# Data manager

> সংক্ষেপে: প্রতি ব্রোকারের M1 বার ও টিক marketdata.db-তে রাখে, MT5 থেকে ব্যাকফিল করে, গ্যাপ ও স্পাইক দেখায় (নিজে ঠিক করে না)। ব্যাকটেস্ট সম্ভব হলে এই ডেটাই ব্যবহার করে।

The **Data manager** (Quant workspace or Ctrl+K) keeps one-minute bars and ticks per broker in `marketdata.db` next to
the journal database.

- **Backfill** fetches M1 bars (and optionally ticks) from MT5 for a symbol and a number of days. One backfill runs at a
  time.
- **Quality** reports gaps, spikes and invalid bars. Nothing is repaired silently.
- Backtests and the journal's what-if use these bars when they cover the range; otherwise they ask the broker.
- MT5's "Max bars in chart" (Tools > Options > Charts) limits how far back the first backfill goes.
- Live quotes of open charts can be recorded as ticks, which gives the variable spread in backtests and what-if.
