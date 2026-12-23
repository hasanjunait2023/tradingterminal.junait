// Bookmap-style liquidity heatmap helpers: what kind of book is on screen (a real venue book
// vs a proxy for the chart instrument), the depth-history series behind the strip under the
// heatmap, liquidity-wall labels, and the heat rasterizer. Pure and unit-tested; the panel
// only paints. The rasterizer is allocation-reusing and cache-keyed by the caller so a
// time-scroll frame is one drawImage, never a re-raster (no lag on a fast book).
import type { HeatCol } from './model.ts';
import type { Wall } from './analytics.ts';

// ------------------------------------------------------------------------------------------------
// Book kind: never let a proxy book read as the broker instrument, and never call a real
// crypto venue book "fake" just because it proxies the chart symbol. Both truths are stated.

export type BookKind = 'real' | 'proxy' | 'sim' | 'replay' | 'unknown';

export interface BookInfo {
  kind: BookKind;
  /** short badge for the panel bar / canvas corner, e.g. "REAL BOOK · Binance USD-M BTCUSDT" */
  badge: string;
  /** one plain sentence for the banner / tooltip */
  detail: string;
  /** true when a warning banner should show (proxy, simulated, replay) */
  warn: boolean;
}

const VENUE_LABEL: Record<string, string> = {
  'binance-futures': 'Binance USD-M futures',
  'binance-spot': 'Binance spot',
  'bybit-linear': 'Bybit USDT perp',
  'bybit-spot': 'Bybit spot',
  'okx-swap': 'OKX USDT swap',
  'okx-spot': 'OKX spot',
  rithmic: 'Rithmic (CME/COMEX/NYMEX futures)',
};

/** Well-known futures roots that proxy an FX/gold/oil/index chart symbol. */
const FUTURES_PROXY: Record<string, string> = {
  GC: 'XAUUSD gold spot/CFD', SI: 'XAGUSD silver spot/CFD', CL: 'USOIL/WTI spot/CFD',
  '6E': 'EURUSD spot', '6B': 'GBPUSD spot', '6J': 'USDJPY spot', '6A': 'AUDUSD spot',
  '6C': 'USDCAD spot', '6S': 'USDCHF spot', NQ: 'NAS100/US100 CFD', ES: 'SPX500/US500 CFD',
  YM: 'US30 CFD', RTY: 'US2000 CFD', HG: 'copper spot/CFD', NG: 'natural-gas CFD',
};

export function classifyBook(source: string, symbol: string,
  opts: { chart?: string; proxy?: boolean; note?: string } = {}): BookInfo {
  const src = String(source || '').toLowerCase();
  const sym = String(symbol || '').toUpperCase();
  const chart = opts.chart ? String(opts.chart).toUpperCase() : '';
  if (src === 'sim') {
    return { kind: 'sim', badge: `SIMULATED BOOK · ${sym || 'SIM'}`, warn: true,
      detail: 'Simulated test data — not a real order book. Walls and depth here prove nothing about a market.' };
  }
  if (src === 'replay') {
    return { kind: 'replay', badge: `REPLAY BOOK · ${sym || 'recorded session'}`, warn: true,
      detail: 'Recorded session replay — the book as it was then, not live liquidity.' };
  }
  if (src === 'rithmic') {
    const root = sym.replace(/[^A-Z0-9].*$/, '').slice(0, 3);
    const proxies = FUTURES_PROXY[sym] || FUTURES_PROXY[root];
    const forWhat = chart ? `${chart}` : proxies;
    return { kind: 'proxy', badge: `PROXY BOOK · ${sym} futures via Rithmic`, warn: true,
      detail: `Real ${sym} futures book${opts.note ? ` (${opts.note})` : ''}, shown as a proxy` +
        `${forWhat ? ` for ${forWhat}` : ' for the spot/CFD chart'} — it is not spot and not your broker price. ` +
        'The basis (futures minus broker) moves, so read walls/depth as flow levels, never as order prices.' };
  }
  const venue = VENUE_LABEL[src];
  if (venue) {
    // A real, live venue order book. If it follows a broker chart symbol it still proxies
    // that instrument (BTCUSD CFD vs BTCUSDT perp), and that half must be said too.
    const proxyNote = opts.proxy && chart && chart !== sym
      ? ` It proxies chart ${chart} (different instrument/venue — basis moves), so levels are flow, not broker order prices.`
      : '';
    return { kind: 'real', badge: `REAL BOOK · ${venue} ${sym}`, warn: !!proxyNote,
      detail: `Real live order book from ${venue} for ${sym} (public depth stream, sequence-checked).${proxyNote}` };
  }
  return { kind: 'unknown', badge: `BOOK · ${src || '?'} ${sym}`.trim(), warn: true,
    detail: 'Unknown order-flow source — treat this book as unverified until its source is known.' };
}

