import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FOOTPRINT_PRESETS, applyPreset, matchPreset, presetById } from '../src/orderflow/templates.ts';
import { FX_DEFAULT } from '../src/orderflow/analytics.ts';
import {
  SMOOTH_MAX_CELLS, classifyBook, fmtExactQty, gaussianKernel, heatCellAt, heatHoverLines, heatScale,
  newHeatScratch, parseSmoothSigma, rasterizeHeat, rulerLabel, rulerMeasure, smoothIntensity,
} from '../src/orderflow/bookmap.ts';
import { heatPalette, type HeatCol } from '../src/orderflow/model.ts';

const col = (t: number, sizes: number[], depth?: number[]): HeatCol =>
  ({ t, base: 90, step: 1, sizes, ...(depth ? { depth } : {}) });

test('templates: four named presets + profile, each applies cluster/overlays/view in one click', () => {
  assert.deepEqual(FOOTPRINT_PRESETS.map((p) => p.id), ['bidask', 'delta', 'volume', 'imbalance', 'profile']);
  for (const p of FOOTPRINT_PRESETS) {
    const next = applyPreset(p, FX_DEFAULT);
    assert.equal(next.cluster, p.cluster);
    assert.equal(matchPreset(next.cluster, next.fx, next.view), p.id, `${p.id} must read as itself after applying`);
    assert.ok(next.view.rowH >= 12 && next.view.barW >= 84);
  }
  assert.equal(presetById('delta')!.cluster, 'delta');
  assert.equal(presetById('volume')!.cluster, 'volume');
  assert.equal(presetById('imbalance')!.fx.stacked, true);
  assert.equal(presetById('nope'), null);
});

test('templates: sound/wall tuning survive, any covered tweak reads Custom, nothing arms', () => {
  const mine = { ...FX_DEFAULT, sounds: true, soundMin: 7, wallMult: 9, wallPersistS: 30 };
  const next = applyPreset(presetById('delta')!, mine);
  assert.equal(next.fx.sounds, true); assert.equal(next.fx.soundMin, 7);
  assert.equal(next.fx.wallMult, 9); assert.equal(next.fx.wallPersistS, 30);
  assert.equal(matchPreset(next.cluster, { ...next.fx, ratio: 4 }, next.view), null); // tweaked -> Custom
  assert.equal(matchPreset('volume', next.fx, next.view), null);                      // cluster switched -> Custom
  assert.equal(matchPreset(next.cluster, next.fx, { ...next.view, rowH: next.view.rowH * 1.12 }), null); // row zoom -> Custom
  assert.equal(matchPreset(next.cluster, next.fx, { ...next.view, barW: next.view.barW * 1.12 }), null); // bar zoom -> Custom
  assert.deepEqual(Object.keys(next.fx).sort(), Object.keys(FX_DEFAULT).sort()); // no new order/alert fields
});

