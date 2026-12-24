import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ATAS_MAP, cvdAnchorStart, cvdFromBars, hvnZones, parseCvdAnchor } from '../src/orderflow/atasCalibration.ts';

const H = 3_600_000, D = 86_400_000;
const day = Math.floor(Date.UTC(2026, 11, 24, 15) / D) * D;

test('CVD anchor parse defaults to utc-day', () => {
  assert.equal(parseCvdAnchor('london'), 'london');
  assert.equal(parseCvdAnchor('junk'), 'utc-day');
  assert.equal(parseCvdAnchor(null), 'utc-day');
});

test('CVD accumulates from UTC day start, not visible bars', () => {
  const bars = [
    { t: day - H, delta: 100 },        // yesterday: excluded
    { t: day, delta: 5 },
    { t: day + H, delta: -2 },
    { t: day + 2 * H, delta: 7 },
  ];
  assert.deepEqual(cvdFromBars(bars, 'utc-day', day + 15 * H).map((p) => p.cvd), [5, 3, 10]);
  // loaded anchor keeps everything: different level, same increments
  assert.deepEqual(cvdFromBars(bars, 'loaded', day + 15 * H).map((p) => p.cvd), [100, 105, 103, 110]);
});

test('London anchor is 07:00 UTC, yesterday before the open', () => {
  assert.equal(cvdAnchorStart('london', day + 15 * H), day + 7 * H);
  assert.equal(cvdAnchorStart('london', day + 3 * H), day - D + 7 * H);
  const bars = [{ t: day + 6 * H, delta: 50 }, { t: day + 7 * H, delta: 4 }, { t: day + 8 * H, delta: -1 }];
  assert.deepEqual(cvdFromBars(bars, 'london', day + 15 * H).map((p) => p.cvd), [4, 3]);
});

test('HVN zones: contiguous rows at >=70% of POC row', () => {
  const rows = [
    { price: 100, total: 10 }, { price: 101, total: 75 }, { price: 102, total: 100 },
    { price: 103, total: 72 }, { price: 104, total: 20 }, { price: 105, total: 71 },
  ];
  const z = hvnZones(rows, 1);
  assert.equal(z.length, 2);
  assert.deepEqual([z[0].lo, z[0].hi, z[0].poc], [101, 103, 102]);
  assert.deepEqual([z[1].lo, z[1].hi], [105, 105]);
  assert.deepEqual(hvnZones([], 1), []);
  assert.deepEqual(hvnZones(rows, 0), []);
});

test('ATAS map names every Boss tool with an honest exactness class', () => {
  const text = ATAS_MAP.map((r) => `${r.atas} ${r.terminal}`).join(' ');
  for (const name of ['Footprint', 'CVD', 'DOM', 'HVN', 'Absorption', 'Stacked Imbalance', 'Big Trades', 'Market Profile']) {
    assert.ok(text.includes(name), name);
  }
  for (const r of ATAS_MAP) assert.ok(['exact', 'settings', 'heuristic', 'proxy'].includes(r.exactness));
  // absorption must never be sold as ATAS-identical
  assert.equal(ATAS_MAP.find((r) => r.atas.startsWith('Absorption'))!.exactness, 'heuristic');
});
