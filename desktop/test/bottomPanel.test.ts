import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BOTTOM_COLLAPSED_HEIGHT, bottomTargetHeight, clampBottomHeight, fmtMoney, fmtSignedMoney,
  parseBottomPanel, serializeBottomPanel, summarizeBottom, tilesMigrationRef, toggleBottomPanel,
} from '../src/panels/bottomPanel.ts';

test('defaults: expanded, 220px, positions tab', () => {
  assert.deepEqual(parseBottomPanel(null), { collapsed: false, height: 220, tab: 'positions' });
  assert.deepEqual(parseBottomPanel('not json'), { collapsed: false, height: 220, tab: 'positions' });
  assert.deepEqual(parseBottomPanel('{"collapsed":"yes","height":"x","tab":"nope"}'),
    { collapsed: false, height: 220, tab: 'positions' });
});

test('persist shape round-trips collapsed + height + tab', () => {
  const s = { collapsed: true, height: 340, tab: 'journal' };
  assert.deepEqual(parseBottomPanel(serializeBottomPanel(s)), s);
});

test('height clamped to sane range', () => {
  assert.equal(clampBottomHeight(10), 120);
  assert.equal(clampBottomHeight(5000), 900);
  assert.equal(clampBottomHeight(NaN), 220);
  assert.equal(parseBottomPanel('{"height":40}').height, 120);
});

test('collapse remembers live height; expand returns to it', () => {
  const open = { collapsed: false, height: 220, tab: 'positions' };
  const shut = toggleBottomPanel(open, 415);
  assert.equal(shut.collapsed, true);
  assert.equal(shut.height, 415);
  assert.equal(bottomTargetHeight(shut), BOTTOM_COLLAPSED_HEIGHT);
  const back = toggleBottomPanel(shut, BOTTOM_COLLAPSED_HEIGHT);
  assert.equal(back.collapsed, false);
  assert.equal(bottomTargetHeight(back), 415);
});

test('collapsing from an already-tiny height keeps the remembered height', () => {
  const shut = toggleBottomPanel({ collapsed: false, height: 300, tab: 'backtest' }, 40);
  assert.equal(shut.height, 300);
  assert.equal(shut.tab, 'backtest');
});

test('slim summary: count, floating sum, equity null-safe', () => {
  assert.deepEqual(summarizeBottom([{ profit: 10.5 }, { profit: -3 }, { profit: NaN }], 1017.3),
    { count: 3, floating: 7.5, equity: 1017.3 });
  assert.deepEqual(summarizeBottom([], undefined), { count: 0, floating: 0, equity: null });
});

test('money formatting stable', () => {
  assert.equal(fmtSignedMoney(0), '0.00');
  assert.match(fmtSignedMoney(12.3), /^\+12\.30$/);
  assert.match(fmtSignedMoney(-12.3), /^−12\.30$/);
  assert.equal(fmtMoney(null), '—');
});

test('tiles migration: saved layout gains Tiles in the bottom group, never twice', () => {
  assert.equal(tilesMigrationRef(['chart', 'positions', 'journal', 'backtest']), 'positions');
  assert.equal(tilesMigrationRef(['backtest', 'chart', 'screener']), 'backtest'); // quant: no positions
  assert.equal(tilesMigrationRef(['positions', 'tiles']), null); // already there: no duplicate
  assert.equal(tilesMigrationRef(['backtest', 'tiles']), null);
  assert.equal(tilesMigrationRef(['chart', 'watchlist']), null); // no anchor group
  assert.equal(tilesMigrationRef([]), null);
});
