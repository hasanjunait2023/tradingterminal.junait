import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyBook, depthPoint, depthSeries, heatScale, rasterizeHeat, thinDepth, topWalls, uniformCols, visibleRange, wallLabel } from '../src/orderflow/bookmap.ts';
import { heatPalette, type HeatCol } from '../src/orderflow/model.ts';
import type { Wall } from '../src/orderflow/analytics.ts';

const col = (t: number, sizes: number[], depth?: number[]): HeatCol =>
  ({ t, base: 90, step: 1, sizes, ...(depth ? { depth } : {}) });

test('crypto venue book is labelled REAL, and proxy-for-chart is still said', () => {
  const real = classifyBook('binance-futures', 'BTCUSDT');
  assert.equal(real.kind, 'real');
  assert.match(real.badge, /REAL BOOK · Binance USD-M futures BTCUSDT/);
  assert.equal(real.warn, false);
  const followed = classifyBook('binance-futures', 'BTCUSDT', { chart: 'BTCUSD', proxy: true });
  assert.equal(followed.kind, 'real');           // the book itself is real…
  assert.equal(followed.warn, true);             // …but it proxies the chart instrument
  assert.match(followed.detail, /proxies chart BTCUSD/);
  assert.equal(classifyBook('okx-swap', 'ETHUSDT').kind, 'real');
  assert.equal(classifyBook('bybit-spot', 'SOLUSDT').kind, 'real');
});

test('FX/gold futures book is labelled PROXY in follow and manual mode alike', () => {
  const gold = classifyBook('rithmic', 'GC', { chart: 'XAUUSD', proxy: true });
  assert.equal(gold.kind, 'proxy');
  assert.match(gold.badge, /PROXY BOOK · GC futures/);
  assert.match(gold.detail, /not spot and not your broker price/);
  const manual = classifyBook('rithmic', '6E'); // no chart context: still a proxy, named for EURUSD
  assert.equal(manual.kind, 'proxy');
  assert.match(manual.detail, /EURUSD spot/);
  assert.equal(classifyBook('sim', 'SIMBTC').kind, 'sim');
  assert.equal(classifyBook('replay', 'sess1').kind, 'replay');
  assert.equal(classifyBook('mystery', 'X').warn, true);
});

test('depth history: engine depth wins, old columns derive bid/ask around the centre row', () => {
  const withDepth = depthPoint(col(1000, [1, 2, 3], [100.5, 40, 10]));
  assert.deepEqual([withDepth.mid, withDepth.bid, withDepth.ask], [100.5, 40, 10]);
  assert.ok(Math.abs(withDepth.imbalance - 0.6) < 1e-9);
  // sizes centred on mid: below centre = bids, above = asks, centre split
  const derived = depthPoint(col(2000, [10, 20, 4, 30, 10])); // base 90 step 1, centre row 92
  assert.equal(derived.mid, 92);
  assert.equal(derived.bid, 32);
  assert.equal(derived.ask, 42);
  const series = depthSeries([col(1, [1], [1, 1, 1]), col(5, [1], [1, 2, 1]), col(9, [1], [1, 3, 1])], 2, 9);
  assert.deepEqual(series.map((p) => p.t), [5, 9]);
  assert.equal(thinDepth(series, 1).at(-1)!.t, 9);
  const many = Array.from({ length: 1000 }, (_, i) => depthPoint(col(i, [1], [1, i, 1])));
  const thinned = thinDepth(many, 100);
  assert.ok(thinned.length <= 101 && thinned.at(-1)!.t === 999);
});

test('walls: label carries side, price, size, median multiple and held time; top-8 deduped', () => {
  const w: Wall = { price: 95, side: 'bid', size: 20, ratio: 20, since_ms: 1000, persistent: true };
  assert.equal(wallLabel(w, 43_000, (q) => String(q), 0), 'BID WALL 95 · 20 ×20 median · held 42s');
  assert.match(wallLabel({ ...w, persistent: false }, 43_000, String, 0), /· new$/);
  assert.match(wallLabel(w, 1000 + 5 * 60_000, String, 0), /held 5m$/);
  const walls = Array.from({ length: 12 }, (_, i) => ({ ...w, price: 90 + i, size: i + 1 }));
  walls.push({ ...w, price: 101, size: 99 }); // duplicate row of the largest
  const top = topWalls(walls);
  assert.equal(top.length, 8);
  assert.equal(top[0].size, 99);
  assert.equal(new Set(top.map((x) => x.price)).size, 8);
});

test('visible range is a binary-searched window; gaps break uniformity', () => {
  const heat = [0, 500, 1000, 1500, 9000, 9500].map((t) => col(t, [1]));
  assert.deepEqual(visibleRange(heat, 400, 1600), [1, 4]);
  assert.deepEqual(visibleRange(heat, 2000, 8000), [4, 4]);
  assert.equal(uniformCols(heat, 0, 4, 500), true);
  assert.equal(uniformCols(heat, 0, 6, 500), false); // disconnect gap must not smear
});

test('raster: wall pixel is brightest, buffer is reused, scale ignores one huge wall', () => {
  const lut = heatPalette();
  const heat = [col(0, [1, 1, 100, 1, 1]), col(500, [1, 1, 1, 1, 1])]; // base 90, wall at 92
  const r1 = rasterizeHeat(heat, 0, 2, 94, 1, 5, 10, lut);
  assert.equal(r1.width, 2); assert.equal(r1.height, 5);
  const wallPx = (2 * 2 + 0) * 4; // row of 92 is index 2 from topRow 94
  assert.equal(r1.data[wallPx + 3], 255); // saturated white at/above scale
  const smallPx = (0 * 2 + 1) * 4;
  assert.ok(r1.data[smallPx + 3] < 255);
  const r2 = rasterizeHeat(heat, 0, 2, 94, 1, 5, 10, lut, r1);
  assert.equal(r2.data, r1.data); // same buffer: steady-state frames allocate nothing
  // scale: 97th percentile of stride sample stays far below a single 10000 wall among 1s
  const many = Array.from({ length: 40 }, (_, i) => col(i * 500, Array(21).fill(1)));
  many[39] = col(39 * 500, [...Array(20).fill(1), 10_000]);
  assert.ok(heatScale(many, 0, 40) <= 2);
  assert.equal(heatScale([], 0, 0), 1);
});
