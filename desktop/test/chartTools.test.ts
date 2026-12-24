import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCustomTimeframe, tfLabel } from '../src/panels/chartTools.ts';
import {
  RIGHT_RAIL_WIDTH, parseRightPanel, rightTargetWidth, serializeRightPanel, toggleRightPanel,
} from '../src/panels/rightPanel.ts';
import { sessionBreakBars, sessionBreaks } from '../src/plugins/indicators/sessions.ts';

test('custom timeframe: 3m and friends parse, unsupported refused', () => {
  assert.deepEqual(parseCustomTimeframe('3m'), { tf: '3', label: '3m' });
  assert.deepEqual(parseCustomTimeframe('3'), { tf: '3', label: '3m' });
  assert.deepEqual(parseCustomTimeframe('2h'), { tf: '120', label: '2h' });
  assert.deepEqual(parseCustomTimeframe('45s'), { tf: '45S', label: '45s' });
  assert.deepEqual(parseCustomTimeframe('1d'), { tf: 'D', label: '1D' });
  assert.deepEqual(parseCustomTimeframe('1M'), { tf: 'M', label: '1M' });
  assert.equal(parseCustomTimeframe('7m'), null); // MT5 has no M7
  assert.equal(parseCustomTimeframe('90m'), null);
  assert.equal(parseCustomTimeframe(''), null);
  assert.equal(parseCustomTimeframe('abc'), null);
  assert.equal(tfLabel('15'), '15m');
  assert.equal(tfLabel('240'), '4h');
  assert.equal(tfLabel('D'), '1D');
});

test('right panel minimize state round-trips and remembers width', () => {
  const open = parseRightPanel(null);
  assert.deepEqual(open, { collapsed: false, width: 280 });
  const closed = toggleRightPanel(open, 340);
  assert.deepEqual(closed, { collapsed: true, width: 340 });
  assert.equal(rightTargetWidth(closed), RIGHT_RAIL_WIDTH);
  const reopened = toggleRightPanel(closed, RIGHT_RAIL_WIDTH);
  assert.deepEqual(reopened, { collapsed: false, width: 340 });
  assert.deepEqual(parseRightPanel(serializeRightPanel(closed)), closed);
  assert.deepEqual(parseRightPanel('junk'), open);
  assert.equal(parseRightPanel('{"collapsed":true,"width":99999}').width, 720);
});

test('session break bars land on session opens', () => {
  const day = Date.UTC(2026, 11, 23); // Wednesday
  const bars = Array.from({ length: 25 }, (_, h) => ({ time: day + (h - 1) * 3600000 }));
  const hits = sessionBreakBars(bars);
  assert.deepEqual(hits.map((h) => [h.name, h.index]),
    [['Tokyo', 1], ['London', 8], ['New York', 13], ['Sydney', 22]]);
  // cutoff drops older breaks
  assert.equal(sessionBreakBars(bars, undefined, day + 13 * 3600000).length, 1);
});

test('session breaks spec paints vertical dashed segs with labels', () => {
  const day = Date.UTC(2026, 11, 23);
  const bars = Array.from({ length: 48 }, (_, h) => ({
    time: day + h * 3600000, open: 100, high: 101, low: 99, close: 100, volume: 1,
  }));
  const out = sessionBreaks.compute(bars as any, { Tokyo: true, London: true, 'New York': true, Sydney: false, labels: true, days: 14 }, {} as any);
  assert.ok(out.segs && out.segs.length >= 4);
  for (const seg of out.segs!) {
    assert.equal(seg.x1, seg.x2); // vertical
    assert.equal(seg.extend, 'both');
    assert.equal(seg.style, 'dashed');
  }
  assert.ok(out.labels?.some((l) => l.text.startsWith('London')));
});
