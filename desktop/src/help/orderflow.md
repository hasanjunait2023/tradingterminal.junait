# Order flow

> সংক্ষেপে: Binance (ফ্রি) বা Rithmic দিয়ে হিটম্যাপ, ফুটপ্রিন্ট, DOM ও ডেল্টা। ফরেক্স আর গোল্ড CFD-র কেন্দ্রীয় অর্ডার বুক নেই, তাই আসল ফুটপ্রিন্ট হয় না; গোল্ডের জন্য CME ফিউচার (GC/MGC) Rithmic দিয়ে।

Top bar > **Order flow** (Alt+4). Pick Binance futures or spot, a symbol (`BTCUSDT`), a bar length and a row size
(`auto` is about 1/1000 of price).

- **Heatmap**: resting liquidity over time (bright = big orders); bubbles are trades (green bought, red sold, a white
  ring = unusually large).
- **Footprint**: per bar, volume sold at the bid x bought at the ask per price row. Bold numbers are 3:1 diagonal
  imbalances; the yellow box is the bar's point of control. Delta and volume sit under each bar.
- **DOM**: bids, asks and volume traded at each price this session. The bottom strip is cumulative delta.
- Wheel zooms price, Shift+wheel zooms time, drag pans, double-click goes back to following price.
- **Record / Replay / Backfill**: record a symbol's trades and book, replay a session at 0.25x-60x, or download Binance
  trades for a range (footprint and delta only).
- **Analytics**: stacked imbalances, naked POCs, unfinished auctions, liquidity walls, absorption hints. They are
  hints, not signals; sounds for big prints are off by default.
- **Multi-venue**: Binance, Bybit and OKX (spot and perps) on one heatmap with spot vs perp delta.
- CME futures through Rithmic need your Rithmic login (Rithmic Paper Trading first).
