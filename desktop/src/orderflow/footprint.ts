// ATAS-style footprint (cluster) maths, pure and unit-tested: cluster display modes, per-bar
// value area (70% of volume around the POC), diagonal-imbalance inputs, and the honest
// data-source label (real exchange tick vs futures proxy for spot FX/gold vs sim/replay).
// Rendering lives in OrderFlow.tsx on canvas; nothing here touches React, so a fast tick
// stream never re-renders the panel — derived per-bar values are cached in a WeakMap keyed by
// the bar object itself (the model replaces a bar object when it updates, which invalidates
// exactly that bar's cache entry; closed bars are never recomputed).
import { imbalances, type FpBar } from './model.ts';

/** Cluster cell contents, ATAS naming: Bid x Ask / Delta / Volume / Profile (volume bars). */
export type ClusterMode = 'bidask' | 'delta' | 'volume' | 'profile';
export const CLUSTER_MODES: [ClusterMode, string][] = [
  ['bidask', 'Bid × Ask'], ['delta', 'Delta'], ['volume', 'Volume'], ['profile', 'Profile'],
];
export function parseClusterMode(raw: string | null): ClusterMode {
  return CLUSTER_MODES.some(([m]) => m === raw) ? (raw as ClusterMode) : 'bidask';
}

export interface ValueArea { poc: number; vah: number; val: number; pocVol: number; vaVol: number; total: number }

/** Per-bar value area: expand from the POC row, each step taking the heavier of the two rows
 *  above vs the two rows below (classic market-profile rule), until >= pct of bar volume is
 *  inside. Rows are the bar's traded rows only; gaps in price do not invent volume. */
export function barValueArea(bar: FpBar, pct = 0.7): ValueArea | null {
  const rows: [number, number][] = []; // [price, totalVol], ascending
  for (let i = 0; i + 2 < bar.rows.length; i += 3) {
    const v = bar.rows[i + 1] + bar.rows[i + 2];
    if (v > 0) rows.push([bar.rows[i], v]);
  }
  if (!rows.length) return null;
  rows.sort((a, b) => a[0] - b[0]);
  const total = rows.reduce((a, r) => a + r[1], 0);
  let pocI = 0;
  for (let i = 1; i < rows.length; i++) if (rows[i][1] > rows[pocI][1]) pocI = i;
  let lo = pocI, hi = pocI, inside = rows[pocI][1];
  const target = total * Math.min(1, Math.max(0, pct));
  while (inside < target && (lo > 0 || hi < rows.length - 1)) {
    const up = (rows[hi + 1]?.[1] ?? 0) + (rows[hi + 2]?.[1] ?? 0);
    const dn = (rows[lo - 1]?.[1] ?? 0) + (rows[lo - 2]?.[1] ?? 0);
    // at an edge, take whichever side still has rows; otherwise the heavier pair
    if (hi >= rows.length - 1 || (lo > 0 && dn > up)) {
      const take = Math.min(2, lo);
      for (let k = 0; k < take; k++) inside += rows[--lo][1];
    } else {
      const take = Math.min(2, rows.length - 1 - hi);
      for (let k = 0; k < take; k++) inside += rows[++hi][1];
    }
  }
  return { poc: rows[pocI][0], vah: rows[hi][0], val: rows[lo][0], pocVol: rows[pocI][1], vaVol: inside, total };
}

/** Bar delta as a share of bar volume, -100..100 (0 for an empty bar). ATAS shows this under
 *  the cluster; a big |Δ%| with little price progress is the absorption tell. */
export function deltaPct(bar: FpBar): number {
  return bar.volume > 0 ? Math.max(-100, Math.min(100, (bar.delta / bar.volume) * 100)) : 0;
}

/** Minimum diagonal-imbalance volume: a fixed ratio alone flags 0.001-vs-0 prints all over a
 *  quiet bar. Require the heavy side to also be at least `frac` of the bar's heaviest row. */
export function imbalanceMinVol(bar: FpBar, frac = 0.05): number {
  let maxRow = 0;
  for (let i = 0; i + 2 < bar.rows.length; i += 3) maxRow = Math.max(maxRow, bar.rows[i + 1] + bar.rows[i + 2]);
  return maxRow * frac;
}

export interface BarDerived {
  va: ValueArea | null;
  buyImb: Set<number>;  // rows with a buy (ask-side) diagonal imbalance
  sellImb: Set<number>; // rows with a sell (bid-side) diagonal imbalance
  maxRow: number;       // heaviest row total, for colour scaling
  maxAbsDelta: number;  // heaviest |ask-bid| row, for delta-mode scaling
}

const cache = new WeakMap<FpBar, { step: number; ratio: number; d: BarDerived }>();

/** Cached per-bar derived values. Same bar object + same step/ratio => same object back,
 *  so the canvas loop does zero footprint maths for bars that have not changed. */
