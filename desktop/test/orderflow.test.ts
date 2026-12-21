import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OrderFlowModel, imbalances, percentile, decimalsFor, fmtQty, type FpBar } from '../src/orderflow/model.ts';

const bar = (rows: number[], extra: Partial<FpBar> = {}): FpBar => ({ t: 0, o: 100, h: 103, l: 100, c: 102, volume: 0, delta: 0, trades: 1, max_delta: 0, min_delta: 0, poc: null, rows, ...extra });

test('diagonal imbalances', () => {
  // rows: price, bid, ask
  const b = bar([100, 10, 2, 101, 3, 40, 102, 30, 5]);
  const { buy, sell } = imbalances(b, 1, 3);
  assert.ok(buy.has(101));   // ask 40 at 101 vs bid 10 at 100
  assert.ok(!buy.has(102));  // ask 5 vs bid 3 below: under 3x
  assert.ok(sell.has(102));  // bid 30 at 102 vs ask 0 above (no row)
  assert.ok(!sell.has(100)); // bid 10 vs ask 40 above
});

test('model merges snapshot and pushes', () => {
  const m = new OrderFlowModel();
  m.load({
    key: 'k', status: 'live', heat_every_ms: 500, big_trade: 2,
    footprint: { step: 1, bar_ms: 60000, cvd: 5, bars: [bar([100, 1, 2], { t: 60000, c: 100 })], cvd_points: [[0, 3]], profile: [100, 1, 2] },
    heatmap: [[1000, 90, 1, [1, 2, 3]]], book: { bids: [99, 5, 98, 1], asks: [101, 4] },
  });
  assert.equal(m.last, 100);
  assert.deepEqual(m.profile.get(100), [1, 2]);
  assert.equal(m.apply({ key: 'other', trades: [[1, 1, 1, 1]] }), false);
  m.apply({ key: 'k', trades: [[70000, 100.5, 1, 1], [70001, 101.2, 3, 1], [70002, 100.1, 2, 0]], bar: bar([100, 2, 3, 101, 0, 3], { t: 60000 }), cvd: 7, col: [1500, 90, 1, [0, 1]] });
  assert.equal(m.dots.length, 2);
  const buyDot = m.dots.find((d) => d.buy)!;
  assert.equal(buyDot.qty, 4);
  assert.ok(Math.abs(buyDot.price - (100.5 + 3 * 101.2) / 4) < 1e-9);
  assert.deepEqual(m.profile.get(101), [0, 3]);
  assert.equal(m.bars.length, 1);
  assert.equal(m.heat.length, 2);
  assert.equal(m.last, 100.1);
  m.apply({ key: 'k', closed: [bar([], { t: 60000 })], bar: bar([], { t: 120000 }) });
  assert.equal(m.bars.length, 2);
  const g = m.groupedBook();
  assert.equal(g.bids.get(99), 5);
  m.step = 0.1;
  assert.equal(m.rowOf(0.7), 0.7); // 0.7/0.1 = 6.999..., must stay in row 0.7
});

test('helpers', () => {
  assert.equal(percentile([0, 1, 2, 3, 4, 100], 0.8), 100);
  assert.equal(percentile([], 0.9), 1);
  assert.equal(decimalsFor(0.25), 1);
  assert.equal(decimalsFor(0.001), 3);
  assert.equal(decimalsFor(5), 0);
  assert.equal(fmtQty(12345), '12K');
  assert.equal(fmtQty(0.0123), '0.012');
});

import { tpoProfiles } from '../src/orderflow/model.ts';

test('TPO profile: letters per period, POC, value area, initial balance', () => {
  const day = 1_700_006_400_000 - (1_700_006_400_000 % 86_400_000);
  const P = 30 * 60_000;
  const mk = (t: number, prices: number[]) => bar(prices.flatMap((p) => [p, 1, 1]), { t });
  const bars = [
    mk(day, [100, 101, 102]),          // A
    mk(day + 60_000, [103]),           // A again (same period)
    mk(day + P, [101, 102]),           // B
    mk(day + 2 * P, [101, 102, 104]),  // C
    mk(day + 3 * P, [99]),             // D
  ];
  const [p] = tpoProfiles(bars, 1);
  assert.equal(p.periods, 4);
  assert.deepEqual(p.rows.get(101), [0, 1, 2]);
  assert.deepEqual(p.rows.get(103), [0]);
  assert.ok(p.poc === 101 || p.poc === 102);
  assert.equal(p.ibLow, 100); assert.equal(p.ibHigh, 103);
  assert.ok(p.vaLow! <= p.poc! && p.vaHigh! >= p.poc!);
  const total = [...p.rows.values()].reduce((a, l) => a + l.length, 0);
  let inside = 0;
  for (const [price, l] of p.rows) if (price >= p.vaLow! && price <= p.vaHigh!) inside += l.length;
  assert.ok(inside >= 0.7 * total);
});
