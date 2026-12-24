// ATAS calibration (clean-room, Boss 2026-12-24): which ATAS indicator each
// terminal tool corresponds to, how exact the match can be, and the settings
// that must agree before values can agree. Definitions are the public,
// generic order-flow definitions (aggressor volume per price row etc.);
// no ATAS code, assets or proprietary algorithm is used or claimed.
//
// Exactness classes:
//  exact    same venue feed + same settings => same arithmetic, same value
//  settings exact arithmetic, but the number depends on a setting that must
//           be matched in both apps (step, period, reset anchor, ratio)
//  heuristic our interpretation; ATAS has no identical published formula
//  proxy    different instrument/feed (futures proxy for spot FX/gold, or
//           tick-volume) => levels can never be identical by construction
export type Exactness = 'exact' | 'settings' | 'heuristic' | 'proxy';

export interface AtasMapRow {
  atas: string;        // ATAS indicator/tool name Boss sees there
  terminal: string;    // where it lives here
  exactness: Exactness;
  match: string;       // settings that must agree for values to agree
}

export const ATAS_MAP: AtasMapRow[] = [
  { atas: 'Footprint / Cluster chart (Bid × Ask)', terminal: 'Order flow → Footprint, Bid × Ask', exactness: 'settings',
    match: 'Same venue (Binance spot ≠ USD-M futures), symbol, bar TF, cluster step = ATAS tick aggregation' },
  { atas: 'Cluster Delta / Volume / Profile modes', terminal: 'Order flow → Footprint cluster mode', exactness: 'settings',
    match: 'Same step/TF/venue as above; delta = ask-aggressor − bid-aggressor per row' },
  { atas: 'Delta (per bar) + Δ%', terminal: 'Footprint stats strip + Delta subpanel', exactness: 'settings',
    match: 'Same bar TF and venue; bar boundaries are UTC-aligned in both' },
  { atas: 'CVD (Cumulative Volume Delta)', terminal: 'CVD subpanel + CVD anchor selector', exactness: 'settings',
    match: 'Same reset anchor (UTC day / London / loaded) and same venue; different anchor = different level, same slope' },
  { atas: 'Stacked Imbalance', terminal: 'Analytics → Stacked imbalances', exactness: 'settings',
    match: 'Same diagonal ratio (default 3:1 = 300%) and minimum-volume filter, same step' },
  { atas: 'Cluster Search (volume/delta extremes)', terminal: 'Analytics overlays + Smart tape filters', exactness: 'heuristic',
    match: 'Filter thresholds are ours; ATAS filter set is wider — flagged rows can differ' },
  { atas: 'Big Trades', terminal: 'Heatmap bubbles + Smart tape big/huge', exactness: 'heuristic',
    match: 'Threshold = stream p99.5 here; ATAS adaptive filter history differs — prints flagged can differ' },
  { atas: 'Smart DOM / Depth of Market', terminal: 'DOM ladder (display only)', exactness: 'settings',
    match: 'Same venue book; ours groups resting size by cluster step, ATAS shows per-tick — set step = tick size to compare' },
  { atas: 'DOM Levels / liquidity walls', terminal: 'Analytics → Liquidity walls + heatmap', exactness: 'heuristic',
    match: 'Wall = ≥4× median row held ≥5 s here; ATAS level detection settings differ' },
  { atas: 'Market Profile & TPO (POC/VAH/VAL)', terminal: 'Profile columns + TPO mode', exactness: 'settings',
    match: 'Same profile period (London/Day/Session), step and 70% value area' },
  { atas: 'HVN (high-volume node, profile)', terminal: 'Profile POC/VA + Signals HVN zone', exactness: 'settings',
    match: 'HVN zone = rows ≥70% of POC row over the same period/step/venue (detector definition)' },
  { atas: 'Absorption (reading, not one ATAS formula)', terminal: 'Absorption hints + Heavy Absorption (Pravex/signals)', exactness: 'heuristic',
    match: 'Heavy volume + little progress is an interpretation; thresholds are ours/Pravex, never an ATAS-identical signal' },
  { atas: 'Any ATAS indicator on GC/6E (Rithmic)', terminal: 'Order flow GC/6E proxy for XAUUSD/EURUSD', exactness: 'proxy',
    match: 'Futures tape is real, but it is not the Exness spot instrument — basis moves, levels differ by construction' },
];