export function barDerived(bar: FpBar, step: number, ratio: number): BarDerived {
  const hit = cache.get(bar);
  if (hit && hit.step === step && hit.ratio === ratio) return hit.d;
  let maxRow = 0, maxAbsDelta = 0;
  for (let i = 0; i + 2 < bar.rows.length; i += 3) {
    maxRow = Math.max(maxRow, bar.rows[i + 1] + bar.rows[i + 2]);
    maxAbsDelta = Math.max(maxAbsDelta, Math.abs(bar.rows[i + 2] - bar.rows[i + 1]));
  }
  const { buy, sell } = imbalances(bar, step, ratio, imbalanceMinVol(bar));
  const d: BarDerived = { va: barValueArea(bar), buyImb: buy, sellImb: sell, maxRow, maxAbsDelta };
  cache.set(bar, { step, ratio, d });
  return d;
}

/** Unfinished auction at a bar extreme: both sides traded at the high (or low) row, so the
 *  auction never finished there. The engine overlay tracks these until price trades through;
 *  this is the same test for one bar (used for the forming bar's marker). */
export function unfinishedEdges(bar: FpBar, step: number): ('high' | 'low')[] {
  if (!bar.trades) return [];
  const rowOf = (p: number) => Math.round(Math.floor(p / step + 1e-9) * step * 1e10) / 1e10;
  const hi = rowOf(bar.h), lo = rowOf(bar.l);
  const out: ('high' | 'low')[] = [];
  for (let i = 0; i + 2 < bar.rows.length; i += 3) {
    const p = bar.rows[i], both = bar.rows[i + 1] > 0 && bar.rows[i + 2] > 0;
    if (!both) continue;
    if (p === hi) out.push('high');
    if (p === lo && lo !== hi) out.push('low');
  }
  return out;
}

// ------------------------------------------------------------------------------------------------
// Honest source label. Spot FX and spot gold have no central tape: there is no real tick
// footprint for EURUSD/XAUUSD spot, only a futures proxy (CME 6E, COMEX GC) whose basis vs the
// broker price moves. Crypto venues and futures DO have a real trade tape. The panel must say
// which one is on screen at all times, not only while following the chart.
export type SourceKind = 'real' | 'proxy' | 'sim' | 'replay' | 'unknown';
export interface SourceLabel { kind: SourceKind; text: string; title: string }

const VENUE: Record<string, string> = {
  'binance-futures': 'Binance Futures', 'binance-spot': 'Binance Spot',
  'bybit-linear': 'Bybit Linear', 'bybit-spot': 'Bybit Spot',
  'okx-swap': 'OKX Swap', 'okx-spot': 'OKX Spot', rithmic: 'Rithmic',
};
/** CME/COMEX/NYMEX roots whose spot twin (FX, gold, oil, index CFD) is what the chart trades. */
const FUTURES_PROXY: Record<string, string> = {
  GC: 'COMEX gold futures — not XAUUSD spot', SI: 'COMEX silver futures — not XAGUSD spot',
  CL: 'NYMEX WTI futures — not spot oil', ES: 'CME S&P 500 futures — not the index CFD',
  NQ: 'CME Nasdaq-100 futures — not the index CFD', YM: 'CBOT Dow futures — not the index CFD',
  '6E': 'CME euro futures — not EURUSD spot', '6B': 'CME pound futures — not GBPUSD spot',
  '6J': 'CME yen futures — not USDJPY spot', '6A': 'CME Aussie futures — not AUDUSD spot',
  '6C': 'CME Canadian-dollar futures — not USDCAD spot', '6S': 'CME Swiss-franc futures — not USDCHF spot',
};

export function sourceLabel(source: string, symbol: string): SourceLabel {
  const sym = (symbol || '').toUpperCase();
  if (source === 'sim') return { kind: 'sim', text: `Simulated flow · ${sym}`, title: 'Simulator data — not a real market tape. For layout/testing only.' };
  if (source === 'replay') return { kind: 'replay', text: `Replay · recorded tape`, title: 'Recorded/backfilled trades replayed in session time — real prints, not live.' };
  if (source === 'rithmic') {
    const proxy = FUTURES_PROXY[sym.replace(/[^A-Z0-9].*$/, '')] || FUTURES_PROXY[sym];
    if (proxy) return {
      kind: 'proxy', text: `⚠ Proxy flow · ${sym} ${proxy.split(' — ')[0]}`,
      title: `Real futures tick tape (${proxy}). Spot FX/gold has no central tape, so this futures ` +
        'footprint is a proxy: the basis vs your broker price moves — read levels as flow, never as order prices.',
    };
    return { kind: 'real', text: `● Real tick · ${sym} futures (Rithmic)`, title: 'Real futures trade tape via Rithmic.' };
  }
  const venue = VENUE[source];
  if (venue) return {
    kind: 'real', text: `● Real tick · ${venue} ${sym}`,
    title: `Real exchange trade tape (${venue} aggregated trades): every footprint cell is actual ` +
      'aggressor volume on this venue. It is this venue only, not a consolidated tape.',
  };
  return { kind: 'unknown', text: `⚠ Unverified source · ${source} ${sym}`, title: 'Unknown order-flow source — treat this flow as unverified until its source is known.' };
}