test('gaussian kernel: normalized, symmetric, bounded; sigma parses off-by-default', () => {
  const k = gaussianKernel(1.0);
  assert.ok(Math.abs(k.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.deepEqual(k, [...k].reverse());
  assert.ok(k[(k.length - 1) / 2] > k[0]);
  assert.ok(gaussianKernel(99).length <= 19); // clamped sigma, capped radius
  assert.deepEqual(gaussianKernel(0), [1]);
  assert.equal(parseSmoothSigma('1'), 1);
  assert.equal(parseSmoothSigma('2.5'), 0);
  assert.equal(parseSmoothSigma(null), 0);
});

test('smoothing spreads an impulse, keeps mass, edge-renormalizes, sigma 0 is identity', () => {
  const w = 9, h = 9, grid = new Float32Array(w * h), tmp = new Float32Array(w * h);
  grid[4 * w + 4] = 1;
  smoothIntensity(grid, w, h, 1.0, tmp);
  assert.ok(grid[4 * w + 4] < 1 && grid[4 * w + 4] > 0.1);
  assert.ok(grid[4 * w + 5] > 0 && grid[3 * w + 4] > 0);          // neighbours lit
  assert.ok(Math.abs(grid[4 * w + 5] - grid[3 * w + 4]) < 1e-6);   // isotropic
  const mass = grid.reduce((a, b) => a + b, 0);
  assert.ok(mass > 0.95 && mass < 1.01, `mass ${mass}`); // edge renormalization lifts tails a touch
  const edge = new Float32Array(w * h); edge[0] = 1;
  smoothIntensity(edge, w, h, 1.0, tmp);
  assert.ok(edge[0] > 0.3, `corner kept ${edge[0]}`);              // no edge darkening collapse
  const same = new Float32Array([0, 0.5, 1, 0.25]);
  smoothIntensity(same, 2, 2, 0, new Float32Array(4));
  assert.deepEqual([...same], [0, 0.5, 1, 0.25]);
});

test('raster smoothing blurs display only; exact cell size is untouched', () => {
  const lut = heatPalette();
  const heat = [col(0, [0, 0, 100, 0, 0]), col(500, [0, 0, 0, 0, 0]), col(1000, [0, 0, 0, 0, 0])];
  const exact = rasterizeHeat(heat, 0, 3, 94, 1, 5, 10, lut);
  const wall = (2 * 3 + 0) * 4;
  assert.equal(exact.data[wall + 3], 255);
  assert.equal(exact.data[(2 * 3 + 1) * 4 + 3], 0);                // neighbour dark when exact
  const smooth = rasterizeHeat(heat, 0, 3, 94, 1, 5, 10, lut, null, { smoothSigma: 1.0, scratch: newHeatScratch() });
  assert.ok(smooth.data[(2 * 3 + 1) * 4 + 3] > 0);                 // neighbour lit when smoothed
  assert.ok(smooth.data[wall + 3] < 255);                          // peak spread out
  assert.equal(heatCellAt(heat, 100, 92, 500)!.size, 100);         // hover still exact
  assert.ok(heatScale(heat, 0, 3) > 0);
  assert.equal(exact.smoothed, false);
  assert.equal(smooth.smoothed, true);
  // sigma requested but no scratch: flag must say smoothing was NOT applied
  assert.equal(rasterizeHeat(heat, 0, 3, 94, 1, 5, 10, lut, null, { smoothSigma: 1.0 }).smoothed, false);
});

test('raster above the smoothing cell cap: exact cells, smoothed flag false, hover says so', () => {
  const lut = heatPalette();
  // Lag budget pin: the blur re-runs per new column (~500 ms); at 1.5M cells it measured
  // ~0.6 s/raster. Raising this cap reintroduces that freeze — change only with a timing proof.
  assert.equal(SMOOTH_MAX_CELLS, 250_000);
  const rows = 1000;
  const atCap = SMOOTH_MAX_CELLS / rows;                           // exactly at the cap: still smoothed
  const heatAt = Array.from({ length: atCap }, (_, i) => col(i * 500, [100]));
  assert.equal(rasterizeHeat(heatAt, 0, atCap, 90, 1, rows, 10, lut, null,
    { smoothSigma: 1.0, scratch: newHeatScratch() }).smoothed, true);
  const cols = atCap + 1;                                          // one column over: skipped, exact
  const heat = Array.from({ length: cols }, (_, i) => col(i * 500, [100]));
  const r = rasterizeHeat(heat, 0, cols, 90, 1, rows, 10, lut, null, { smoothSigma: 1.0, scratch: newHeatScratch() });
  assert.equal(r.smoothed, false);                                 // skipped, not silently claimed
  assert.equal(r.data[3], 255);                                    // exact cell still drawn
  assert.equal(r.data[(1 * cols + 0) * 4 + 3], 0);                 // no blur leaked to the row below
  const cell = heatCellAt(heat, 10, 90, 500)!;
  const lines = heatHoverLines(cell, classifyBook('binance-futures', 'BTCUSDT'), 2, 1.0, r.smoothed);
  assert.match(lines[1], /smoothing σ1\.0 requested but not applied/);
  assert.doesNotMatch(lines[1], /display smoothed/);
});

test('hover cell: exact size/side, gaps and outside-band say nothing', () => {
  const heat = [col(1000, [5, 6, 7, 8, 9], [92.5, 11, 17]), col(5000, [1, 1, 1, 1, 1])];
  const bid = heatCellAt(heat, 1200, 91, 500)!;
  assert.deepEqual([bid.t, bid.price, bid.size, bid.side], [1000, 91, 6, 'bid']);
  assert.equal(heatCellAt(heat, 1499, 94, 500)!.side, 'ask');
  assert.equal(heatCellAt(heat, 1500, 94, 500), null);             // column interval ended, gap
  assert.equal(heatCellAt(heat, 3000, 92, 500), null);             // inside the disconnect gap
  assert.equal(heatCellAt(heat, 1200, 200, 500), null);            // outside the band
  assert.equal(heatCellAt([], 0, 92, 500), null);
  assert.equal(heatCellAt([col(0, [3])], 100, 90, 500)!.side, 'unknown'); // no mid recorded: honest
});

test('hover lines: exact value + real vs proxy label + smoothed disclaimer', () => {
  const cell = heatCellAt([col(0, [1234.5678], [89, 1, 0])], 10, 90, 500)!;
  const real = heatHoverLines(cell, classifyBook('binance-futures', 'BTCUSDT'), 2, 0);
  assert.match(real[0], /resting 1,234\.5678 exact · ASK/);
  assert.match(real[1], /REAL BOOK/);
  assert.doesNotMatch(real[1], /smoothed/);
  const proxy = heatHoverLines(cell, classifyBook('rithmic', 'GC', { chart: 'XAUUSD', proxy: true }), 2, 1.0);
  assert.match(proxy[1], /PROXY BOOK · GC futures/);
  assert.match(proxy[1], /display smoothed σ1\.0, value is exact cell/);
  const gap = heatHoverLines(null, classifyBook('rithmic', 'GC'), 2, 0);
  assert.match(gap[0], /No recorded book column/);
  assert.match(gap[1], /PROXY BOOK/);
  assert.equal(fmtExactQty(1000000), '1,000,000');
  assert.equal(fmtExactQty(0.00123), '0.00123');
  // exponent-form magnitudes expand to plain grouped decimals, never "1e+21" / "1e-7"
  assert.equal(fmtExactQty(1e21), '1,000,000,000,000,000,000,000');
  assert.equal(fmtExactQty(-1.5e21), '-1,500,000,000,000,000,000,000');
  assert.equal(fmtExactQty(1.23e-7), '0.000000123');
  assert.equal(fmtExactQty(5e-8), '0.00000005');
  assert.equal(fmtExactQty(0), '0');
});

test('ruler: signed price/%/rows/time, zero move, label', () => {
  const up = rulerMeasure({ t: 0, price: 100 }, { t: 90_000, price: 102.5 }, 0.5);
  assert.deepEqual([up.dtMs, up.dPrice, up.rows], [90_000, 2.5, 5]);
  assert.ok(Math.abs(up.pct - 2.5) < 1e-9);
  const down = rulerMeasure({ t: 5000, price: 100 }, { t: 0, price: 99 }, 1);
  assert.ok(down.dPrice < 0 && down.pct < 0 && down.dtMs < 0);
  assert.equal(rulerMeasure({ t: 0, price: 50 }, { t: 0, price: 50 }, 1).pct, 0);
  assert.equal(rulerLabel({ t: 0, price: 100 }, { t: 90_000, price: 102.5 }, 0.5, 2), '+2.50 (+2.50% · +5 rows) · 1.5m');
  assert.match(rulerLabel({ t: 0, price: 100 }, { t: 4000, price: 99 }, 1, 2), /^−1\.00 \(−1\.00% · −1 rows\) · 4\.0s$/);
});
