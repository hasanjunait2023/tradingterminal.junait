// ATAS-style volume-profile-as-heatmap (clean-room): traded volume per price
// row x footprint-bar column, painted with the same heat palette/raster pattern
// as the Bookmap depth heatmap (bookmap.ts), but the cells are TRADED volume
// from the footprint bars the panel already holds — no new stream, no resting
// book. Pure functions; rendering stays on the one canvas in OrderFlow.tsx,
// cache-keyed like the depth raster, so a frame with no new bar is one
// drawImage and React never sees a tick.
//
// Honest labelling: the cells inherit the stream's kind — real traded volume
// on a crypto venue, futures-proxy volume for FX/gold (GC/6E…), sim/replay as
// labelled. Hover always shows the exact bid/ask cell and the volume badge, and
// says when columns merge several bars (display aggregation, volume preserved).

import { fmtExactQty, type BookInfo } from './bookmap.ts';

/** Panel modes. 'vpheat' is opt-in only: the default stays 'heatmap' and a
 *  stored value is honoured only when it is a known mode. */
export type OfMode = 'heatmap' | 'footprint' | 'tpo' | 'vpheat';
export const OF_MODES: readonly OfMode[] = ['heatmap', 'footprint', 'tpo', 'vpheat'];
export function parseOfMode(raw: string | null): OfMode {
  return (OF_MODES as readonly string[]).includes(raw ?? '') ? (raw as OfMode) : 'heatmap';
}

/** Bounded like the other order-flow caps (model.ts MAX_*): at most 240 time
 *  columns and 1024 price rows, and the raster never exceeds 240k cells
 *  (under bookmap's RASTER_MAX_CELLS). More bars than columns merge by
 *  summing adjacent bars — volume is preserved, never dropped, and the merge
 *  factor is reported so the panel can label it. */
export const VP_HEAT_MAX_COLS = 240;
export const VP_HEAT_MAX_ROWS = 1024;
export const VP_HEAT_MAX_CELLS = 240_000;

export interface VpHeatBar { t: number; rows: number[] } // rows: flat [price, bidVol, askVol, ...]

export interface VpHeatGrid {
  cols: number;
  rows: number; // price rows, row 0 = topRow (highest price), like rasterizeHeat
  topRow: number;
  step: number;
  colTimes: number[]; // start time of each column (first bar merged into it)
  colBars: number[]; // footprint bars merged into each column (1 = exact bar)
  bid: Float64Array; // cols*rows, index col*rows + row
  ask: Float64Array;
  /** Colour scale: p97 of nonzero cell totals (same robust rule as heatScale,
   *  so one huge print cannot wash out the rest). 1 when there is no volume. */
  scale: number;
  maxCell: number;
  total: number; // traded volume inside the visible price window
  merged: number; // max bars per column (>1 = display aggregates bars)
}

/** Build the price x time traded-volume grid for bars (oldest first) over the
 *  visible price window [topRow - (nRows-1)*step, topRow]. Rows outside the
 *  window are excluded (they are off-screen, like the profile columns).
 *  Degenerate input (no bars, bad step, empty window) yields an empty grid
 *  with scale 1 — never NaN, never a throw. */
export function vpHeatGrid(
  bars: readonly VpHeatBar[], topRow: number, step: number, nRows: number,
  maxCols: number = VP_HEAT_MAX_COLS,
): VpHeatGrid {
  const rows = Math.max(0, Math.min(VP_HEAT_MAX_ROWS, Math.floor(nRows) || 0));
  const empty: VpHeatGrid = {
    cols: 0, rows, topRow, step, colTimes: [], colBars: [],
    bid: new Float64Array(0), ask: new Float64Array(0),
    scale: 1, maxCell: 0, total: 0, merged: 1,
  };
  if (!bars.length || !(step > 0) || !Number.isFinite(topRow) || rows === 0) return empty;
  const colCap = Math.max(1, Math.min(
    Math.floor(maxCols) || VP_HEAT_MAX_COLS, VP_HEAT_MAX_COLS,
    Math.floor(VP_HEAT_MAX_CELLS / rows),
  ));
  const per = Math.max(1, Math.ceil(bars.length / colCap)); // bars merged per column
  const cols = Math.ceil(bars.length / per);
  const bid = new Float64Array(cols * rows);
  const ask = new Float64Array(cols * rows);
  const colTimes: number[] = new Array(cols);
  const colBars: number[] = new Array(cols).fill(0);
  let total = 0;
  for (let b = 0; b < bars.length; b++) {
    const col = Math.floor(b / per);
    if (colBars[col] === 0) colTimes[col] = bars[b].t;
    colBars[col]++;
    const r = bars[b].rows;
    const base = col * rows;
    for (let j = 0; j + 2 < r.length; j += 3) {
      const bv = r[j + 1], av = r[j + 2];
      if (!Number.isFinite(r[j]) || !Number.isFinite(bv) || !Number.isFinite(av) || bv < 0 || av < 0 || !(bv + av > 0)) continue;
      const row = Math.round((topRow - r[j]) / step);
      if (row < 0 || row >= rows) continue;
      // Guard against a price that is not on this step grid (step changed
      // mid-stream): only count it in the row it actually belongs to.
      if (Math.abs(topRow - row * step - r[j]) > step / 2) continue;
      bid[base + row] += bv;
      ask[base + row] += av;
      total += bv + av;
    }
  }
  // Robust scale + max over cell totals, stride-sampled so the sort stays
  // small on a full grid (same pattern as heatScale).
  const cells = cols * rows;
  const stride = Math.max(1, Math.ceil(cells / 8192));
  const sample: number[] = [];
  let maxCell = 0;
  for (let i = 0; i < cells; i++) {
    const tot = bid[i] + ask[i];
    if (tot > maxCell) maxCell = tot;
    if (tot > 0 && i % stride === 0) sample.push(tot);
  }
  let scale = 1;
  if (sample.length) {
    sample.sort((a, b) => a - b);
    scale = sample[Math.min(sample.length - 1, Math.floor(0.97 * sample.length))] || 1;
  }
  return {
    cols, rows, topRow, step, colTimes, colBars, bid, ask,
    scale, maxCell, total, merged: per,
  };
}

