# Chart

> সংক্ষেপে: Vela চার্টে ৭০+ ইন্ডিকেটর, ৭৯টি ড্রয়িং টুল, রিপ্লে ও মাল্টি-চার্ট আছে। যেকোনো অক্ষর টাইপ করলে সিম্বল, সংখ্যা টাইপ করলে টাইমফ্রেম বদলায়। SL/TP লাইন টেনে সরানো যায়।

The chart is Vela (LuxAlgo) with 70+ indicators, 79 drawing tools, bar replay and multi-chart layouts, plus the
terminal's own indicators, chart types and drawings. Seconds and tick charts are built from MT5 tick history.

## Everyday keys
- Type any letter to change the symbol, type a number to change the timeframe.
- `/` opens indicators. Ctrl+Z / Ctrl+Y undo and redo.
- Ctrl+↑ / Ctrl+↓ zoom, ← / → step one candle, Alt+R back to the default view, Alt+L log scale.
- Alt+A sets an alert, Alt+G jumps to a date, Alt+Enter makes one chart full size in a grid, Alt+Ctrl+S saves an image.
- Replay: Shift+↓ play or pause, Shift+→ one candle ahead.

## Trading from the chart
- Drag a position's SL or TP line to move it; the engine checks the new level first.
- Drag a pending order's dotted entry line to move the order. A confirm shows the new risk; nothing moves until you
  press Confirm, and Escape puts the line back.
- ⊕ Place order (or Alt+click) opens a confirm for a limit or stop at that price with the risk preview.
- One-click Buy / Sell buttons appear on the chart only after you turn one-click on in the order form.

## Your TradingView indicators
EMA stack, EMA 9/15 cross with a 200 filter, a UT Bot style ATR trail, the MTF EMA200 trend panel (ADX, score,
signal), MTF EMA alignment and FX strength from 28 pairs are built in. The Pine Editor runs Pine scripts (PineTS) and
has 28 templates.

## Workspaces
Alt+1 Chart, Alt+2 Market, Alt+3 Quant, Alt+4 Order flow, Alt+5 Technicals. ⧉ in the top bar opens another window
you can drag to a second monitor. Ctrl+K > "reset layout" restores a workspace.

See also: [Order form](help:order), [Alerts](help:alerts).
