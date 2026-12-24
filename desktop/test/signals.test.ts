import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ageLabel, isStale, itemLabel, normalizeSignal, scorePct, stripSummary, topGo, topItems } from '../src/panels/signals.ts';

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
  const sum = stripSummary(s);
  assert.deepEqual([sum.go, sum.wait, sum.skip], [1, 2, 1]);
  assert.equal(sum.label, 'NEW YORK SCALP'); // strip: session only, clock in title/popover
  assert.equal(sum.fullLabel, 'NEW YORK SCALP · 19:33');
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

test('topItems: best score first, cap 2 + overflow, note-only rows excluded', () => {
  const s = normalizeSignal({
    id: 9, session: 'London', clock: '14:00', ts_ms: 1, source: 'schedule', text: 'x',
    go: [
      { symbol: 'AUD/USD', chart_symbol: 'AUDUSD', side: 'buy', score: 56 },
      { symbol: 'Bitcoin', chart_symbol: 'BTCUSD', side: 'buy', score: 63 },
      { symbol: 'EUR/USD', chart_symbol: 'EURUSD', side: 'buy', score: 61 },
      { symbol: '', note: 'note only' },
    ],
    wait: [{ symbol: 'GBP/JPY', chart_symbol: 'GBPJPY', score: 33 }, { symbol: 'EUR/JPY', chart_symbol: 'EURJPY' }],
    skip: [],
  })!;
  const sum = stripSummary(s);
  assert.deepEqual(sum.goTop.shown.map((i) => i.chart_symbol), ['BTCUSD', 'EURUSD']);
  assert.equal(sum.goTop.more, 1);
  assert.deepEqual(sum.waitTop.shown.map((i) => i.chart_symbol), ['GBPJPY', 'EURJPY']); // null score last
  assert.equal(sum.waitTop.more, 0);
  assert.equal(topGo(s)?.chart_symbol, 'BTCUSD');
  assert.equal(topItems([], 2).more, 0);
});

test('scorePct clamps to a bar width', () => {
  assert.equal(scorePct(63), 63);
  assert.equal(scorePct(140), 100);
  assert.equal(scorePct(-5), 0);
  assert.equal(scorePct(null), null);
});

test('chart symbol normalization: every pair form opens (Boss USD/JPY click)', async () => {
  const { normalizeChartSymbol } = await import('../src/panels/signals.ts');
  for (const [raw, want] of [['USD/JPY','USDJPY'],['eur-usd','EURUSD'],['GBP/USD','GBPUSD'],
    ['XAU/USD','XAUUSD'],['Gold','XAUUSD'],['Silver','XAGUSD'],['BTC/USD','BTCUSD'],
    ['USOIL','USOIL'],['WTI','USOIL'],['nzd/jpy','NZDJPY']] as const)
    assert.equal(normalizeChartSymbol(raw), want, raw);
  const s = normalizeSignal({ go: [{ symbol: 'USD/JPY', chart_symbol: 'USD/JPY', side: 'buy', score: 80 }] })!;
  assert.equal(s.go[0].chart_symbol, 'USDJPY');
});
