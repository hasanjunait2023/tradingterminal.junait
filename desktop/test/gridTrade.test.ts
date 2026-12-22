// UX-05: in a multi-chart grid the one-click strip and click-to-place belong to the ACTIVE
// cell only, trading that cell's symbol. These pure rules decide the target; anything unknown
// fails closed (no strip, no popover) rather than trading the store's symbol from the wrong cell.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cellSymbol, gridTradeTarget, overlayRect } from '../src/panels/gridTrade.ts';

const cells = [
  { id: 'c1', symbol: 'XAUUSD' },
  { id: 'c2', symbol: 'MT5:EURUSD' },
  { id: 'c3', symbol: 'GBPUSD' },
  { id: 'c4', symbol: '' },
];

test('cellSymbol strips the provider prefix and rejects blanks', () => {
  assert.equal(cellSymbol('MT5:EURUSD'), 'EURUSD');
  assert.equal(cellSymbol('XAUUSD'), 'XAUUSD');
  assert.equal(cellSymbol('  EURUSD '), 'EURUSD');
  for (const bad of ['', '   ', 'MT5:', null, undefined]) assert.equal(cellSymbol(bad as any), null, String(bad));
});

test('grid target is the active cell with that cell\'s symbol', () => {
  assert.deepEqual(gridTradeTarget(cells, 'c2'), { cellId: 'c2', symbol: 'EURUSD' });
  assert.deepEqual(gridTradeTarget(cells, 'c1'), { cellId: 'c1', symbol: 'XAUUSD' });
});

test('grid target fails closed: no active cell, unknown cell, or blank symbol', () => {
  assert.equal(gridTradeTarget(cells, null), null);
  assert.equal(gridTradeTarget(cells, undefined), null);
  assert.equal(gridTradeTarget(cells, 'gone'), null);
  assert.equal(gridTradeTarget(cells, 'c4'), null);
  assert.equal(gridTradeTarget([], 'c1'), null);
});

test('overlayRect places the controls over the active cell, relative to the wrap', () => {
  const wrap = { left: 100, top: 50, width: 800, height: 600 };
  assert.deepEqual(
    overlayRect({ left: 500, top: 350, width: 400, height: 300 }, wrap),
    { left: 400, top: 300, width: 400, height: 300 },
  );
  // a cell partly outside the wrap (mid layout change) is clamped inside, never negative
  assert.deepEqual(
    overlayRect({ left: 60, top: 20, width: 400, height: 300 }, wrap),
    { left: 0, top: 0, width: 400, height: 300 },
  );
  assert.deepEqual(
    overlayRect({ left: 700, top: 550, width: 400, height: 300 }, wrap),
    { left: 400, top: 300, width: 400, height: 300 },
  );
  // degenerate geometry: no overlay at all
  assert.equal(overlayRect({ left: 100, top: 50, width: 0, height: 300 }, wrap), null);
  assert.equal(overlayRect({ left: 100, top: 50, width: 400, height: 300 }, { ...wrap, width: 0 }), null);
  assert.equal(overlayRect(null, wrap), null);
  assert.equal(overlayRect({ left: NaN, top: 50, width: 400, height: 300 }, wrap), null);
});
