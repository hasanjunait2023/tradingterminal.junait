# Prop firm tracker

> সংক্ষেপে: প্রপ ফার্মের প্রিসেট নিয়ম ফর্ম পূরণ করে, সেভ না করা পর্যন্ত কিছু বদলায় না। ট্র্যাকার টার্গেট, ট্রেডিং ডে ও লস লেভেল দেখায়। প্রপ গার্ড ডিফল্টভাবে চালু থাকে।

The **Prop firm** panel (Ctrl+K > "Open Prop firm tracker").

- **Presets** for FTMO, FundedNext, The5ers, FundingPips and E8 fill the prop rules form. Nothing changes until you
  Save; each preset names its source page and the date it was read. Open that page first: firms change their rules.
- **Tracker**: target progress, trading and profitable days, best-day share, largest lot, weekend holds and the live
  loss levels.
- **Ledger**: fees, resets and payouts with ROI (changes on the PC only).

## Prop guard
For a prop account the engine watches floating equity against the firm's daily and maximum loss, counted from the
firm's own day reset. At 60% of a limit you get one warning; at the buffer (80% by default) it cancels pendings, closes
all positions and locks the account until the firm's day rolls. It tries the closes 3 times, 10 seconds apart, then
tells you to close the rest by hand. This guard is on by default for every prop account.

See also: [Trade copier](help:copier), [Settings and risk](help:settings).
