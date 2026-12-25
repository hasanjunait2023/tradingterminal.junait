import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  VP_HEAT_MAX_CELLS, VP_HEAT_MAX_COLS, VP_HEAT_MAX_ROWS,
  parseOfMode, rasterizeVpHeat, vpBadge, vpHeatCellAt, vpHeatGrid, vpHeatHoverLines,
  vpHeatIntensity, vpLegendLabel,
} from '../src/orderflow/vpHeat.ts';
import { heatPalette } from '../src/orderflow/model.ts';
import { classifyBook } from '../src/orderflow/bookmap.ts';

// bars: flat [price, bidVol, askVol, ...] rows, step 1, window topRow 103 x 5 rows (99..103)
const bar = (t: number, rows: number[]) => ({ t, rows });

describe('vp heat: mode parsing keeps the existing default', () => {
  it('defaults to heatmap, honours known modes incl. vpheat', () => {
    assert.equal(parseOfMode(null), 'heatmap');
    assert.equal(parseOfMode('bogus'), 'heatmap');
    assert.equal(parseOfMode('vpheat'), 'vpheat');
    assert.equal(parseOfMode('footprint'), 'footprint');
  });
});

describe('vp heat: grid aggregation', () => {
  const bars = [
    bar(1000, [100, 10, 10, 101, 30, 30, 102, 5, 5]),
    bar(2000, [101, 10, 5, 99, 1, 2, 200, 999, 999]), // 200 is outside the window
  ];
  it('one column per bar, exact bid/ask per price row, off-window excluded', () => {
    const g = vpHeatGrid(bars, 103, 1, 5);
    assert.equal(g.cols, 2);
    assert.equal(g.rows, 5);
    assert.equal(g.merged, 1);
    assert.deepEqual(g.colTimes, [1000, 2000]);
    const c = vpHeatCellAt(g, 0, 101)!;
    assert.equal(c.bid, 30); assert.equal(c.ask, 30); assert.equal(c.total, 60);
    assert.equal(vpHeatCellAt(g, 1, 99)!.total, 3);
    assert.equal(g.total, 20 + 60 + 10 + 15 + 3); // the 200-row volume never lands
    assert.equal(g.maxCell, 60);
  });
  it('zero-volume cell inside the grid is an exact 0, outside is null', () => {
    const g = vpHeatGrid(bars, 103, 1, 5);
    assert.equal(vpHeatCellAt(g, 0, 103)!.total, 0);
    assert.equal(vpHeatCellAt(g, 2, 101), null);
    assert.equal(vpHeatCellAt(g, -1, 101), null);
    assert.equal(vpHeatCellAt(g, 0, 98), null);
    assert.equal(vpHeatCellAt(g, 0, NaN), null);
  });
  it('off-grid prices (step changed mid-stream) do not leak into a wrong row', () => {
    const g = vpHeatGrid([bar(1000, [100.4, 7, 7])], 103, 1, 5);
    // 100.4 belongs to row 100 (within half a step) — counted there, nowhere else
    assert.equal(vpHeatCellAt(g, 0, 100)!.total, 14);
    assert.equal(g.total, 14);
  });
});

describe('vp heat: caps and merging', () => {
  it('merges adjacent bars by summing when bars exceed the column cap', () => {
    const bars = Array.from({ length: 600 }, (_, i) => bar(i * 1000, [100, 1, 2]));
    const g = vpHeatGrid(bars, 100, 1, 3);
    assert.ok(g.cols <= VP_HEAT_MAX_COLS, `cols ${g.cols}`);
    assert.equal(g.merged, 3); // ceil(600/240)
    assert.equal(g.cols, 200);
    assert.equal(g.total, 600 * 3); // volume preserved, never dropped
    const c = vpHeatCellAt(g, 0, 100)!;
    assert.equal(c.bars, 3);
    assert.equal(c.total, 9);
    assert.equal(c.t, 0);
  });
  it('rows and cells stay bounded whatever the zoom asks for', () => {
    const bars = Array.from({ length: 600 }, (_, i) => bar(i, [100, 1, 1]));
    const g = vpHeatGrid(bars, 100, 1, 100_000);
    assert.ok(g.rows <= VP_HEAT_MAX_ROWS);
    assert.ok(g.cols * g.rows <= VP_HEAT_MAX_CELLS, `${g.cols}x${g.rows}`);
    assert.equal(g.bid.length, g.cols * g.rows);
  });
  it('explicit smaller column cap is honoured', () => {
    const bars = Array.from({ length: 50 }, (_, i) => bar(i, [100, 1, 1]));
    const g = vpHeatGrid(bars, 100, 1, 3, 10);
    assert.equal(g.cols, 10);
    assert.equal(g.merged, 5);
  });
});

describe('vp heat: intensity normalisation', () => {
  it('zero and degenerate inputs are exactly 0, scale saturates at 1', () => {
    assert.equal(vpHeatIntensity(0, 100), 0);
    assert.equal(vpHeatIntensity(-5, 100), 0);
    assert.equal(vpHeatIntensity(10, 0), 0);
    assert.equal(vpHeatIntensity(NaN, 100), 0);
    assert.equal(vpHeatIntensity(100, 100), 1);
    assert.equal(vpHeatIntensity(10_000, 100), 1); // saturates, never >1
  });
  it('is monotonic and uses the ^0.6 curve', () => {
    const a = vpHeatIntensity(1, 100), b = vpHeatIntensity(10, 100), c = vpHeatIntensity(50, 100);
    assert.ok(a > 0 && a < b && b < c && c < 1);
    assert.ok(Math.abs(b - Math.pow(0.1, 0.6)) < 1e-12);
  });
  it('scale is the robust p97, so one huge print does not wash out the rest', () => {
    const bars = Array.from({ length: 100 }, (_, i) => bar(i, [100, 5, 5]));
    bars.push(bar(100, [101, 500_000, 500_000])); // one enormous cell
    const g = vpHeatGrid(bars, 101, 1, 3);
    assert.equal(g.maxCell, 1_000_000);
    assert.ok(g.scale <= 10, `scale ${g.scale} should stay at the typical cell`);
    assert.equal(vpHeatIntensity(10, g.scale), 1);
  });
});

