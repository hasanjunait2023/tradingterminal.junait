// Pure helpers of the look-ahead / repaint checker and the data panels.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareTrades, comparePlots, fmtAgo, realismLine, sameValue, seriesAt, sortGaps, summarize, truncationPoints, type Bar } from '../src/lib/repaintCheck.ts';

test('truncation points spread over the second half and stay inside the bar set', () => {
  const p = truncationPoints(1000, 8, 100);
  assert.equal(p.length, 8);
  assert.ok(p[0]! >= 500 && p[p.length - 1]! === 999);
  assert.deepEqual([...p].sort((a, b) => a - b), p);
  assert.deepEqual(truncationPoints(80, 8, 100), []);
});

test('sameValue tolerates float noise and treats na alike', () => {
  assert.ok(sameValue(1.0000000001, 1));
  assert.ok(!sameValue(1.01, 1));
  assert.ok(sameValue(null, NaN));
  assert.ok(!sameValue(null, 1));
});

test('plots: an unchanged causal plot passes, a value that moves is repaint or future data', () => {
  const full = { ma: [{ time: 1, value: 10 }, { time: 2, value: 11 }, { time: 3, value: 12 }, { time: 4, value: 13 }] };
  assert.deepEqual(comparePlots(full, { ma: [{ time: 1, value: 10 }, { time: 2, value: 11 }, { time: 3, value: 12 }] }, 3), []);
  const ch = comparePlots(full, { ma: [{ time: 1, value: 10 }, { time: 2, value: 10.5 }, { time: 3, value: 99 }] }, 3);
  assert.deepEqual(ch.map((c) => [c.time, c.kind]), [[2, 'future data'], [3, 'repaint']]);
});

test('trades entered only in one run are reported', () => {
  const full = [{ side: 'long', entry: { time: 5 } }, { side: 'short', entry: { time: 9 } }];
  assert.deepEqual(compareTrades(full, [{ side: 'long', entry: { time: 5 } }], 8), []);
  const ch = compareTrades(full, [{ side: 'long', entry: { time: 6 } }], 8);
  assert.equal(ch.length, 2);
});

test('seriesAt keeps closed higher-timeframe bars and rebuilds the forming one from chart bars', () => {
  const H = 3_600_000, M = 900_000;
  const htf: Bar[] = [0, 1, 2].map((i) => ({ time: i * H, open: i, high: i + 5, low: i - 5, close: i + 1 }));
  const chart: Bar[] = Array.from({ length: 12 }, (_, i) => ({ time: i * M, open: 100 + i, high: 101 + i, low: 99 + i, close: 100.5 + i }));
  const at = seriesAt(htf, 5 * M, H, M, chart); // chart bar 5 (01:15) is the newest
  assert.equal(at.length, 2);
  assert.deepEqual(at[1], { time: H, open: 104, high: 106, low: 103, close: 105.5, volume: 0 });
  assert.equal(seriesAt(htf, 5 * M, H, M).length, 1); // another symbol: the forming bar is dropped
});

test('summary wording and de-duplication', () => {
  assert.equal(summarize([], 8).summary, 'No repaint found on 8 checks');
  const c = { time: 3, what: 'ma', kind: 'repaint' as const, truncated: '1', full: '2', checkedAt: 3 };
  const s = summarize([c, { ...c, checkedAt: 5 }], 8);
  assert.equal(s.changes.length, 1); assert.equal(s.repaint, 1); assert.ok(!s.ok);
});

test('realism line, gap order and age', () => {
  assert.equal(realismLine({ data_source: 'local store', spread_mode: 'variable', spread_used: { quotes: 3, profile: 2, fixed: 0 }, fills: 'ticks', ticks_used: 1200 }),
    'Data: local store · variable spread (quotes 3, hour profile 2, fixed 0 bars) · real-tick fills (1,200 ticks)');
  assert.equal(realismLine(null), '');
  const g = sortGaps([{ kind: 'weekend', missing_minutes: 2800 }, { kind: 'gap', missing_minutes: 4 }, { kind: 'daily break', missing_minutes: 5 }]);
  assert.deepEqual(g.map((x) => x.kind), ['gap', 'daily break', 'weekend']);
  assert.equal(fmtAgo(1000, 1000 + 3 * 60_000), '3 min ago');
  assert.equal(fmtAgo(null), '—');
});
