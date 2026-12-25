// Price vs CVD/RSI divergence: synthetic series with known divergence, a confirming
// (no-divergence) control, and insufficient-data nulls. Pivot lag is causal: an event
// is confirmed `right` bars after its second pivot, never at the pivot bar itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar, Num } from '../src/plugins/indicators/math.ts';
import { defaults } from '../src/plugins/indicators/spec.ts';
import {
  cvdAnchorSegments, cvdEstimateValues, findDivergences, priceFlowDivergence,
} from '../src/plugins/indicators/divergence.ts';

const OPTS = { left: 3, right: 3, maxGap: 60, lookback: 500 };
const T0 = Date.UTC(2026, 0, 5);

/** Flat bars (high 101 / low 99) with explicit pivot extremes stamped in. */
function pivotBars(n: number, highs: Record<number, number>, lows: Record<number, number>): Bar[] {
  return Array.from({ length: n }, (_, k) => ({
    time: T0 + k * 60_000, open: 100, close: 100,
    high: highs[k] ?? 101, low: lows[k] ?? 99, volume: 10,
  }));
}
const oscAt = (n: number, at: Record<number, Num>, base = 50): Num[] =>
  Array.from({ length: n }, (_, k) => (k in at ? at[k]! : base));

test('bearish divergence: higher price high, lower oscillator high', () => {
  const bars = pivotBars(40, { 10: 110, 25: 112 }, {});
  const ev = findDivergences(bars, oscAt(40, { 10: 80, 25: 60 }), 'RSI', OPTS);
  assert.equal(ev.length, 1);
  assert.deepEqual(
    { kind: ev[0]!.kind, from: ev[0]!.from, to: ev[0]!.to, confirmed: ev[0]!.confirmed },
    { kind: 'bearish', from: 10, to: 25, confirmed: 28 },
  );
  assert.equal(ev[0]!.priceFrom, 110);
  assert.equal(ev[0]!.priceTo, 112);
});

test('bullish divergence: lower price low, higher oscillator low', () => {
  const bars = pivotBars(40, {}, { 10: 90, 25: 88 });
  const ev = findDivergences(bars, oscAt(40, { 10: 20, 25: 35 }), 'CVD', OPTS);
  assert.equal(ev.length, 1);
  assert.equal(ev[0]!.kind, 'bullish');
  assert.equal(ev[0]!.confirmed, 28); // known 3 bars after the pivot, not at bar 25
});

test('no-divergence control: oscillator confirms both price extremes', () => {
  const bars = pivotBars(40, { 10: 110, 25: 112 }, { 12: 90, 27: 88 });
  const osc = oscAt(40, { 10: 80, 25: 85, 12: 20, 27: 15 });
  assert.deepEqual(findDivergences(bars, osc, 'RSI', OPTS), []);
});

test('insufficient data yields no events, never fabricated values', () => {
  const bars = pivotBars(40, { 10: 110, 25: 112 }, {});
  assert.deepEqual(findDivergences(bars.slice(0, 5), oscAt(5, {}), 'RSI', OPTS), []); // too few bars
  assert.deepEqual(findDivergences(bars, oscAt(40, { 10: null, 25: 60 }), 'RSI', OPTS), []); // null osc at pivot
  assert.deepEqual(findDivergences(bars, oscAt(39, {}), 'RSI', OPTS), []); // misaligned oscillator
  // second pivot unconfirmed at the right edge (needs 3 bars after it)
  const edge = pivotBars(40, { 10: 110, 38: 112 }, {});
  assert.deepEqual(findDivergences(edge, oscAt(40, { 10: 80, 38: 60 }), 'RSI', OPTS), []);
  // pivots farther apart than maxGap are not paired
  assert.deepEqual(findDivergences(bars, oscAt(40, { 10: 80, 25: 60 }), 'RSI', { ...OPTS, maxGap: 10 }), []);
});

test('cvd estimate: null without volume, signed by the tick rule with volume', () => {
  const noVol: Bar[] = pivotBars(6, {}, {}).map((b) => ({ ...b, volume: undefined }));
  assert.deepEqual(cvdEstimateValues(noVol, 'Never'), [null, null, null, null, null, null]);
  const bars: Bar[] = [
    { time: T0, open: 100, high: 101, low: 99, close: 101, volume: 30 }, // up bar: +30
    { time: T0 + 60_000, open: 101, high: 101, low: 99, close: 100, volume: 10 }, // down bar: -10
    { time: T0 + 120_000, open: 100, high: 100, low: 100, close: 100 }, // no volume: gap, not 0
    { time: T0 + 180_000, open: 100, high: 102, low: 100, close: 102, volume: 5 }, // +5 resumes
  ];
  assert.deepEqual(cvdEstimateValues(bars, 'Never'), [30, 20, null, 25]);
});

