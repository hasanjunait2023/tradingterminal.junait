# Order flow: recorder, replay, backfill, footprint analytics, multi-venue

All of this is free public market data. Nothing here places, changes or closes an order.

## Record

Order flow panel > **Record** records the current source and symbol: every trade, the order book
(a full snapshot every 15 s, compact deltas every 500 ms, top 1000 levels per side) and Binance futures
liquidations. A recording runs its own copy of the stream, so it keeps going with the window closed,
and it resumes after the engine restarts. Press **Stop** to finish the session.

Files: one SQLite file per session in `<data folder>/orderflow/recordings/` (trades in zlib-compressed
chunks). Limits (change with `POST /orderflow/recordings/settings`): 1 GB per session (the recording
stops at the cap), 10 GB in all and 30 days kept (oldest deleted first; a session open in replay is
never deleted). Estimated size for BTCUSDT futures: 0.5-1 GB per day (not yet measured on live data).

## Backfill (Binance)

**Backfill…** downloads Binance aggregated trades (spot or USD-M futures) for a range of up to 7 days
and saves them as a session. Binance has no historical order book, so a backfilled session replays the
footprint, delta and CVD, not the heatmap or DOM. Requests are paced under Binance's weight limit
(futures about 100 requests a minute, 1000 trades each), so a busy hour of BTCUSDT takes a few minutes.

## Replay

**Replay…** lists the sessions; **Replay** opens one in the same panel (source "Replay", symbol = the
session id; a plain symbol opens its newest session). The bar has play/pause, -10 s, +10 s, +1 m,
speed 0.25x-60x and a seek slider. Seeking rebuilds the footprint from the trades before that point
(up to 300 bars or 4 hours), the book as of that point and the heatmap of the 10 minutes before it.
Time axes show session time. **Exit replay** goes back to the live source.

## Footprint (cluster) display

Footprint mode is ATAS-style clusters on canvas (no React state per tick; per-bar maths is cached
on the bar object, so unchanged bars cost nothing per frame):

- **Cluster modes** (toolbar, footprint mode): **Bid × Ask**, **Delta** (signed ask−bid per row),
  **Volume** (row total), **Profile** (volume bars coloured by delta sign).
- Each bar shows its **POC** (gold frame, heaviest row) and **value area** (rows holding 70% of the
  bar's volume around the POC read brighter, VAH/VAL ticks on the left edge). Diagonal imbalances
  (Analytics `ratio`, with a noise floor of 5% of the bar's heaviest row) tint the heavy half-cell.
- Under each bar: **Δ and Δ%** (delta as a share of volume, with a one-sidedness bar), volume and
  trade count, and intrabar **Δ max/min**. Hovering a cell reads out `bid x ask · Δ · POC/in VA`.
- **Honest source label** (always in the toolbar): crypto venues are a real exchange tick tape
  (`● Real tick · Binance Futures BTCUSDT`); spot FX/gold has no central tape, so a Rithmic futures
  stream is labelled `⚠ Proxy flow · GC …` (basis vs the broker price moves — flow, never order
  prices). Simulator and replay are named as such.

## Heatmap display aids

- **Smooth** (off by default, σ 0.6/1.0/1.6): Gaussian smoothing of the heatmap *display only*
  (Bookmap-style). Hover always reads the exact unsmoothed resting size of the cell under the
  crosshair, labelled real vs proxy book. The blur re-runs when a new column lands (~every
  500 ms), so it is capped at 250,000 visible cells (columns × rows) to keep it well under
  that cadence; a larger view draws exact cells instead and the hover line says smoothing was
  requested but not applied to this view — it is never silently claimed.
- **Ruler** (off by default): drag on the heatmap to measure price, %, rows and time between
  two points; Esc or double-click clears. Display only — neither aid can place an order or
  arm an alert.
- **Stale label (overload-flush guard)**: if data silently stops while the stream status
  still claims live — no push, or pushes but no new book column, for over ~3 s (6 missed
  500 ms columns) — the canvas shows a red `STALE — … · not live` badge until the next
  good push/column clears it. Reconnecting/resync/error and replay are already labelled
  and never double-labelled. Snapshot loads, replay resets and symbol switches always
  invalidate the heat raster/colour-scale caches, and a resent older/duplicate column
  can never corrupt the sorted heat window (duplicate replaces in place, older drops).

## Price-scale sync across views

Heatmap, footprint, TPO, VP-heat, the volume-profile columns, the price axis
and the DOM ladder all draw from one price scale per frame (same centre, row
height and cluster step), so their rows cannot drift apart. The Multi-venue
panel shares that scale when it shows the same symbol at the same cluster
step: zooming, panning or double-click reset in either panel moves the other
to the same centre and row height, and centres are snapped to the middle of a
price row so rows line up exactly. A different symbol (for example the GC
futures proxy beside a crypto venue) or a different cluster step keeps its own
scale — those cannot row-align, and the real/proxy labels are unchanged.

## Footprint analytics

Order flow > **Analytics ▾** (computed by the engine, `GET /orderflow/analytics`):

- **Stacked imbalances**: `rows` or more consecutive rows of diagonal imbalance on one side of a bar
  (buy: ask at a row >= `ratio` x bid one row below; sell: bid >= `ratio` x ask one row above, the same
  rule as the bold cells). A buy zone stays open until a later bar trades below it, a sell zone until a
  later bar trades above it.
- **Naked POCs**: a bar's (or a UTC day's) point of control that no later bar has traded at yet.
- **Unfinished auctions**: a bar high or low where both bid and ask volume traded; listed until price
  trades beyond it.
- **Liquidity walls**: book rows (at the footprint row size) holding at least `× median` the median row
  size and held at least `held ≥` seconds according to the heatmap history (flash orders are left out).
- **Absorption hints**: bars with at least 2x the median volume, less than 0.6x the median range and a
  one-sided delta that did not move price (heavy selling closing in the upper half: passive buyers;
  heavy buying closing in the lower half: passive sellers). They are hints for study, not signals.
- **Sound on big prints**: off by default. Buys sound high, sells low, louder for bigger prints, at most
  6 a second. Min size 0 uses the stream's big-trade size (top 0.5% of prints).

## Multi-venue

The **Multi-venue** tab (Order flow workspace) streams Binance spot and USD-M, Bybit spot and USDT
perp, and OKX spot and USDT swap for one symbol (OKX swap contracts are converted to coins), puts their
resting size on one price grid and adds up the venues that are switched on. Hover shows the size per
venue. The strip underneath compares spot and perp cumulative delta from the left edge of the view.
Bybit and OKX can also be picked as single sources in the Order flow panel (no history backfill for them).

Bybit: `wss://stream.bybit.com/v5/public/{spot,linear}`, `orderbook.200` + `publicTrade`.
OKX: `wss://ws.okx.com:8443/ws/v5/public`, `books` (sequence checked with seqId/prevSeqId) + `trades`.
Their message handling is unit-tested offline; it has not yet been run against the live feeds.
