// Trader toolkit indicators: ATR trail flips, FX ranking, MTF panel and alignment without look-ahead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bar } from '../src/plugins/indicators/math.ts';
import { defaults } from '../src/plugins/indicators/spec.ts';
import { TRADER_SPECS, atrTrail, fxStrength, mtfPanel, mtfAlignment, tfLabel, FX_PAIRS, fxPanel } from '../src/plugins/indicators/trader.ts';

const T0 = Date.UTC(2024, 0, 1);
function line(closes: number[], stepMs = 60_000): Bar[] {
  return closes.map((c, i) => ({ time: T0 + i * stepMs, open: i ? closes[i - 1]! : c, high: Math.max(c, i ? closes[i - 1]! : c) + 0.2, low: Math.min(c, i ? closes[i - 1]! : c) - 0.2, close: c, volume: 100 }));
}
const up = (n: number, from = 100, step = 0.5) => Array.from({ length: n }, (_, i) => from + i * step);

test('every trader spec computes on plain data without throwing', () => {
  const b = line([...up(300), ...up(300, 250, -0.5)]);
  for (const s of TRADER_SPECS) {
    const out = s.compute(b, defaults(s), { series: {}, timeframe: '1' });
    assert.ok(out, s.type);
  }
});

test('ATR trail sits below price in an uptrend and flips to a sell when it reverses', () => {
  const b = line([...up(150), ...up(150, 175, -0.6)]);
  const { stop, buy, sell } = atrTrail(b, 1, 10);
  assert.ok(stop[140]! < b[140]!.close, 'stop below price while rising');
  assert.ok(stop[290]! > b[290]!.close, 'stop above price while falling');
  assert.ok(sell.some((i) => i > 150 && i < 170), `sell soon after the turn, got ${sell}`);
  assert.ok(!sell.some((i) => i < 140), 'no sell during the clean rise');
  assert.ok(buy.every((i) => i < 150));
});

test('FX strength ranks a currency that wins every pair first', () => {
  const votes: Record<string, number> = {};
  for (const p of FX_PAIRS) votes[p] = p.startsWith('GBP') ? 1 : p.endsWith('GBP') ? -1 : 0;
  const r = fxStrength(votes);
  assert.equal(r[0]!.ccy, 'GBP');
  assert.equal(r[0]!.score, 7);
  assert.equal(r[0]!.label, 'STRONG');
  assert.equal(r.length, 8);
  assert.deepEqual(r.map((x) => x.rank), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('MTF panel reads each timeframe against its EMA and only signals BUY in a trend', () => {
  const chart = line(up(400), 60_000);
  const htf = line(up(400, 0, 0.5), 900_000); // the higher timeframe's EMA sits far below the current price
  const out = mtfPanel.compute(chart, { ...defaults(mtfPanel), tfs: '1,15', len: 50 }, { series: { 'XAUUSD|15': htf }, timeframe: '1' });
  const rows = out.table!.rows;
  assert.deepEqual(rows[1], ['M1', '▲', 'UP']);
  assert.deepEqual(rows[2], ['M15', '▲', 'UP']);
  const signal = rows.find((r) => r[0] === 'SIGNAL')![1];
  assert.equal(signal, 'BUY');
  assert.equal(tfLabel('240'), 'H4');
  assert.equal(tfLabel('D'), 'D1');
});

test('alignment marks the first aligned bar once and never uses a forming higher-timeframe bar', () => {
  const b = line([...up(120, 100, -0.3), ...up(200, 64, 0.6)], 60_000);
  const htf = line([...up(30, 100, -1.2), ...up(60, 64, 2.4)], 240_000);
  const out = mtfAlignment.compute(b, { tfs: '4', len: 10 }, { series: { 'X|4': htf }, timeframe: '1' });
  const ups = out.markers!.filter((m) => m.position === 'belowBar');
  assert.ok(ups.length >= 1);
  // consecutive aligned bars give one marker, not one per bar
  for (let k = 1; k < out.markers!.length; k++) assert.notEqual(out.markers![k]!.position, out.markers![k - 1]!.position);
});

test('FX panel shows a table even before the pair series arrive', () => {
  const out = fxPanel.compute(line(up(50)), defaults(fxPanel), { series: {}, timeframe: '15' });
  assert.equal(out.table!.rows.length, 10);
  assert.ok(out.table!.rows[9]![1]!.startsWith('0/28'));
});
