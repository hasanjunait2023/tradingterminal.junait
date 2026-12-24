import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RASTER_MAX_CELLS, classifyBook, depthSeriesWindow, heatCellAt, heatHoverLines, heatRuns,
  newHeatScratch, rasterizeHeat,
} from '../src/orderflow/bookmap.ts';
import { heatPalette, type HeatCol } from '../src/orderflow/model.ts';

const col = (t: number, sizes: number[], depth?: number[]): HeatCol =>
  ({ t, base: 90, step: 1, sizes, ...(depth ? { depth } : {}) });

// Heatmap overload recovery (2026-12-24): zoomed out at the smallest row height the
// visible grid is ~3600 cols x 337 rows and the raster re-runs per new column on the
// UI thread; one disconnect gap also flipped drawing to per-column drawImage. The
// raster must stay inside a cell budget (max-merged, brightest kept), gaps must cost
// O(runs) not O(columns), and the depth strip must thin before computing points.

test('raster budget: normal view exact (stride 1), overload view max-merged inside the cap', () => {
  const lut = heatPalette();
  const normal = Array.from({ length: 600 }, (_, i) => col(i * 500, [1, 2, 3]));
  const rn = rasterizeHeat(normal, 0, 600, 92, 1, 90, 10, lut, null, { scratch: newHeatScratch() });
  assert.equal(rn.stride, 1);
  assert.equal(rn.width, 600);

  // 2000 cols x 400 rows = 800k cells > cap: stride 2, raster exactly at the cap.
  const heat = Array.from({ length: 2000 }, (_, i) => col(i * 500, [1]));
  heat[1] = col(500, [100]); // wall in the second column of the first bucket
  const r = rasterizeHeat(heat, 0, 2000, 90, 1, 400, 10, lut, null,
    { scratch: newHeatScratch(), everyMs: 500 });
  assert.equal(r.stride, 2);
  assert.equal(r.width, 1000);
  assert.ok(r.width * r.height <= RASTER_MAX_CELLS, `${r.width}x${r.height} over budget`);
  // Brightest kept: the bucket containing the wall saturates, it is not averaged away…
  assert.equal(r.data[3], 255);
  // …while hover still reads each exact recorded column.
  assert.equal(heatCellAt(heat, 10, 90, 500)!.size, 1);
  assert.equal(heatCellAt(heat, 510, 90, 500)!.size, 100);
  // And the label says the display aggregates, never claiming exact columns.
  const lines = heatHoverLines(heatCellAt(heat, 10, 90, 500), classifyBook('binance-futures', 'BTCUSDT'), 2, 0, false, r.stride);
  assert.match(lines[1], /display aggregates 2 columns \(brightest kept\), value is exact cell/);
});

test('raster budget pin: raising the cap reintroduces the per-column freeze', () => {
  // Measured on the dev VM at 3600x337: ~100 ms/raster unbounded (Math.pow per cell,
  // 4.6 MB buffer), re-run every ~500 ms column. Change only with a timing proof.
  assert.equal(RASTER_MAX_CELLS, 400_000);
});

test('aggregated buckets never merge across a disconnect gap', () => {
  const lut = heatPalette();
  // Wall in the last column before the gap; with continuous bucket alignment (stride 3)
  // it would merge into the first post-gap bucket and smear liquidity across the gap.
  const times = [0, 500, 1000, 1500, 9000, 9500, 10000];
  const heat = times.map((t) => col(t, [t === 1500 ? 100 : 0]));
  const r = rasterizeHeat(heat, 0, heat.length, 90, 1, 5, 10, lut, null,
    { scratch: newHeatScratch(), everyMs: 500, maxCells: 15 }); // force stride 3
  assert.equal(r.stride, 3);
  assert.equal(r.width, 3); // runs [0,4) -> 2 buckets, [4,7) -> 1 bucket
  assert.equal(r.data[(0 * 3 + 1) * 4 + 3], 255); // pre-gap bucket holds the wall
  assert.equal(r.data[(0 * 3 + 2) * 4 + 3], 0);   // post-gap bucket stays dark: no smear
});

test('heat runs: one gap costs two runs, not per-column drawing', () => {
  const heat = [0, 500, 1000, 9000, 9500].map((t) => col(t, [1]));
  assert.deepEqual(heatRuns(heat, 0, 5, 500), [[0, 3], [3, 5]]);
  assert.deepEqual(heatRuns(heat, 0, 3, 500), [[0, 3]]); // uniform view: single run
  assert.deepEqual(heatRuns(heat, 2, 2, 500), []);
  const many = Array.from({ length: 3600 }, (_, i) => col(i * 500 + (i > 1800 ? 60_000 : 0), [1]));
  assert.equal(heatRuns(many, 0, 3600, 500).length, 2); // 3600 cols, one gap, two drawImages
});

test('depth window thins before computing: bounded points, bucket-last, window honoured', () => {
  // No engine depth on purpose: depthPoint then sums sizes, the expensive path.
  const heat = Array.from({ length: 3600 }, (_, i) => col(i * 500, [i, 0, 1]));
  const pts = depthSeriesWindow(heat, 0, 3600 * 500, 100);
  assert.ok(pts.length <= 100, `${pts.length} points over the strip budget`);
  assert.equal(pts.at(-1)!.t, 3599 * 500); // newest column always present
  // bucket-last: first point is column 35 (stride 36), bid = sizes[0] + half the centre
  assert.equal(pts[0].t, 35 * 500);
  assert.equal(pts[0].bid, 35);
  const win = depthSeriesWindow(heat, 1000 * 500, 1100 * 500, 480);
  assert.equal(win.length, 101);
  assert.equal(win[0].t, 1000 * 500);
  assert.deepEqual(depthSeriesWindow(heat, 0, 100, 0), []);
  assert.deepEqual(depthSeriesWindow([], 0, 100, 10), []);
});

test('intensity table: saturates at scale, monotonic below it, zero stays dark', () => {
  const lut = heatPalette();
  const heat = [col(0, [0]), col(500, [0.1]), col(1000, [1]), col(1500, [10]), col(2000, [50])];
  const r = rasterizeHeat(heat, 0, 5, 90, 1, 1, 10, lut, null, { scratch: newHeatScratch() });
  const alpha = [0, 1, 2, 3, 4].map((x) => r.data[x * 4 + 3]);
  assert.equal(alpha[0], 0);
  assert.ok(alpha[1] > 0 && alpha[1] < alpha[2] && alpha[2] < alpha[3], `monotonic: ${alpha}`);
  assert.equal(alpha[3], 255); // at scale
  assert.equal(alpha[4], 255); // above scale saturates, never wraps
});

test('reused raster buffer never shows stale pixels (grid, smoothed and direct paths)', () => {
  const lut = heatPalette();
  const wall = [col(0, [100]), col(500, [100])];
  const empty = [col(0, [0]), col(500, [0])];
  for (const opts of [{ scratch: newHeatScratch() },
    { scratch: newHeatScratch(), smoothSigma: 1.0 }, {}]) {
    const r1 = rasterizeHeat(wall, 0, 2, 90, 1, 1, 10, lut, null, opts);
    assert.equal(r1.data[3], 255);
    const r2 = rasterizeHeat(empty, 0, 2, 90, 1, 1, 10, lut, r1, opts);
    assert.equal(r2.data, r1.data); // same buffer reused…
    assert.equal(r2.data[3], 0);    // …but the wall is gone, not stale
    assert.equal(r2.data[7], 0);
  }
});
