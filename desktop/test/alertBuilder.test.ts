import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildCondition, parseCondition, emptyRow, expiryMs, expiryInput, shortcutCondition } from '../src/panels/alertBuilder.ts';

test('two-condition alert builds without JSON: price cross AND RSI below 30', () => {
  const rows = [
    { ...emptyRow(), left: 'close' as const, op: 'crosses_above', right: 'value' as const, rightValue: '2650' },
    { ...emptyRow('and'), left: 'rsi' as const, leftLen: '14', op: '<', right: 'value' as const, rightValue: '30' },
  ];
  assert.deepEqual(buildCondition(rows), {
    all: [
      { left: { src: 'close' }, op: 'crosses_above', right: { value: 2650 } },
      { left: { ind: 'rsi', len: 14 }, op: '<', right: { value: 30 } },
    ],
  });
});

test('session row and OR join', () => {
  const rows = [
    { ...emptyRow(), left: 'ema' as const, leftLen: '20', op: 'crosses_above', right: 'ema' as const, rightLen: '50' },
    { ...emptyRow('or'), left: 'session' as const, session: 'London' },
  ];
  const c = buildCondition(rows);
  assert.equal(c.any[1].session, 'London');
  assert.deepEqual(c.any[0].right, { ind: 'ema', len: 50 });
});

test('bad numbers are refused, not sent as NaN', () => {
  assert.throws(() => buildCondition([{ ...emptyRow(), rightValue: '' }]), /needs a number/);
  assert.throws(() => buildCondition([{ ...emptyRow(), left: 'rsi', leftLen: '0', rightValue: '30' }]), /1-2000/);
  assert.throws(() => buildCondition([]), /at least one/);
});

test('parseCondition round-trips builder output for edit-in-place', () => {
  const rows = [
    { ...emptyRow(), left: 'close' as const, op: '>', right: 'value' as const, rightValue: '2650.5' },
    { ...emptyRow('and'), left: 'rsi' as const, leftLen: '14', op: '<', right: 'value' as const, rightValue: '30' },
    { ...emptyRow('or'), left: 'session' as const, session: 'New York' },
  ];
  const back = parseCondition(buildCondition(rows));
  assert.ok(back);
  assert.deepEqual(buildCondition(back!), buildCondition(rows));
});

test('parseCondition refuses what the builder cannot show (advanced JSON instead)', () => {
  assert.equal(parseCondition({ left: { ind: 'macd' }, op: '>', right: 0 }), null);
  assert.equal(parseCondition({ not: { session: 'London' } }), null);
  assert.equal(parseCondition({ left: { line: [1, 2, 3, 4] }, op: '>', right: { src: 'close' } }), null);
  assert.equal(parseCondition(null), null);
});

test('parseCondition refuses right-nested mixed AND/OR instead of mangling it', () => {
  const leaf = (v: number) => ({ left: { src: 'close' }, op: '>', right: { value: v } });
  // A AND (B OR C) is not representable as left-fold rows; must open as advanced JSON
  assert.equal(parseCondition({ all: [leaf(1), { any: [leaf(2), leaf(3)] }] }), null);
  assert.equal(parseCondition({ any: [leaf(1), { all: [leaf(2), leaf(3)] }] }), null);
  // deeper / later positions too
  assert.equal(parseCondition({ all: [leaf(1), leaf(2), { any: [leaf(3), leaf(4)] }] }), null);
  // left-deep nesting (the builder's own shape) still round-trips exactly
  const leftDeep = { all: [{ any: [leaf(1), leaf(2)] }, leaf(3)] };
  const rows = parseCondition(leftDeep);
  assert.ok(rows);
  assert.deepEqual(buildCondition(rows!), leftDeep);
  const leftDeep2 = { any: [{ all: [{ any: [leaf(1), leaf(2)] }, leaf(3)] }, leaf(4)] };
  assert.deepEqual(buildCondition(parseCondition(leftDeep2)!), leftDeep2);
});

test('expiry: empty means never, past is refused, input round-trips', () => {
  const now = new Date('2026-12-22T12:00:00').getTime();
  assert.equal(expiryMs('', now), null);
  assert.throws(() => expiryMs('2026-12-22T11:00', now), /in the past/);
  const ms = expiryMs('2026-12-25T17:30', now)!;
  assert.equal(expiryInput(ms), '2026-12-25T17:30');
  assert.equal(expiryInput(null), '');
});

test('alert catalog shortcuts', () => {
  assert.deepEqual(shortcutCondition('channel', { upper: '105', lower: '95', mode: 'exit' }),
    { channel: { upper: { value: 105 }, lower: { value: 95 } }, mode: 'exit' });
  assert.throws(() => shortcutCondition('channel', { upper: '90', lower: '95' }));
  assert.deepEqual(shortcutCondition('move', { pct: '0.5', bars: '5', dir: 'up' }), { move: { pct: 0.5, bars: 5, dir: 'up' } });
  assert.deepEqual(shortcutCondition('session-event', { session: 'London', edge: 'close' }), { session_event: { session: 'London', edge: 'close' } });
  assert.deepEqual(shortcutCondition('event', { eventKind: 'signals_go', symbol: 'USDJPY' }), { event: { kind: 'signals_go', symbol: 'USDJPY' } });
  assert.deepEqual(shortcutCondition('drawing', { line: [0, 100, 1, 100], touch: true, tol: 0.05 }),
    { touch: { line: [0, 100, 1, 100], tol_pct: 0.05 } });
});
