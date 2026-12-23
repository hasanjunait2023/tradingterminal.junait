// Alert form rules (src/panels/alertForm.ts): operand timeframes, the trend + cross builder, watchlist targets and
// message placeholders.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCondition, insertAt, parseSymbols, targetFields, unknownPlaceholders, withTf, FX28, MAX_WATCH_SYMBOLS } from '../src/panels/alertForm.ts';

test('an operand gets its own timeframe only when it differs from the alert', () => {
  assert.deepEqual(withTf({ ind: 'ema', len: 9 }, '', '5'), { ind: 'ema', len: 9 });
  assert.deepEqual(withTf({ ind: 'ema', len: 9 }, '5', '5'), { ind: 'ema', len: 9 });
  assert.deepEqual(withTf({ ind: 'ema', len: 9 }, '60', '5'), { ind: 'ema', len: 9, tf: '60' });
  const c = buildCondition('ema-cross', { timeframe: '5', fast: 9, slow: 21, op: 'crosses_above', fastTf: '', slowTf: '60' });
  assert.deepEqual(c, { left: { ind: 'ema', len: 9 }, op: 'crosses_above', right: { ind: 'ema', len: 21, tf: '60' } });
  assert.deepEqual(buildCondition('rsi', { timeframe: '5', len: 14, level: 30, op: '<', rsiTf: '240' }).left, { ind: 'rsi', len: 14, tf: '240' });
});

test('trend + cross: H1 EMA(50) rising and an M5 EMA(9)/EMA(21) cross up (or both down)', () => {
  const up = buildCondition('trend-cross', { timeframe: '5', trendTf: '60', trendLen: 50, trendDir: 'rising', fast: 9, slow: 21 });
  assert.deepEqual(up, { all: [
    { left: { ind: 'ema', len: 50, tf: '60' }, op: 'rising' },
    { left: { ind: 'ema', len: 9 }, op: 'crosses_above', right: { ind: 'ema', len: 21 } },
  ] });
  const down = buildCondition('trend-cross', { timeframe: '5', trendTf: '240', trendLen: 200, trendDir: 'falling', fast: 9, slow: 21 });
  assert.equal(down.all[0].op, 'falling');
  assert.equal(down.all[1].op, 'crosses_below');
  assert.equal(down.all[0].left.tf, '240');
});

test('price and drawing alerts stay single-timeframe (wick-safe level rules)', () => {
  assert.deepEqual(buildCondition('price', { op: '>', price: '2650.5', timeframe: '60' }), { left: { src: 'close' }, op: '>', right: { value: 2650.5 } });
});

test('watchlist targets', () => {
  assert.deepEqual(targetFields('symbol', 'XAUUSD', ['EURUSD'], ''), { symbol: 'XAUUSD', symbols: [], watchlist: '' });
  const w = targetFields('watchlist', 'XAUUSD', ['EURUSD', 'GBPUSD'], '');
  assert.deepEqual(w, { symbol: 'My watchlist (2)', symbols: ['EURUSD', 'GBPUSD'], watchlist: 'My watchlist' });
  assert.equal(targetFields('fx28', 'X', [], '').symbols.length, 28);
  assert.equal(new Set(FX28).size, 28);
  assert.deepEqual(parseSymbols('xauusd, eurusd\nEURUSD  gbpusd;'), ['XAUUSD', 'EURUSD', 'GBPUSD']);
  assert.equal(targetFields('list', 'X', [], '').error, 'The list is empty');
  const big = Array.from({ length: MAX_WATCH_SYMBOLS + 1 }, (_, i) => `S${i}`).join(',');
  assert.match(targetFields('list', 'X', [], big).error || '', /At most 60/);
});

test('placeholders: insert at the caret, flag unknown names', () => {
  assert.deepEqual(insertAt('ab', 1, '{{close}}'), { text: 'a{{close}}b', pos: 10 });
  assert.deepEqual(insertAt('ab', null, '{{x}}'), { text: 'ab{{x}}', pos: 7 });
  assert.deepEqual(unknownPlaceholders('{{symbol}} {{ closee }} {{x}} {{x}} {close}', ['symbol', 'close']), ['closee', 'x']);
});
