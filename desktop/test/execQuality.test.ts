// Execution quality helpers: formats, tones, retcode names, period start and the slippage-by-hour bars.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultView, fmtMoney, fmtMs, fmtPips, fmtPrice, priceDecimals, retcodeLabel, rtTone, slipHours, slipTone, xqSince, type XqGroup } from '../src/panels/execQualityRules.ts';

test('round trip and slippage formats', () => {
  assert.equal(fmtMs(84.6), '85 ms');
  assert.equal(fmtMs(1240), '1.24 s');
  assert.equal(fmtMs(null), '—');
  assert.equal(fmtPips(-3), '-3.0');
  assert.equal(fmtPips(0.26), '+0.3');
  assert.equal(fmtPips(-0.04), '0.0');
  assert.equal(fmtPips(undefined), '—');
  assert.equal(fmtMoney(-1234.5), '-1,234.50');
  assert.equal(fmtMoney(5), '+5.00');
  assert.equal(fmtMoney(0), '0.00');
});

test('tones: negative slippage is bad, a rounded zero is neutral, slow p95 warns', () => {
  assert.equal(slipTone(-0.3), 'bad');
  assert.equal(slipTone(0.3), 'good');
  assert.equal(slipTone(-0.04), '');
  assert.equal(slipTone(null), '');
  assert.equal(slipTone(-0.004, 0.01), '');
  assert.equal(slipTone(-0.4, 0.01), 'bad');
  assert.equal(rtTone(1500), 'warn');
  assert.equal(rtTone(300), '');
});

test('retcode labels', () => {
  assert.equal(retcodeLabel(10004), '10004 Requote');
  assert.equal(retcodeLabel(10019), '10019 Not enough money');
  assert.equal(retcodeLabel(4756), '4756');
  assert.equal(retcodeLabel(null), 'No answer');
});

test('period start', () => {
  const now = 1_766_400_000_000;
  assert.equal(xqSince('7', now), now - 7 * 86_400_000);
  assert.equal(xqSince('all', now), 0);
  assert.equal(xqSince('nonsense', now), now - 30 * 86_400_000);
});

test('slippage by hour: 24 bars scaled to the largest, sides by sign', () => {
  const g = (key: number, v: number | null, count = 1) => ({ key, slip_avg_pips: v, count } as unknown as XqGroup);
  const bars = slipHours([g(14, -2), g(15, 1), g(3, 0), g(9, null, 2)]);
  assert.equal(bars.length, 24);
  assert.deepEqual(bars[14], { hour: 14, value: -2, count: 1, height: 100, side: 'down' });
  assert.deepEqual(bars[15], { hour: 15, value: 1, count: 1, height: 50, side: 'up' });
  assert.equal(bars[3].side, 'none');
  assert.equal(bars[9].value, null);
  assert.equal(bars[9].count, 2);
  assert.equal(bars[0].count, 0);
});

test('opens on the simulator only when there is nothing real', () => {
  assert.equal(defaultView({ real: { count: 0 } as any, sim: { count: 3 } as any }), 'sim');
  assert.equal(defaultView({ real: { count: 1 } as any, sim: { count: 3 } as any }), 'real');
  assert.equal(defaultView({ real: { count: 0 } as any, sim: { count: 0 } as any }), 'real');
});

test('prices in a column share their decimals per symbol', () => {
  const d = priceDecimals([{ symbol: 'XAUUSD', price: 2840.2, fill: 2840.2 }, { symbol: 'XAUUSD', price: 2840.32, fill: null },
    { symbol: 'EURUSD', price: 1.1, fill: 1.10003 }]);
  assert.deepEqual(d, { XAUUSD: 2, EURUSD: 5 });
  assert.equal(fmtPrice(2840.2, d.XAUUSD), '2840.20');
  assert.equal(fmtPrice(null, 2), '—');
});
