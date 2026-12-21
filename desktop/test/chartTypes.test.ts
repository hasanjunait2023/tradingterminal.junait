// Chart-type builders checked against hand-worked series.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atrBox, kagi, lineBreak, pointFigure, rangeBars, renko } from '../src/plugins/chartTypes/build.ts';
import type { Bar } from '../src/plugins/indicators/math.ts';

const series = (closes: number[]): Bar[] => closes.map((c, i) => ({ time: i * 60_000, open: i ? closes[i - 1]! : c, high: Math.max(c, i ? closes[i - 1]! : c), low: Math.min(c, i ? closes[i - 1]! : c), close: c }));

test('renko: one brick per box, reversal needs two boxes', () => {
  const b = series([100, 101, 102.5, 103.2, 102.1, 101.4, 100.9, 99.8]);
  const r = renko(b, 1);
  // up 100->101, 101->102, 102->103; drop to 101.4 is only 1.6 below 103: no reversal yet;
  // 100.9 is 2.1 below 103: reversal brick 102->101; 99.8 -> next brick 101->100
  assert.deepEqual(r.map((x) => [x.open, x.close]), [[100, 101], [101, 102], [102, 103], [102, 101], [101, 100]]);
  assert.deepEqual(r.map((x) => x.index), [1, 2, 3, 6, 7]);
});

test('three-line break needs the close beyond the last three lines to reverse', () => {
  const b = series([10, 11, 12, 13, 12.5, 10.5, 9.5, 14]);
  const lb = lineBreak(b, 3);
  // up lines to 11, 12, 13; 12.5 and 10.5 stay above the low of the last three lines (10): no line;
  // 9.5 < 10: down line from 12 to 9.5; 14 > high of the last three lines (13): up line from 12
  assert.deepEqual(lb.map((x) => [x.open, x.close]), [[10, 10], [10, 11], [11, 12], [12, 13], [12, 9.5], [12, 14]]);
});

test('kagi turns on a reversal of at least the reversal amount', () => {
  const b = series([10, 12, 14, 13.5, 11, 11.5, 15]);
  const k = kagi(b, 2);
  assert.deepEqual(k.map((p) => [p.index, p.price]), [[0, 10], [2, 14], [4, 11], [6, 15]]);
  assert.equal(k[k.length - 1]!.thick, true); // 15 broke the 14 shoulder: thick (yang) line
});

test('point & figure: X column up, O column after a 3-box reversal', () => {
  const b = series([100, 101, 103, 105, 104, 101.5, 99]);
  const cols = pointFigure(b, 1, 3);
  assert.equal(cols[0]!.x, true);
  assert.equal(cols[0]!.from, 101);
  assert.equal(cols[0]!.to, 105);
  assert.equal(cols[1]!.from, 104);
  assert.equal(cols[1]!.x, false);
  assert.equal(cols[1]!.to, 99); // boxes down to the 99 box
});

test('range bars each span exactly the range', () => {
  const b: Bar[] = [{ time: 0, open: 100, high: 103.5, low: 99.5, close: 103 }];
  const rb = rangeBars(b, 1);
  assert.ok(rb.length >= 3);
  for (const x of rb) assert.ok(Math.abs(x.high - x.low - 1) < 1e-9);
});

test('ATR box rounds to three significant digits', () => {
  const b: Bar[] = Array.from({ length: 30 }, (_, i) => ({ time: i, open: 100, high: 101.2345, low: 100, close: 100.5 }));
  assert.equal(atrBox(b), 1.23);
});