/** Display intensity 0..1 for a cell total: same ^0.6 curve as the depth
 *  raster, saturating at the scale. Zero/degenerate input is exactly 0. */
export function vpHeatIntensity(total: number, scale: number): number {
  if (!(total > 0) || !(scale > 0) || !Number.isFinite(total) || !Number.isFinite(scale)) return 0;
  return Math.pow(Math.min(1, total / scale), 0.6);
}

export interface VpHeatRaster { data: Uint8ClampedArray; width: number; height: number }

/** Rasterize the grid to RGBA through the shared heat palette LUT (row 0 =
 *  topRow). Reuses `reuse` when the size matches, so steady-state rebuilds
 *  allocate nothing. Display only — hover reads the exact grid cell. */
export function rasterizeVpHeat(
  grid: VpHeatGrid, lut: Uint8ClampedArray, reuse?: VpHeatRaster | null,
): VpHeatRaster {
  const { cols: width, rows: height } = grid;
  const data = reuse && reuse.width === width && reuse.height === height
    ? reuse.data : new Uint8ClampedArray(width * height * 4);
  const inv = grid.scale > 0 ? 1 / grid.scale : 0;
  for (let col = 0; col < width; col++) {
    const base = col * height;
    for (let row = 0; row < height; row++) {
      const tot = grid.bid[base + row] + grid.ask[base + row];
      const k = tot > 0 ? Math.round(vpHeatIntensity(tot, grid.scale) * 255) : 0;
      const o = (row * width + col) * 4;
      if (k === 0 || inv === 0) { data[o + 3] = 0; continue; }
      const l = k * 4;
      data[o] = lut[l]; data[o + 1] = lut[l + 1]; data[o + 2] = lut[l + 2]; data[o + 3] = lut[l + 3];
    }
  }
  return { data, width, height };
}

export interface VpHeatCell {
  t: number; // column start time (ms)
  bars: number; // footprint bars merged into this column
  price: number; // row low edge
  bid: number; ask: number; total: number; // exact traded volume in the cell
}

/** Exact cell at (column, price), or null outside the grid. A zero-volume
 *  cell inside the grid is a real answer (nothing traded there), not null. */
export function vpHeatCellAt(grid: VpHeatGrid, col: number, price: number): VpHeatCell | null {
  if (!Number.isInteger(col) || col < 0 || col >= grid.cols) return null;
  if (!(grid.step > 0) || !Number.isFinite(price)) return null;
  const row = Math.round((grid.topRow - price) / grid.step);
  if (row < 0 || row >= grid.rows) return null;
  const rowPrice = Math.round((grid.topRow - row * grid.step) * 1e10) / 1e10;
  if (Math.abs(rowPrice - price) > grid.step / 2) return null;
  const i = col * grid.rows + row;
  const bid = grid.bid[i], ask = grid.ask[i];
  return { t: grid.colTimes[col], bars: grid.colBars[col], price: rowPrice, bid, ask, total: bid + ask };
}

/** Badge wording for VP-heat mode: the cells are TRADED volume, not resting
 *  orders, so the corner/panel badge must not say BOOK (a screenshot would
 *  read as depth). Same kind + venue/symbol truth, volume noun. */
export function vpBadge(book: BookInfo | null): string {
  if (!book) return 'VOLUME SOURCE UNKNOWN';
  return book.badge.replace(/\bBOOK\b/, 'VOLUME');
}

/** Legend caption for the VP-heat scale: exact top-of-scale traded size (p97),
 *  merge factor when columns sum bars. Pure so OrderFlow can cache label +
 *  measured width per (scale, merged) instead of rebuilding/measuring per frame. */
export function vpLegendLabel(scale: number, merged: number): string {
  return `traded vol/bar cell 0 → ${fmtExactQty(scale)} (p97, saturates above; hover = exact)` +
    (merged > 1 ? ` · columns sum ${merged} bars` : '');
}

/** Two hover lines: exact traded cell first, then the honest stream kind
 *  (real venue volume vs FX/gold futures proxy vs sim/replay) and, when
 *  columns merge bars, that the value is the summed exact total. */
export function vpHeatHoverLines(cell: VpHeatCell | null, book: BookInfo | null, dec: number): [string, string] {
  const kind = vpBadge(book);
  if (!cell) return ['No footprint bar here (outside the loaded bars)', kind];
  const time = new Date(cell.t).toTimeString().slice(0, 8);
  const merged = cell.bars > 1 ? ` · column sums ${cell.bars} bars, value is exact total` : '';
  return [
    `${time} @ ${cell.price.toFixed(dec)} · traded ${fmtExactQty(cell.total)} exact ` +
      `(bid ${fmtExactQty(cell.bid)} x ask ${fmtExactQty(cell.ask)})`,
    `${kind}${merged}`,
  ];
}
