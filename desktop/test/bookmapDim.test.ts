import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DIM_LEVELS, clampDim, classifyBook, dimmedLut, heatCellAt, heatHoverLines, legendStops,
  legendLabel, parseDim, rasterizeHeat,
} from '../src/orderflow/bookmap.ts';
import { heatCacheKey } from '../src/orderflow/heatStaleModel.ts';
import { heatPalette, type HeatCol } from '../src/orderflow/model.ts';

const col = (t: number, sizes: number[], depth?: number[]): HeatCol =>
  ({ t, base: 90, step: 1, sizes, ...(depth ? { depth } : {}) });

test('dim levels: only known stored levels restore, anything else is off', () => {
  assert.deepEqual([...DIM_LEVELS], [0, 0.25, 0.5, 0.75]);
  assert.equal(parseDim('0.5'), 0.5);
  assert.equal(parseDim('0.33'), 0);      // unknown level never half-applies
  assert.equal(parseDim(null), 0);
  assert.equal(parseDim('junk'), 0);
  assert.equal(clampDim(-1), 0);
  assert.equal(clampDim(2), 0.9);         // never fully invisible
  assert.equal(clampDim(NaN), 0);
});

test('dimmedLut scales alpha only; dim 0 is the identical palette (zero-cost default)', () => {
  const lut = heatPalette();
  assert.equal(dimmedLut(lut, 0), lut);
  const half = dimmedLut(lut, 0.5);
  assert.notEqual(half, lut);
  for (let i = 0; i < lut.length; i += 4) {
    assert.deepEqual([half[i], half[i + 1], half[i + 2]], [lut[i], lut[i + 1], lut[i + 2]]); // hue preserved
    assert.equal(half[i + 3], Math.round(lut[i + 3] * 0.5));
  }
  assert.equal(lut[255 * 4 + 3], 255);    // input never mutated
});

test('raster dims with the palette while hover still reads the exact resting volume', () => {
  const heat = [col(0, [0, 100, 0], [91.5, 100, 0])];
  const bright = rasterizeHeat(heat, 0, 1, 92, 1, 3, 100, heatPalette());
  const dimmed = rasterizeHeat(heat, 0, 1, 92, 1, 3, 100, dimmedLut(heatPalette(), 0.75));
  const cellPx = (r: typeof bright) => r.data[(1 * r.width + 0) * 4 + 3]; // row of price 91
  assert.ok(cellPx(bright) > 200);
  assert.equal(cellPx(dimmed), Math.round(cellPx(bright) * 0.25));
  // exact hover value is identical at every dim level, and the label says display dimmed
  const cell = heatCellAt(heat, 10, 91, 500)!;
  assert.equal(cell.size, 100);
  const book = classifyBook('binance-futures', 'BTCUSDT');
  const [line, kind] = heatHoverLines(cell, book, 2, 0, false, 1, 0.75);
  assert.match(line, /resting 100 exact/);
  assert.match(kind, /REAL BOOK/);
  assert.match(kind, /display dimmed 75%, value is exact cell/);
  assert.doesNotMatch(heatHoverLines(cell, book, 2, 0, false, 1, 0)[1], /dimmed/);
  // proxy stays proxy under dimming — never relabelled real
  const proxy = heatHoverLines(cell, classifyBook('rithmic', 'GC', { chart: 'XAUUSD', proxy: true }), 2, 0, false, 1, 0.5);
  assert.match(proxy[1], /PROXY BOOK/);
  assert.match(proxy[1], /display dimmed 50%/);
  // gap hover also carries the dim label (no stale undimmed claim)
  assert.match(heatHoverLines(null, book, 2, 0, false, 1, 0.25)[1], /display dimmed 25%/);
});

test('legend stops come from the same dimmed palette as the raster', () => {
  const lut = heatPalette();
  const bright = legendStops(lut, 0, 8);
  const dimmed = legendStops(lut, 0.5, 8);
  assert.equal(bright.length, 8);
  assert.match(bright[7], /,1\.000\)$/);            // top stop fully opaque undimmed
  assert.match(dimmed[7], /,0\.502\)$/);            // …and half alpha (128/255) when dimmed 50%
  assert.equal(legendStops(lut, 0, 100).length, 16); // bounded
  assert.equal(legendStops(lut, 0, 1).length, 2);
});

test('dim change busts the raster cache key (no stale raster), same dim reuses it', () => {
  const base = {
    streamKey: 'binance-futures:BTCUSDT:60000:auto', generation: 1, heatRev: 7,
    heatEveryMs: 500, firstT: 0, lastT: 5000, count: 11, topRow: 92, step: 1,
    nRows: 3, scale: 100, smoothSigma: 0,
  };
  assert.equal(heatCacheKey({ ...base, dim: 0.5 }), heatCacheKey({ ...base, dim: 0.5 }));
  assert.notEqual(heatCacheKey({ ...base, dim: 0.5 }), heatCacheKey({ ...base, dim: 0 }));
  assert.notEqual(heatCacheKey({ ...base, dim: 0.75 }), heatCacheKey({ ...base, dim: 0.5 }));
  assert.equal(heatCacheKey(base), heatCacheKey({ ...base, dim: 0 })); // absent = undimmed
  // Overload flush / reconnect (generation + heatRev move, endpoints may repeat): the dim
  // stays in the key, so the re-raster after the flush is dimmed exactly as selected —
  // never a stale undimmed (or previously dimmed) raster painted as current.
  const flushed = { ...base, generation: 2, heatRev: 0 };
  assert.notEqual(heatCacheKey({ ...flushed, dim: 0.5 }), heatCacheKey({ ...base, dim: 0.5 }));
  assert.notEqual(heatCacheKey({ ...flushed, dim: 0.5 }), heatCacheKey({ ...flushed, dim: 0 }));
  // Stall (no new columns, only the dim changes): key still moves, so the same columns
  // re-raster at the new dim instead of keeping the old dimming until data resumes.
  assert.notEqual(heatCacheKey({ ...base, dim: 0.25 }), heatCacheKey({ ...base, dim: 0.75 }));
});

test('legend label: exact scale, dim stated only when on (cached by OrderFlow per scale|dim)', () => {
  assert.equal(legendLabel(1234.5, 0), '0 \u2192 1,234.5 (p97, saturates above; hover = exact)');
  assert.equal(legendLabel(1234.5, 0.5), '0 \u2192 1,234.5 (p97, saturates above; hover = exact) \u00b7 dim 50%');
  assert.match(legendLabel(Number.NaN, 0), /0 \u2192 \u2014 /); // no scale yet: honest dash, never NaN text
});
