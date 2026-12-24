import { test } from 'node:test';
import assert from 'node:assert/strict';
import { labelAligns } from '../src/lib/tradeLineLabels.ts';
test('close lines stagger, far lines stay centred', () => {
  assert.deepEqual(labelAligns([3639.47, 3641.31]), ['bottom', 'top']);
  assert.deepEqual(labelAligns([3600, 3700]), ['center', 'center']);
  assert.deepEqual(labelAligns([]), []);
});
import { isPhantomTradeLine, stripTradeLinesFromDoc } from '../src/lib/tradeLineLabels.ts';
test('phantom prep lines on empty account are purged, real owned lines kept', () => {
  const phantom = [
    { id: 'a', type: 'hline', text: { value: 'Sell 0.18' } },
    { id: 'b', type: 'hline', text: { value: '0.18 -10.07 USD' } },
    { id: 'c', type: 'hline', text: { value: '0.18 +20.15 USD' } },
    { id: 'd', type: 'hline', props: { tt: 'tt-order' }, text: { value: 'Open position · Sell 0.18' } },
  ];
  for (const d of phantom) assert.equal(isPhantomTradeLine(d, new Set()), true, d.id);
  assert.equal(isPhantomTradeLine(phantom[3], new Set(['d'])), false); // real position owns it
  assert.equal(isPhantomTradeLine({ id: 'e', type: 'hline', text: { value: 'Boss support' } }, new Set()), false);
  assert.equal(isPhantomTradeLine({ id: 'f', type: 'trendline', text: { value: 'Sell 0.18' } }, new Set()), false);
});
test('captured tab document never persists trade lines', () => {
  const doc = { cells: [{ drawings: [
    { id: 'a', type: 'hline', props: { tt: 'tt-prep' }, text: { value: 'Sell 0.18' } },
    { id: 'b', type: 'hline', text: { value: '0.18 +20.15 USD' } },
    { id: 'c', type: 'trendline', text: { value: 'Boss trend' } },
  ] }] };
  const out = stripTradeLinesFromDoc(doc);
  assert.deepEqual(out.cells[0].drawings.map((d: any) => d.id), ['c']);
  assert.equal(doc.cells[0].drawings.length, 3); // original untouched
});
