import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore -- plain .mjs gate script, same pattern as buildInfo.test.ts
import { BUDGETS, checkBudgets, classifyChunks } from '../scripts/perf-budget.mjs';
import { OrderFlowModel } from '../src/orderflow/model.ts';

// Fixture manifests (name/size only — the gate never reads file contents).
const B = { entryBytes: 1000, largestVendorBytes: 5000, totalJsBytes: 10000 };
const okManifest = [
  { name: 'index-AbC123.js', size: 900 },
  { name: 'vendor-vela-XyZ.js', size: 4800 },
  { name: 'vendor-react-XyZ.js', size: 2000 },
  { name: 'AIChat-XyZ.js', size: 500 },
  { name: 'pine-worker.js', size: 1000 },
  { name: 'index-AbC123.js.map', size: 999999 }, // sourcemaps never parsed: excluded
  { name: 'index-XyZ.css', size: 999999 },        // CSS is not JS budget
];

test('perf budget: within-budget manifest passes, maps/css ignored', () => {
  const r = checkBudgets(okManifest, B);
  assert.equal(r.ok, true, r.failures.join('; '));
  assert.equal(r.classified.entry.name, 'index-AbC123.js');
  assert.equal(r.classified.largestVendor.name, 'vendor-vela-XyZ.js');
  assert.equal(r.classified.totalJsBytes, 9200);
});

test('perf budget: each metric fails loudly when over', () => {
  const over = (patch: Record<string, number>) =>
    okManifest.map((f) => (patch[f.name] !== undefined ? { ...f, size: patch[f.name] } : f));
  let r = checkBudgets(over({ 'index-AbC123.js': 1001 }), B);
  assert.equal(r.ok, false);
  assert.match(r.failures[0], /entry chunk index-AbC123\.js: 1001 bytes > budget 1000/);
  r = checkBudgets(over({ 'vendor-vela-XyZ.js': 5001 }), B);
  assert.equal(r.ok, false);
  assert.ok(r.failures.some((f: string) => f.startsWith('largest vendor chunk')));
  r = checkBudgets(over({ 'AIChat-XyZ.js': 2000 }), B); // only total goes over
  assert.equal(r.ok, false);
  assert.deepEqual(r.failures.length, 1);
  assert.ok(r.failures[0].startsWith('total JS'));
});

test('perf budget: missing entry/vendor/JS never passes blind', () => {
  assert.equal(checkBudgets([], B).ok, false);
  assert.equal(checkBudgets([{ name: 'vendor-vela-X.js', size: 10 }], B).ok, false);
  assert.equal(checkBudgets([{ name: 'index-X.js', size: 10 }], B).ok, false);
  const c = classifyChunks([{ name: 'assets/index-Hash9.js', size: 5 }]);
  assert.equal(c.entry.size, 5); // paths in the manifest are fine
});

test('perf budget: shipped budgets keep ~10% headroom over 2026-12-23 measured dist', () => {
  // Measured @b97b105 dist: entry 372,940 / vendor-vela 1,485,373 / total 6,524,413.
  assert.ok(BUDGETS.entryBytes >= 372940 && BUDGETS.entryBytes <= 372940 * 1.15);
  assert.ok(BUDGETS.largestVendorBytes >= 1485373 && BUDGETS.largestVendorBytes <= 1485373 * 1.15);
  assert.ok(BUDGETS.totalJsBytes >= 6524413 && BUDGETS.totalJsBytes <= 6524413 * 1.15);
});

test('orderflow load caps heat/cvd/liqs like apply does (snapshot cannot load unbounded)', () => {
  const m = new OrderFlowModel();
  const n = OrderFlowModel.MAX_HEAT + 500;
  m.load({
    key: 'k', status: 'live', heat_every_ms: 500, big_trade: 1,
    footprint: {
      step: 1, bar_ms: 60000, cvd: 0, bars: [], profile: [],
      cvd_points: Array.from({ length: OrderFlowModel.MAX_CVD + 7 }, (_, i) => [i, i]),
    },
    heatmap: Array.from({ length: n }, (_, i) => [i, 90, 1, [1]]),
    liquidations: Array.from({ length: OrderFlowModel.MAX_LIQS + 3 }, (_, i) => [i, 100, 1, 'SELL']),
    book: { bids: [], asks: [] },
  });
  assert.equal(m.heat.length, OrderFlowModel.MAX_HEAT);
  assert.equal(m.heat[0].t, 500); // newest kept, oldest dropped
  assert.equal(m.cvdLine.length, OrderFlowModel.MAX_CVD);
  assert.equal(m.liqs.length, OrderFlowModel.MAX_LIQS);
});
