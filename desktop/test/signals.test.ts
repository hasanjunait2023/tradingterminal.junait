import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ageLabel, isStale, itemLabel, normalizeSignal, stripSummary } from '../src/panels/signals.ts';

const raw = {
  id: 7, session: 'NEW YORK SCALP', clock: '19:33', ts_ms: 1_700_000_000_000, source: 'schedule',
  text: '🎯 NEW YORK SCALP · 19:33',
  go: [{ symbol: '', note: 'এখন কিছু নেই — অপেক্ষা করো' }],
  wait: [
    { symbol: 'Silver', chart_symbol: 'XAGUSD', side: 'sell', score: 77, note: 'OR break' },
    { symbol: 'NZD/USD', chart_symbol: 'NZDUSD', side: 'buy', score: 76, note: '4H/1H/15m align' },
  ],
  skip: [{ symbol: 'EUR/JPY', chart_symbol: 'EURJPY', score: 21 }],
};

test('normalize + strip summary counts', () => {
  const s = normalizeSignal(raw)!;
  assert.equal(s.session, 'NEW YORK SCALP');
  assert.deepEqual(stripSummary(s), { go: 1, wait: 2, skip: 1, label: 'NEW YORK SCALP · 19:33' });
  assert.equal(normalizeSignal(null), null);
  assert.equal(normalizeSignal({}), null);
  assert.equal(stripSummary(null).label, 'No signal yet');
});

test('age label and stale threshold', () => {
  const t0 = 1_700_000_000_000;
  assert.equal(ageLabel(t0, t0 + 30_000), 'just now');
  assert.equal(ageLabel(t0, t0 + 12 * 60000), '12m ago');
  assert.equal(ageLabel(t0, t0 + 125 * 60000), '2h 5m ago');
  assert.equal(isStale(t0, t0 + 39 * 60000), false);
  assert.equal(isStale(t0, t0 + 41 * 60000), true);
});

test('item label', () => {
  const s = normalizeSignal(raw)!;
  assert.equal(itemLabel(s.wait[0]), 'Silver SELL 77');
  assert.equal(itemLabel(s.skip[0]), 'EUR/JPY 21');
});
