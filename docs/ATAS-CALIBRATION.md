# ATAS calibration: same result, honestly

Boss order 2026-12-24: ATAS indicators should give the same result in this
terminal, labelled so he can tell which ATAS indicator each tool is, "100%
accurate like ATAS", observing ATAS on his PC if needed.

Clean-room only: public/generic order-flow definitions, no ATAS code, assets,
crack or extraction. ATAS on the PC was **not** observed this round — VNC
password is not stored and Boss's session must not be disturbed. The in-app
**ATAS map** button (Order flow toolbar) carries the same table as
`desktop/src/orderflow/atasCalibration.ts`.

## The honest exactness rule

Footprint/delta/CVD/profile arithmetic is deterministic: **same venue feed +
same symbol + same bar TF + same cluster step + same period/reset anchor ⇒
same value.** That part can be 100%.

It cannot be 100% when any input differs, and three inputs commonly differ:

1. **Venue.** Binance **spot** BTCUSDT ≠ Binance **USD-M futures** BTCUSDT.
   ATAS connected to Binance spot and this terminal on USD-M (or the reverse)
   will never agree. Pick the same one in both (Order flow source selector).
2. **Cluster step.** Ours defaults to `auto` (≈ price/1000, e.g. BTC ≈ 100).
   ATAS tick aggregation is whatever Boss set (often 1–25). Different step ⇒
   different rows, POC, HVN, imbalances — the main "result mile ni" cause.
   The toolbar input is now labelled **Cluster step**; set it to the ATAS
   aggregation value.
3. **Reset/period anchor.** CVD previously accumulated from stream start
   (heatmap) or visible bars only (footprint), so its level never matched
   ATAS session CVD. Now: **CVD anchor selector** — UTC day (default),
   London 07:00 UTC, Loaded, Visible — match the ATAS CVD period.

Never identical by construction (**proxy**): XAUUSD/EURUSD spot has no
central tape; GC/6E futures flow (Rithmic or otherwise) is a different
instrument with a moving basis. Levels are flow reference, not spot levels.

Heuristic, never ATAS-identical: **Absorption** (ours/Pravex thresholds —
ATAS publishes no single absorption formula), Big Trades flagging (p99.5
here vs ATAS adaptive history), Cluster Search filters, liquidity-wall
detection. These are labelled hints in the UI.

## Match checklist (Boss, side by side with ATAS)

1. Same connection: ATAS Binance **spot or futures** = terminal source.
2. Same symbol (BTCUSDT), same bar TF (e.g. 1m/5m/15m).
3. Cluster step here = ATAS tick aggregation.
4. Profile scope here (London/Day/Session) = ATAS profile period; 70% VA.
5. CVD anchor here = ATAS CVD reset (session/day).
6. Stacked imbalance ratio 300% (3:1) both sides, min-volume noted.
7. DOM: set cluster step = tick size to compare per-tick resting size;
   otherwise ours is grouped by step (labelled in the ATAS map).
8. Compare a **closed** bar, not the forming one (feed latency differs).

If a closed bar still differs after 1–8, send both screenshots with the
settings visible — that is a defect to fix, with the two values as evidence.

## What changed in code (2026-12-24)

- `atasCalibration.ts`: ATAS↔terminal map with exactness class per tool,
  CVD anchors + `cvdFromBars`, HVN zones (rows ≥70% of POC row, the
  detector definition). Unit-tested.
- Order flow toolbar: **Cluster step** label + match hint, **CVD anchor**
  selector (persisted, autosaved), **ATAS map** panel.
- Footprint CVD now plots the anchored level; heatmap CVD is labelled
  `CVD (stream)` because it accumulates from stream start.
- No order path, risk, alert or strategy change. Alerts stay OFF.