/** CVD reset anchor. ATAS CVD accumulates from a session/period start; ours
 *  previously accumulated from stream start (heatmap) or visible bars only
 *  (footprint), so the LEVEL never matched ATAS even when every delta did. */
export type CvdAnchor = 'utc-day' | 'london' | 'loaded' | 'visible';
export const CVD_ANCHORS: [CvdAnchor, string][] = [
  ['utc-day', 'CVD: UTC day'], ['london', 'CVD: London'],
  ['loaded', 'CVD: Loaded'], ['visible', 'CVD: Visible'],
];
export function parseCvdAnchor(raw: string | null): CvdAnchor {
  return CVD_ANCHORS.some(([a]) => a === raw) ? (raw as CvdAnchor) : 'utc-day';
}

/** Anchor start (ms) for the CVD accumulation containing `nowMs`. */
export function cvdAnchorStart(anchor: CvdAnchor, nowMs: number): number {
  const day = Math.floor(nowMs / 86_400_000) * 86_400_000;
  if (anchor === 'utc-day') return day;
  if (anchor === 'london') {
    const start = day + 7 * 3_600_000; // 07:00 UTC, same convention as profile scope
    return nowMs >= start ? start : start - 86_400_000;
  }
  return -Infinity; // loaded / visible: caller slices the bars
}

export interface CvdBar { t: number; delta: number }

/** Cumulative delta per bar from the anchor. Bars before the anchor are
 *  excluded; the first included bar starts from its own delta (ATAS session
 *  CVD starts at 0 at the session open, first bar = its delta). */
export function cvdFromBars(bars: readonly CvdBar[], anchor: CvdAnchor, nowMs: number): { t: number; cvd: number }[] {
  const start = cvdAnchorStart(anchor, nowMs);
  const out: { t: number; cvd: number }[] = [];
  let cum = 0;
  for (const b of bars) {
    if (b.t < start) continue;
    cum += b.delta;
    out.push({ t: b.t, cvd: cum });
  }
  return out;
}

/** HVN zones from a volume-at-price profile: contiguous rows holding at
 *  least `frac` of the POC row's volume (the Contabo detector's definition,
 *  70%). Same period + step + venue as ATAS profile => same zones. */
export function hvnZones(
  rows: readonly { price: number; total: number }[], step: number, frac = 0.7,
): { lo: number; hi: number; poc: number; volume: number }[] {
  const sorted = [...rows].filter((r) => r.total > 0).sort((a, b) => a.price - b.price);
  if (!sorted.length || !(step > 0)) return [];
  const pocRow = sorted.reduce((a, r) => (r.total > a.total ? r : a), sorted[0]);
  const cut = pocRow.total * Math.min(1, Math.max(0, frac));
  const zones: { lo: number; hi: number; poc: number; volume: number }[] = [];
  let cur: { lo: number; hi: number; poc: number; volume: number } | null = null;
  for (const r of sorted) {
    if (r.total < cut) { cur = null; continue; }
    if (cur && Math.abs(r.price - cur.hi - step) < step * 1e-6) {
      cur.hi = r.price; cur.volume += r.total;
      if (r.total > (sorted.find((x) => x.price === cur!.poc)?.total ?? 0)) cur.poc = r.price;
    } else {
      cur = { lo: r.price, hi: r.price, poc: r.price, volume: r.total };
      zones.push(cur);
    }
  }
  return zones;
}