// ------------------------------------------------------------------------------------------------
// Depth history: total resting bid/ask size inside the heatmap band, per sampled column.
// New engine columns carry depth=[mid, bidTotal, askTotal]; older/replay columns are derived
// from the merged sizes (the band is centred on mid, so rows below centre are bids).

export interface DepthPoint { t: number; mid: number; bid: number; ask: number; imbalance: number }

export function depthPoint(c: HeatCol): DepthPoint {
  if (c.depth && c.depth.length >= 3) {
    const [mid, bid, ask] = c.depth;
    const tot = bid + ask;
    return { t: c.t, mid, bid, ask, imbalance: tot > 0 ? (bid - ask) / tot : 0 };
  }
  const n = c.sizes.length, centre = (n - 1) / 2;
  let bid = 0, ask = 0;
  for (let i = 0; i < n; i++) {
    if (i < centre) bid += c.sizes[i];
    else if (i > centre) ask += c.sizes[i];
    else { bid += c.sizes[i] / 2; ask += c.sizes[i] / 2; }
  }
  const tot = bid + ask;
  return { t: c.t, mid: c.base + centre * c.step, bid, ask, imbalance: tot > 0 ? (bid - ask) / tot : 0 };
}

export function depthSeries(heat: HeatCol[], fromT = -Infinity, toT = Infinity): DepthPoint[] {
  const out: DepthPoint[] = [];
  for (const c of heat) if (c.t >= fromT && c.t <= toT) out.push(depthPoint(c));
  return out;
}

/** Downsample for the strip: at most `max` points, keeping the last point of each bucket. */
export function thinDepth(points: DepthPoint[], max = 480): DepthPoint[] {
  if (points.length <= max) return points;
  const stride = Math.ceil(points.length / max);
  const out: DepthPoint[] = [];
  for (let i = 0; i < points.length; i += stride) out.push(points[Math.min(points.length - 1, i + stride - 1)]);
  if (out[out.length - 1] !== points[points.length - 1]) out.push(points[points.length - 1]);
  return out;
}

// ------------------------------------------------------------------------------------------------
// Liquidity walls

export function wallLabel(w: Wall, nowMs: number, fmt: (q: number) => string, dec = 2): string {
  const heldS = Math.max(0, Math.round((nowMs - w.since_ms) / 1000));
  const held = !w.persistent ? 'new' : heldS >= 90 ? `held ${Math.round(heldS / 60)}m` : `held ${heldS}s`;
  return `${w.side === 'bid' ? 'BID' : 'ASK'} WALL ${w.price.toFixed(dec)} · ${fmt(w.size)} ×${w.ratio.toFixed(0)} median · ${held}`;
}

