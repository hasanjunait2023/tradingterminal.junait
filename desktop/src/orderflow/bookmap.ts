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

/** Depth strip points for a time window, thinned BEFORE any point is computed: binary-search
 *  the window, stride to at most `max` bucket-last columns, and only then run depthPoint.
 *  The strip redraws on the live frame cadence, so computing a point for every held column
 *  (3600, each summing its sizes when the column carries no engine depth) and thinning after
 *  was per-frame work proportional to history, not to pixels. Same bucket-last points as
 *  thinDepth(depthSeries(...)), bounded by `max`. */
export function depthSeriesWindow(heat: HeatCol[], fromT: number, toT: number, max = 480): DepthPoint[] {
  if (!(max > 0)) return [];
  const [i0, i1] = visibleRange(heat, fromT, toT);
  const n = i1 - i0;
  if (n <= 0) return [];
  const stride = Math.max(1, Math.ceil(n / max));
  const out: DepthPoint[] = [];
  for (let s = i0; s < i1; s += stride) out.push(depthPoint(heat[Math.min(i1 - 1, s + stride - 1)]));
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

/** Maximal evenly-spaced runs [start, end) inside [i0, i1), split at disconnect gaps.
 *  The panel draws one drawImage per run: a single gap in a 3600-column view used to flip
 *  the whole heatmap to one drawImage per column on every live frame until the gap scrolled
 *  out — the overload never recovered on its own. Runs keep the no-smear guarantee (nothing
 *  is stretched across a gap) at O(runs) draw calls. */
export function heatRuns(heat: HeatCol[], i0: number, i1: number, everyMs: number): [number, number][] {
  if (i1 <= i0) return [];
  const limit = Math.max(everyMs * 1.6, 1);
  const runs: [number, number][] = [];
  let start = i0;
  for (let k = i0 + 1; k < i1; k++) {
    if (heat[k].t - heat[k - 1].t > limit) { runs.push([start, k]); start = k; }
  }
  runs.push([start, i1]);
  return runs;
}

export interface HeatRaster {
  data: Uint8ClampedArray; width: number; height: number;
  /** true only when Gaussian smoothing actually blurred this raster. False when sigma is off,
   *  no scratch was supplied, or the visible grid exceeds SMOOTH_MAX_CELLS — callers must
   *  label the display from this flag, never from the requested sigma alone. */
  smoothed: boolean;
  /** Columns merged into each raster column (1 = exact). >1 only when the visible grid
   *  exceeds RASTER_MAX_CELLS: the brightest (largest) size in each bucket is kept, so a
   *  wall is never averaged away, and hover still reads the exact recorded cell. Callers
   *  must label the display from this, like `smoothed`. */
  stride: number;
}

/** Cap on visible cells (columns x rows) for the smoothing scratch grids. This is a lag
 *  budget, not just a memory bound: the blur runs on the UI thread every time a heatmap
 *  column lands (~every 500 ms), and at the old 1.5M cap it measured ~0.6 s per raster —
 *  a visible freeze twice a second. 250k cells keeps the worst-case blur an order of
 *  magnitude under the column cadence; a larger view draws exact cells instead and the
 *  hover label says smoothing was not applied (HeatRaster.smoothed). */
export const SMOOTH_MAX_CELLS = 250_000;

/** Cap on raster cells (columns x rows) for the exact display. Zoomed fully out at the
 *  smallest row height the visible grid reaches ~3600 x 337 = 1.2M cells, and the raster
 *  re-runs on every new column (~500 ms) on the UI thread — measured ~100 ms of Math.pow
 *  per raster on the dev VM, plus a 4.6 MB putImageData, starving input and the chart's
 *  candle paint beside it. Above the cap, columns are max-merged in buckets (stride > 1,
 *  brightest kept, hover exact, label says so) so the raster, its buffer and the scratch
 *  grids stay bounded whatever the zoom; zooming back in recovers exact columns at once.
 *  A normal view (~600 x 90 = 54k) is far under the cap and unchanged. */
export const RASTER_MAX_CELLS = 400_000;

/** Reusable scratch for Gaussian smoothing (two bounded intensity grids). */
export interface HeatScratch { grid: Float32Array; tmp: Float32Array }
export const newHeatScratch = (): HeatScratch => ({ grid: new Float32Array(0), tmp: new Float32Array(0) });

// Display intensity k = floor(255 * min(1, size/scale)^0.6), precomputed over 8192 ratio
// buckets so the raster loop does no Math.pow per cell (pow was the measured hot spot).
// Monotonic, saturates at the scale exactly like the formula, and quantizes the ratio far
// finer than the 255 output levels except within 1/8192 of zero (invisible either way).
// Display only: hover reads the exact recorded size, never this table.
const INTENSITY_STEPS = 8192;
const INTENSITY = (() => {
  const t = new Uint8Array(INTENSITY_STEPS + 1);
  for (let i = 0; i <= INTENSITY_STEPS; i++) t[i] = Math.floor(255 * Math.pow(i / INTENSITY_STEPS, 0.6));
  return t;
})();
const intensityK = (size: number, invScale: number): number =>
  INTENSITY[Math.min(INTENSITY_STEPS, Math.floor(size * invScale * INTENSITY_STEPS))];

/** Rasterize columns [i0,i1) into RGBA rows (row 0 = topRow). Reuses `reuse` when the size
 *  matches, so steady-state frames allocate nothing. Worker-safe: no DOM access.
 *  opts.smoothSigma > 0 applies a separable Gaussian blur to the DISPLAY intensity only
 *  (Bookmap-style); the underlying column sizes are never modified, so hover still reads the
 *  exact resting size of the unsmoothed cell. opts.everyMs splits column buckets at
 *  disconnect gaps, so an aggregated bucket never merges liquidity across a gap. */
export function rasterizeHeat(heat: HeatCol[], i0: number, i1: number, topRow: number, step: number,
  nRows: number, scale: number, lut: Uint8ClampedArray, reuse?: HeatRaster | null,
  opts: { smoothSigma?: number; scratch?: HeatScratch; everyMs?: number; maxCells?: number } = {}): HeatRaster {
  const cols = Math.max(0, i1 - i0), height = Math.max(0, nRows);
  const maxCells = opts.maxCells && opts.maxCells > 0 ? opts.maxCells : RASTER_MAX_CELLS;
  // Overload recovery: merge columns until the raster fits the cell budget. Rows are the
  // price axis the user zoomed to, so they are never merged; if rows alone exceed the
  // budget (not reachable from a canvas-sized window) one column is the floor.
  const maxCols = height > 0 ? Math.max(1, Math.floor(maxCells / height)) : cols;
  const stride = cols > maxCols ? Math.ceil(cols / maxCols) : 1;
  const runs: [number, number][] = cols === 0 ? []
    : opts.everyMs && opts.everyMs > 0 ? heatRuns(heat, i0, i1, opts.everyMs) : [[i0, i1]];
  let width = 0;
  for (const [a, b] of runs) width += Math.ceil((b - a) / stride);
  const data = reuse && reuse.width === width && reuse.height === height
    ? reuse.data : new Uint8ClampedArray(width * height * 4);
  const sigma = clampSigma(opts.smoothSigma ?? 0);
  // Max-size grid (not intensity): merging buckets/coarser rows keeps the largest size with
  // a plain compare per input cell, and intensity is computed once per OUTPUT cell. The
  // grid path writes every output cell below, so only the direct path needs the clear.
  const grid = intensityGrid(width, height, opts.scratch);
  if (!grid) data.fill(0);
  const inv = scale > 0 ? 1 / scale : 1;
  let bucket0 = 0;
  for (const [a, b] of runs) {
    for (let k = a; k < b; k++) {
      const c = heat[k];
      const x = bucket0 + Math.floor((k - a) / stride);
      // row of sizes[j] is round((topRow - (base + j*colStep)) / step); colStep == step normally
      const ratio = c.step / step;
      const topJ = (topRow - c.base) / step;
      // only the slice of the column that lands in the visible rows (band is ~301 rows,
      // the window often ~90) — off-window liquidity costs nothing
      const jLo = Math.max(0, Math.floor((topJ - height) / ratio));
      const jHi = Math.min(c.sizes.length - 1, Math.ceil(topJ / ratio));
      // Normal case (column step == display step, row-aligned base): row is exact integer
      // arithmetic, no Math.round per cell in the hot loop.
      const aligned = ratio === 1 && Number.isInteger(topJ);
      for (let j = jLo; j <= jHi; j++) {
        const s = c.sizes[j];
        if (!(s > 0)) continue;
        const r = aligned ? topJ - j : Math.round(topJ - j * ratio);
        if (r < 0 || r >= height) continue;
        if (grid) { const gi = r * width + x; if (s > grid[gi]) grid[gi] = s; continue; }
        const kk = intensityK(s, inv);
        const o = (r * width + x) * 4, l = kk * 4;
        // merged bucket / coarser column landing two sizes on one cell: keep the brighter
        if (data[o + 3] > lut[l + 3] && data[o] + data[o + 1] + data[o + 2] > lut[l] + lut[l + 1] + lut[l + 2]) continue;
        data[o] = lut[l]; data[o + 1] = lut[l + 1]; data[o + 2] = lut[l + 2]; data[o + 3] = lut[l + 3];
      }
    }
    bucket0 += Math.ceil((b - a) / stride);
  }
  let smoothed = false;
  if (grid && opts.scratch) {
    smoothed = sigma > 0.05 && width * height <= SMOOTH_MAX_CELLS;
    if (smoothed) {
      if (opts.scratch.tmp.length < width * height) opts.scratch.tmp = new Float32Array(width * height);
      for (let i = 0; i < width * height; i++) grid[i] = intensityK(grid[i], inv) / 255;
      smoothIntensity(grid, width, height, sigma, opts.scratch.tmp);
      for (let i = 0; i < width * height; i++) {
        const kk = Math.min(255, Math.floor(grid[i] * 255));
        const o = i * 4, l = kk * 4;
        data[o] = lut[l]; data[o + 1] = lut[l + 1]; data[o + 2] = lut[l + 2]; data[o + 3] = lut[l + 3];
      }
    } else {
      const invSteps = inv * INTENSITY_STEPS;
      for (let i = 0; i < width * height; i++) {
        const kk = INTENSITY[Math.min(INTENSITY_STEPS, Math.floor(grid[i] * invSteps))];
        const o = i * 4, l = kk * 4;
        data[o] = lut[l]; data[o + 1] = lut[l + 1]; data[o + 2] = lut[l + 2]; data[o + 3] = lut[l + 3];
      }
    }
  }
  return { data, width, height, smoothed, stride };
}

function intensityGrid(width: number, height: number, scratch?: HeatScratch): Float32Array | null {
  // Bounded by the raster budget: beyond it (rows alone over budget, or no scratch) the
  // direct LUT path draws instead — exact cells, hover unaffected, nothing unbounded.
  const n = width * height;
  if (!scratch || n === 0 || n > RASTER_MAX_CELLS) return null;
  if (scratch.grid.length < n) scratch.grid = new Float32Array(n); // tmp grows only if a blur runs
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

// Background dimming (Bookmap-style): fade the heat raster toward the panel background so
// bubbles/walls/last-price read first. Display only — the recorded sizes never change, so
// hover still shows the exact resting volume, and the legend is drawn from the SAME dimmed
// palette + scale the raster used. One dim value feeds raster cache key, hover label and
// legend in the panel, so the three can never drift apart (no stale raster after a change).
export const DIM_LEVELS = [0, 0.25, 0.5, 0.75] as const;
export function clampDim(dim: number): number {
  return Number.isFinite(dim) ? Math.min(0.9, Math.max(0, dim)) : 0;
}
export function parseDim(raw: string | null): number {
  const n = Number(raw);
  return (DIM_LEVELS as readonly number[]).includes(n) ? n : 0; // off unless a known level was stored
}

/** Palette with every entry's alpha scaled by (1 - dim): dim 0 returns the input unchanged
 *  (same reference, zero cost on the default path); dim > 0 returns a fresh 256-entry LUT.
 *  RGB is untouched, so hue order (legend reading) is preserved at every dim level. */
export function dimmedLut(lut: Uint8ClampedArray, dim: number): Uint8ClampedArray {
  const d = clampDim(dim);
  if (d <= 0) return lut;
  const out = new Uint8ClampedArray(lut);
  const keep = 1 - d;
  for (let i = 3; i < out.length; i += 4) out[i] = Math.round(out[i] * keep);
  return out;
}

/** Legend stops for the dimmed palette: `n` evenly spaced RGBA samples (low→high intensity)
 *  from the exact LUT the raster used, so the legend can never show undimmed colours over a
 *  dimmed raster. Bounded: n is clamped to 2..16. */
export function legendStops(lut: Uint8ClampedArray, dim: number, n = 8): string[] {
  const d = dimmedLut(lut, dim);
  const count = Math.min(16, Math.max(2, Math.floor(n) || 2));
  const entries = Math.floor(d.length / 4);
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const e = Math.round((i / (count - 1)) * (entries - 1)) * 4;
    out.push(`rgba(${d[e]},${d[e + 1]},${d[e + 2]},${(d[e + 3] / 255).toFixed(3)})`);
  }
  return out;
}

/** Legend caption for the heat scale: exact top-of-scale size (p97), dim state when on.
 *  Pure so OrderFlow can cache label+measured width per (scale, dim) instead of building
 *  the string and measuring text on every draw frame. */
export function legendLabel(scale: number, dim: number): string {
  return `0 \u2192 ${fmtExactQty(scale)} (p97, saturates above; hover = exact)${dim > 0 ? ` \u00b7 dim ${Math.round(dim * 100)}%` : ''}`;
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
  pre?: boolean;        // preloaded recorded column (sampled before the panel opened)
  preProxy?: boolean;   // that recorded book is a futures proxy (Rithmic), not spot/FX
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
  return { t: c.t, price: rowPrice, size: c.sizes[j] || 0, side, ...(c.pre ? { pre: true, ...(c.preProxy ? { preProxy: true } : {}) } : {}) };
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
  smoothSigma = 0, smoothApplied = clampSigma(smoothSigma) > 0.05, stride = 1, dim = 0): [string, string] {
  const kind = book ? book.badge : 'BOOK SOURCE UNKNOWN';
  // Label from what the raster actually did (HeatRaster.smoothed / .stride), not the
  // requested sigma: above the cell caps smoothing is skipped and columns are aggregated,
  // and the label must say which, never claim an exact display that was merged.
  const sigma = clampSigma(smoothSigma);
  const aggregated = stride > 1
    ? ` · display aggregates ${stride} columns (brightest kept), value is exact cell` : '';
  const smooth = sigma <= 0.05 ? ''
    : smoothApplied ? ` · display smoothed σ${sigma.toFixed(1)}, value is exact cell`
    : ` · smoothing σ${sigma.toFixed(1)} requested but not applied to this view (too large), ` +
      (aggregated ? 'value is exact cell' : 'display and value are exact');
  const d = clampDim(dim);
  const dimmed = d > 0 ? ` · display dimmed ${Math.round(d * 100)}%, value is exact cell` : '';
  if (!cell) return ['No recorded book column here (gap or outside the band)', `${kind}${smooth}${aggregated}${dimmed}`];
  const time = new Date(cell.t).toTimeString().slice(0, 8);
  const side = cell.side === 'unknown' ? '' : ` · ${cell.side.toUpperCase()}`;
  // Preloaded columns are the recorded book, but they were not live-sampled by
  // this panel — say so beside the real/proxy kind, never instead of it. A proxy
  // prime (Rithmic futures for FX/gold) names itself proxy again here.
  const pre = !cell.pre ? '' : cell.preProxy
    ? ' · preloaded recorded PROXY book (futures proxy, not spot/FX; sampled before this panel opened, not live)'
    : ' · preloaded recorded book (sampled before this panel opened, not live)';
  return [
    `${time} @ ${cell.price.toFixed(dec)} · resting ${fmtExactQty(cell.size)} exact${side}`,
    `${kind}${pre}${smooth}${aggregated}${dimmed}`,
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