/** Price higher high on collapsing CVD: strong up-leg, heavy down-leg, weak up-leg. */
function cvdBearishBars(): Bar[] {
  const closes: number[] = [];
  const vols: number[] = [];
  const leg = (from: number, to: number, steps: number, vol: number) => {
    for (let s = 1; s <= steps; s++) { closes.push(from + ((to - from) * s) / steps); vols.push(vol); }
  };
  closes.push(100); vols.push(100);
  leg(100, 110, 10, 100); // peak 1 at bar 10, CVD +1000
  leg(110, 102, 7, 500); // heavy selling
  leg(102, 112, 8, 10); // peak 2 at bar 25, CVD still far below peak 1
  leg(112, 105, 7, 100); // confirms the pivot
  return closes.map((c, k) => ({
    time: T0 + k * 60_000, open: k ? closes[k - 1]! : c - 1,
    high: c + 0.5, low: c - 0.5, close: c, volume: vols[k],
  }));
}

const run = (symbol: string, over: Record<string, string | number | boolean> = {}) =>
  priceFlowDivergence.compute(cvdBearishBars(), { ...defaults(priceFlowDivergence), mode: 'CVD', left: 3, right: 3, ...over },
    { series: {}, timeframe: 'M15', symbol });

test('spec: crypto CVD leg is a labelled tick-rule estimate and marks the divergence', () => {
  const out = run('BTCUSD');
  assert.equal(out.markers?.length, 1);
  assert.equal(out.markers![0]!.text, 'Bear CVD +3'); // lag cue: confirmed right=3 bars after the pivot
  assert.match(JSON.stringify(out.table), /tick-rule estimate/);
  assert.match(JSON.stringify(out.table), /confirmed 3 bars after pivot/);
});

test('spec: FX/gold CVD is unavailable by default, proxy only when explicitly enabled', () => {
  const off = run('EURUSD');
  assert.deepEqual(off.markers, []);
  assert.match(JSON.stringify(off.table), /unavailable on FX\/gold/);
  const proxy = run('XAUUSD', { proxyCvd: true });
  assert.equal(proxy.markers?.length, 1);
  assert.match(JSON.stringify(proxy.table), /tick-volume proxy estimate/);
});

test('spec: no alerts input (alerts stay default OFF / unwired), bounded inputs', () => {
  assert.ok(!priceFlowDivergence.inputs.some((i) => /alert/i.test(i.key)));
  for (const i of priceFlowDivergence.inputs) {
    if (i.type === 'int') assert.ok(i.max != null && i.min != null, `${i.key} unbounded`);
  }
});

test('pairs crossing a CVD anchor reset are not compared (values not comparable)', () => {
  const bars = pivotBars(40, { 10: 110, 25: 112 }, {});
  const osc = oscAt(40, { 10: 80, 25: 60 });
  const segments = Array.from({ length: 40 }, (_, k) => (k < 20 ? 1 : 2));
  assert.deepEqual(findDivergences(bars, osc, 'CVD', { ...OPTS, segments }), []);
  assert.equal(findDivergences(bars, osc, 'CVD', { ...OPTS, segments: segments.map(() => 1) }).length, 1);
  // daily anchor ids change at UTC midnight, 'Never' never resets
  const twoDays = pivotBars(4, {}, {}).map((b, k) => ({ ...b, time: T0 + k * 86_400_000 }));
  assert.equal(new Set(cvdAnchorSegments(twoDays, 'D')).size, 4);
  assert.deepEqual(cvdAnchorSegments(twoDays, 'Never'), [0, 0, 0, 0]);
});

test('spec: OI leg is labelled unavailable and never fabricated from volume', () => {
  const out = run('BTCUSD', { mode: 'OI' });
  assert.deepEqual(out.markers, []);
  assert.match(JSON.stringify(out.table), /OI source.*unavailable \(no open interest in chart bars\)/);
  // default mode also states the OI basis honestly in the table
  assert.match(JSON.stringify(run('BTCUSD').table), /unavailable \(no open interest/);
});

test('spec: CVD anchor default aligns with tt.cvd (daily reset)', () => {
  const anchor = priceFlowDivergence.inputs.find((i) => i.key === 'anchor');
  assert.equal(anchor?.defval, 'D');
});