/** Largest walls first, at most `max`, one per price row (engine can repeat a row across polls). */
export function topWalls(walls: Wall[], max = 8): Wall[] {
  const seen = new Set<string>();
  return [...walls].sort((a, b) => b.size - a.size)
    .filter((w) => { const k = `${w.side}:${w.price}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .slice(0, max);
}

// ------------------------------------------------------------------------------------------------
// Heat raster: visible-range binary search, a robust colour scale computed only when a new
// column lands (never per frame), and a reusable RGBA buffer.

/** Index range [i0, i1) of columns whose time is in [fromT, toT]. Columns are time-sorted. */
export function visibleRange(heat: HeatCol[], fromT: number, toT: number): [number, number] {
  let lo = 0, hi = heat.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (heat[m].t < fromT) lo = m + 1; else hi = m; }
  const i0 = lo;
  hi = heat.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (heat[m].t <= toT) lo = m + 1; else hi = m; }
  return [i0, lo];
}

/** Colour scale: 97th percentile of nonzero sizes in the newest columns, stride-sampled so
 *  the sort stays small. One huge wall must not wash out the rest of the book. */
export function heatScale(heat: HeatCol[], i0: number, i1: number): number {
  const sample: number[] = [];
  const start = Math.max(i0, i1 - 180);
  const colStride = Math.max(2, Math.ceil((i1 - start) / 60)); // ~60 columns, ~4k samples max
  for (let k = start; k < i1; k += colStride) {
    const sizes = heat[k].sizes;
    for (let j = 0; j < sizes.length; j += 3) if (sizes[j] > 0) sample.push(sizes[j]);
  }
  if (!sample.length) return 1;
  sample.sort((a, b) => a - b);
  return sample[Math.min(sample.length - 1, Math.floor(0.97 * sample.length))] || 1;
}

/** True when columns are evenly spaced enough to stretch one raster across the time axis
 *  (a disconnect gap would smear liquidity across time it never stood in). */
export function uniformCols(heat: HeatCol[], i0: number, i1: number, everyMs: number): boolean {
  if (i1 - i0 < 2) return true;
  const limit = Math.max(everyMs * 1.6, 1);
  for (let k = i0 + 1; k < i1; k++) if (heat[k].t - heat[k - 1].t > limit) return false;
  return true;
}

export interface HeatRaster {
  data: Uint8ClampedArray; width: number; height: number;
  /** true only when Gaussian smoothing actually blurred this raster. False when sigma is off,
   *  no scratch was supplied, or the visible grid exceeds SMOOTH_MAX_CELLS — callers must
   *  label the display from this flag, never from the requested sigma alone. */
  smoothed: boolean;
}

/** Cap on visible cells (columns x rows) for the smoothing scratch grids. This is a lag
 *  budget, not just a memory bound: the blur runs on the UI thread every time a heatmap
 *  column lands (~every 500 ms), and at the old 1.5M cap it measured ~0.6 s per raster —
 *  a visible freeze twice a second. 250k cells keeps the worst-case blur an order of
 *  magnitude under the column cadence; a larger view draws exact cells instead and the
 *  hover label says smoothing was not applied (HeatRaster.smoothed). */
export const SMOOTH_MAX_CELLS = 250_000;

/** Reusable scratch for Gaussian smoothing (two bounded intensity grids). */
export interface HeatScratch { grid: Float32Array; tmp: Float32Array }
export const newHeatScratch = (): HeatScratch => ({ grid: new Float32Array(0), tmp: new Float32Array(0) });

/** Rasterize columns [i0,i1) into RGBA rows (row 0 = topRow). Reuses `reuse` when the size
 *  matches, so steady-state frames allocate nothing. Worker-safe: no DOM access.
 *  opts.smoothSigma > 0 applies a separable Gaussian blur to the DISPLAY intensity only
 *  (Bookmap-style); the underlying column sizes are never modified, so hover still reads the
 *  exact resting size of the unsmoothed cell. */
export function rasterizeHeat(heat: HeatCol[], i0: number, i1: number, topRow: number, step: number,
  nRows: number, scale: number, lut: Uint8ClampedArray, reuse?: HeatRaster | null,
  opts: { smoothSigma?: number; scratch?: HeatScratch } = {}): HeatRaster {
  const width = Math.max(0, i1 - i0), height = Math.max(0, nRows);
  const data = reuse && reuse.width === width && reuse.height === height
    ? reuse.data : new Uint8ClampedArray(width * height * 4);
  data.fill(0);
  const sigma = clampSigma(opts.smoothSigma ?? 0);
  const grid = sigma > 0 ? intensityGrid(width, height, opts.scratch) : null;
  const inv = scale > 0 ? 1 / scale : 1;
  for (let x = 0; x < width; x++) {
    const c = heat[i0 + x];
    // row of sizes[j] is round((topRow - (base + j*colStep)) / step); colStep == step normally
    const ratio = c.step / step;
    const topJ = (topRow - c.base) / step;
    // only the slice of the column that lands in the visible rows (band is ~301 rows,
    // the window often ~90) — off-window liquidity costs nothing
    const jLo = Math.max(0, Math.floor((topJ - height) / ratio));
    const jHi = Math.min(c.sizes.length - 1, Math.ceil(topJ / ratio));
    for (let j = jLo; j <= jHi; j++) {
      const s = c.sizes[j];
      if (!(s > 0)) continue;
      const r = Math.round(topJ - j * ratio);
      if (r < 0 || r >= height) continue;
      const inten = Math.pow(Math.min(1, s * inv), 0.6);
      if (grid) { const gi = r * width + x; if (inten > grid[gi]) grid[gi] = inten; continue; }
      const k = Math.min(255, Math.floor(inten * 255));
      const o = (r * width + x) * 4, l = k * 4;
      // a coarser column can land two sizes on one row: keep the brighter (larger) one
      if (data[o + 3] > lut[l + 3] && data[o] + data[o + 1] + data[o + 2] > lut[l] + lut[l + 1] + lut[l + 2]) continue;
      data[o] = lut[l]; data[o + 1] = lut[l + 1]; data[o + 2] = lut[l + 2]; data[o + 3] = lut[l + 3];
    }
  }
  if (grid && opts.scratch) {
    smoothIntensity(grid, width, height, sigma, opts.scratch.tmp);
    for (let i = 0; i < width * height; i++) {
      const k = Math.min(255, Math.floor(grid[i] * 255));
      if (!k) continue;
      const o = i * 4, l = k * 4;
      data[o] = lut[l]; data[o + 1] = lut[l + 1]; data[o + 2] = lut[l + 2]; data[o + 3] = lut[l + 3];
    }
  }
  return { data, width, height, smoothed: grid !== null && sigma > 0.05 };
}

function intensityGrid(width: number, height: number, scratch?: HeatScratch): Float32Array | null {
  // Bounded: visible columns x visible rows only; beyond the cap smoothing is skipped rather
  // than freezing the UI thread on the blur (exact cells still draw, hover is unaffected).
  const n = width * height;
  if (!scratch || n === 0 || n > SMOOTH_MAX_CELLS) return null;
  if (scratch.grid.length < n) { scratch.grid = new Float32Array(n); scratch.tmp = new Float32Array(n); }
  scratch.grid.fill(0, 0, n);
  return scratch.grid;
}

// ------------------------------------------------------------------------------------------------
// Gaussian smoothing (display only), exact-cell hover, and the ruler. All pure; the panel feeds
// them canvas coordinates converted through its view, and paints what they return. No React
// state is driven per tick or per mouse-move — hover/ruler live in refs and redraw via rAF.

export const SMOOTH_SIGMAS = [0.6, 1.0, 1.6] as const;
export function clampSigma(sigma: number): number {
  return Number.isFinite(sigma) ? Math.min(3, Math.max(0, sigma)) : 0;
}
export function parseSmoothSigma(raw: string | null): number {
  const n = Number(raw);
  return (SMOOTH_SIGMAS as readonly number[]).includes(n) ? n : 0; // off unless a known sigma was stored
}

/** Normalized 1-D Gaussian kernel, radius ceil(3σ) capped at 9 taps each side (bounded work). */
export function gaussianKernel(sigma: number): number[] {
  const s = clampSigma(sigma);
  if (s <= 0.05) return [1];
  const radius = Math.min(9, Math.ceil(3 * s));
  const k: number[] = [];
  let sum = 0;
  for (let i = -radius; i <= radius; i++) { const w = Math.exp(-(i * i) / (2 * s * s)); k.push(w); sum += w; }
  return k.map((w) => w / sum);
}

/** Separable Gaussian blur of a width×height intensity grid, in place. Edges renormalize by the
 *  in-bounds kernel weight, so a wall at the window edge does not darken. `tmp` must hold
 *  width*height floats. Sigma ~0 is the identity. */
export function smoothIntensity(grid: Float32Array, width: number, height: number, sigma: number, tmp: Float32Array): void {
  const k = gaussianKernel(sigma);
  if (k.length === 1 || width <= 0 || height <= 0) return;
  const radius = (k.length - 1) / 2;
  // Interior cells (the overwhelming majority) take a branch-free path: every tap is in
  // bounds and the normalized kernel sums to 1, so no per-tap bounds check and no divide.
  // Only the `radius`-wide border band renormalizes by its in-bounds weight. Same result,
  // several times cheaper — this runs on the UI thread per new heatmap column.
  const passH = (src: Float32Array, dst: Float32Array) => {
    const xIn1 = width - radius;
    for (let y = 0; y < height; y++) {
      const base = y * width;
      for (let x = 0; x < width; x++) {
        let acc = 0;
        if (x >= radius && x < xIn1) {
          for (let i = 0; i < k.length; i++) acc += src[base + x + i - radius] * k[i];
          dst[base + x] = acc;
        } else {
          let wsum = 0;
          for (let i = -radius; i <= radius; i++) {
            const xx = x + i;
            if (xx < 0 || xx >= width) continue;
            const w = k[i + radius];
            acc += src[base + xx] * w; wsum += w;
          }
          dst[base + x] = wsum > 0 ? acc / wsum : 0;
        }
      }
    }
  };
  const passV = (src: Float32Array, dst: Float32Array) => {
    const yIn1 = height - radius;
    for (let y = 0; y < height; y++) {
      const base = y * width;
      if (y >= radius && y < yIn1) {
        for (let x = 0; x < width; x++) {
          let acc = 0;
          for (let i = 0; i < k.length; i++) acc += src[base + (i - radius) * width + x] * k[i];
          dst[base + x] = acc;
        }
      } else {
        for (let x = 0; x < width; x++) {
          let acc = 0, wsum = 0;
          for (let i = -radius; i <= radius; i++) {
            const yy = y + i;
            if (yy < 0 || yy >= height) continue;
            const w = k[i + radius];
            acc += src[yy * width + x] * w; wsum += w;
          }
          dst[base + x] = wsum > 0 ? acc / wsum : 0;
        }
      }
    }
  };
  passH(grid, tmp);
  passV(tmp, grid);
}

// ------------------------------------------------------------------------------------------------
// Exact-cell hover: the resting size actually recorded in the column under the crosshair —
// never the smoothed display value, never interpolated across a disconnect gap.

export interface HeatCell {
  t: number;            // column time (ms)
  price: number;        // row low edge
  size: number;         // exact resting size in that cell (0 = nothing rested there)
  side: 'bid' | 'ask' | 'mid' | 'unknown';
}

/** Cell containing (timeMs, price), or null when no column covers that time (before the first
 *  column, after the last column's interval, or inside a gap) or the price is outside the
 *  column's band. A column covers [t, t + everyMs). */
export function heatCellAt(heat: HeatCol[], timeMs: number, price: number, everyMs: number): HeatCell | null {
  if (!heat.length || !(everyMs > 0) || !Number.isFinite(timeMs) || !Number.isFinite(price)) return null;
  let lo = 0, hi = heat.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (heat[m].t <= timeMs) lo = m + 1; else hi = m; }
  const c = heat[lo - 1];
  if (!c || timeMs >= c.t + everyMs) return null; // gap / beyond the newest column: say nothing
  const j = Math.round((price - c.base) / c.step);
  if (j < 0 || j >= c.sizes.length) return null;
  const rowPrice = Math.round((c.base + j * c.step) * 1e10) / 1e10;
  if (Math.abs(rowPrice - price) > c.step / 2) return null;
  let side: HeatCell['side'] = 'unknown';
  if (c.depth && c.depth.length >= 3 && Number.isFinite(c.depth[0])) {
    const mid = c.depth[0];
    side = rowPrice + c.step <= mid ? 'bid' : rowPrice >= mid ? 'ask' : 'mid';
  }
  return { t: c.t, price: rowPrice, size: c.sizes[j] || 0, side };
}

/** Exact quantity for hover: full precision (grouped), unlike the rounded axis formatter. */
export function fmtExactQty(q: number): string {
  if (!Number.isFinite(q)) return '—';
  let s = String(Number(q.toPrecision(12)));
  // String() switches to exponent form for very large/small magnitudes (1e+21, 1e-7);
  // expand it so the hover always shows a plain grouped decimal, never "1e+21".
  const exp = /^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/.exec(s);
  if (exp) {
    const digits = exp[2] + (exp[3] ?? '');
    const point = exp[2].length + Number(exp[4]); // decimal point position within digits
    s = exp[1] + (point <= 0 ? `0.${'0'.repeat(-point)}${digits}`
      : point >= digits.length ? digits + '0'.repeat(point - digits.length)
      : `${digits.slice(0, point)}.${digits.slice(point)}`);
  }
  const [int, frac] = s.split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return frac ? `${grouped}.${frac}` : grouped;
}

/** Two hover lines: exact cell first, then the honest book kind (real vs proxy) and, when the
 *  display is smoothed, that the number is the exact unsmoothed cell. */
export function heatHoverLines(cell: HeatCell | null, book: BookInfo | null, dec: number,
  smoothSigma = 0, smoothApplied = clampSigma(smoothSigma) > 0.05): [string, string] {
  const kind = book ? book.badge : 'BOOK SOURCE UNKNOWN';
  // Label from what the raster actually did (HeatRaster.smoothed), not the requested sigma:
  // above the cell cap smoothing is skipped and the display is exact, and must say so.
  const sigma = clampSigma(smoothSigma);
  const smooth = sigma <= 0.05 ? ''
    : smoothApplied ? ` · display smoothed σ${sigma.toFixed(1)}, value is exact cell`
    : ` · smoothing σ${sigma.toFixed(1)} requested but not applied to this view (too large), display and value are exact`;
  if (!cell) return ['No recorded book column here (gap or outside the band)', `${kind}${smooth}`];
  const time = new Date(cell.t).toTimeString().slice(0, 8);
  const side = cell.side === 'unknown' ? '' : ` · ${cell.side.toUpperCase()}`;
  return [
    `${time} @ ${cell.price.toFixed(dec)} · resting ${fmtExactQty(cell.size)} exact${side}`,
    `${kind}${smooth}`,
  ];
}

// ------------------------------------------------------------------------------------------------
// Ruler: measure between two heatmap points (time + price). Display only.

export interface RulerPoint { t: number; price: number }
export interface RulerMeasure { dtMs: number; dPrice: number; rows: number; pct: number }

export function rulerMeasure(a: RulerPoint, b: RulerPoint, step: number): RulerMeasure {
  const dPrice = b.price - a.price;
  return {
    dtMs: b.t - a.t,
    dPrice,
    rows: step > 0 ? dPrice / step : 0,
    pct: a.price !== 0 ? (dPrice / Math.abs(a.price)) * 100 : 0,
  };
}

export function rulerLabel(a: RulerPoint, b: RulerPoint, step: number, dec: number): string {
  const m = rulerMeasure(a, b, step);
  const secs = Math.abs(m.dtMs) / 1000;
  const dt = secs >= 90 ? `${(secs / 60).toFixed(1)}m` : `${secs.toFixed(secs < 10 ? 1 : 0)}s`;
  const sign = m.dPrice > 0 ? '+' : m.dPrice < 0 ? '−' : '';
  return `${sign}${Math.abs(m.dPrice).toFixed(dec)} (${sign}${Math.abs(m.pct).toFixed(2)}% · ${sign}${Math.abs(m.rows).toFixed(0)} rows) · ${dt}`;
}