describe('vp heat: empty and degenerate profiles', () => {
  it('no bars / bad step / empty window yield an empty grid, scale 1, no NaN', () => {
    for (const g of [
      vpHeatGrid([], 103, 1, 5),
      vpHeatGrid([bar(0, [100, 1, 1])], 103, 0, 5),
      vpHeatGrid([bar(0, [100, 1, 1])], 103, 1, 0),
      vpHeatGrid([bar(0, [100, 1, 1])], NaN, 1, 5),
    ]) {
      assert.equal(g.cols, 0);
      assert.equal(g.scale, 1);
      assert.equal(g.maxCell, 0);
      assert.equal(g.total, 0);
      assert.equal(vpHeatCellAt(g, 0, 100), null);
    }
  });
  it('bars with no traded volume: grid exists, scale 1, raster fully transparent', () => {
    const g = vpHeatGrid([bar(0, []), bar(1, [100, 0, 0])], 103, 1, 5);
    assert.equal(g.cols, 2);
    assert.equal(g.scale, 1);
    assert.equal(g.total, 0);
    const r = rasterizeVpHeat(g, heatPalette());
    assert.equal(r.width, 2); assert.equal(r.height, 5);
    assert.ok([...r.data].every((v, i) => i % 4 !== 3 || v === 0));
  });
  it('single-price profile (all volume one row) still scales and paints', () => {
    const g = vpHeatGrid([bar(0, [100, 40, 60])], 100, 1, 1);
    assert.equal(g.scale, 100);
    const r = rasterizeVpHeat(g, heatPalette());
    assert.equal(r.data[3], 255); // saturated cell = palette top alpha
  });
});

describe('vp heat: raster', () => {
  it('paints hot cells through the shared palette, cold cells transparent, reuses buffer', () => {
    const g = vpHeatGrid([bar(0, [103, 50, 50]), bar(1, [99, 1, 1])], 103, 1, 5);
    const lut = heatPalette();
    const r = rasterizeVpHeat(g, lut);
    // row 0 (price 103), col 0: saturated -> palette[255]
    assert.deepEqual([...r.data.slice(0, 4)], [...lut.slice(255 * 4, 256 * 4)]);
    // row 0, col 1: nothing traded -> transparent
    assert.equal(r.data[(0 * 2 + 1) * 4 + 3], 0);
    const r2 = rasterizeVpHeat(g, lut, r);
    assert.equal(r2.data, r.data); // same buffer reused at same size
  });
});

describe('vp heat: hover labelling (real vs proxy)', () => {
  const g = vpHeatGrid([bar(Date.UTC(2026, 11, 25, 10, 0, 0), [101, 30, 30])], 103, 1, 5);
  const cell = vpHeatCellAt(g, 0, 101);
  it('crypto venue: exact cell + REAL badge', () => {
    const [a, b] = vpHeatHoverLines(cell, classifyBook('binance-futures', 'BTCUSDT'), 2);
    assert.match(a, /101\.00 · traded 60 exact \(bid 30 x ask 30\)/);
    assert.match(b, /REAL VOLUME · Binance USD-M futures BTCUSDT/); // traded cells, never BOOK wording
    assert.doesNotMatch(b, /\bBOOK\b/);
  });
  it('FX/gold futures: exact cell + PROXY badge, never reads as spot', () => {
    const [a, b] = vpHeatHoverLines(cell, classifyBook('rithmic', 'GC', { chart: 'XAUUSD' }), 2);
    assert.match(a, /traded 60 exact/);
    assert.match(b, /PROXY VOLUME · GC futures via Rithmic/);
    assert.doesNotMatch(b, /\bBOOK\b/);
  });
  it('merged columns and missing cells are said plainly', () => {
    const bars = Array.from({ length: 30 }, (_, i) => bar(i, [100, 1, 1]));
    const gm = vpHeatGrid(bars, 100, 1, 3, 10);
    const [, b] = vpHeatHoverLines(vpHeatCellAt(gm, 0, 100), null, 2);
    assert.match(b, /VOLUME SOURCE UNKNOWN · column sums 3 bars, value is exact total/);
    const [a2] = vpHeatHoverLines(null, null, 2);
    assert.match(a2, /No footprint bar here/);
  });
});

describe('vp heat: badge + legend wording', () => {
  it('vpBadge keeps kind/venue truth, swaps BOOK for VOLUME in every kind', () => {
    assert.equal(vpBadge(classifyBook('binance-futures', 'BTCUSDT')), 'REAL VOLUME · Binance USD-M futures BTCUSDT');
    assert.match(vpBadge(classifyBook('sim', 'SIMBTC')), /^SIMULATED VOLUME · /);
    assert.match(vpBadge(classifyBook('replay', 'sess1')), /^REPLAY VOLUME · /);
    assert.equal(vpBadge(null), 'VOLUME SOURCE UNKNOWN');
  });
  it('vpLegendLabel: exact scale, merge factor only when columns sum bars', () => {
    assert.equal(vpLegendLabel(1234.5, 1), 'traded vol/bar cell 0 \u2192 1,234.5 (p97, saturates above; hover = exact)');
    assert.match(vpLegendLabel(10, 3), /columns sum 3 bars$/);
    assert.doesNotMatch(vpLegendLabel(Number.NaN, 1), /NaN/);
  });
});
