// Close-app guard (ATAS-style close warning, clean-room): closing with open
// positions / pending orders — above all a position with no stop loss — must be
// loud and specific, never silent; a fresh flat report closes silently; an
// unknown/stale report warns instead of reading as all-clear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore - plain CommonJS shared with the Electron main process, no types
import policy from '../electron/close-guard-policy.cjs';
import { closeGuardReport } from '../src/lib/positionsReport.ts';

const { sanitizeReport, summarize, closeWarning, REPORT_STALE_MS } = policy;
const pos = (over: Record<string, unknown> = {}) => ({
  symbol: 'XAUUSD', side: 'buy', volume: 0.1, sl: 2600, tp: 2700, account: 'Demo', ...over,
});
const report = (positions: unknown[] = [], pendings: unknown[] = []) =>
  sanitizeReport({ positions, pendings });

test('fresh flat report: close proceeds silently', () => {
  assert.equal(closeWarning(report(), 0), null);
  assert.equal(closeWarning(report(), REPORT_STALE_MS), null);
});

test('open position without SL: error, counts, symbol and NO STOP LOSS highlighted', () => {
  const w = closeWarning(report([pos({ sl: null, tp: null })]), 1000);
  assert.equal(w.severity, 'error');
  assert.match(w.message, /1 open position/);
  assert.match(w.message, /NO STOP LOSS/);
  assert.match(w.detail, /⚠ XAUUSD BUY 0\.1 \[Demo\] — NO STOP LOSS, NO TAKE PROFIT/);
  assert.match(w.detail, /does NOT close them/);
  assert.match(w.detail, /no protection at all/);
});

test('protected positions + pendings: warning (not error), specific counts and symbols', () => {
  const w = closeWarning(report(
    [pos(), pos({ symbol: 'EURUSD', side: 'sell', volume: 0.03, tp: null })],
    [pos({ symbol: 'GBPUSD', side: 'sell' })],
  ), 1000);
  assert.equal(w.severity, 'warning');
  assert.match(w.message, /2 open positions and 1 pending order/);
  assert.doesNotMatch(w.message, /NO STOP LOSS/);
  assert.match(w.detail, /⚠ EURUSD SELL 0\.03 \[Demo\] — NO TAKE PROFIT/);
  assert.match(w.detail, /• XAUUSD BUY 0\.1 \[Demo\] — SL and TP set/);
  assert.match(w.detail, /GBPUSD SELL 0\.1 \(pending\)/);
});

test('pending-only exposure still warns; pending without SL is highlighted', () => {
  const w = closeWarning(report([], [pos({ sl: 0 })]), 1000);
  assert.match(w.message, /1 pending order/);
  assert.match(w.detail, /⚠ XAUUSD BUY 0\.1 \(pending\) \[Demo\] — NO STOP LOSS/);
});

test('unknown or stale report never reads as all-clear', () => {
  for (const w of [closeWarning(null, null), closeWarning(report(), REPORT_STALE_MS + 1)]) {
    assert.equal(w.severity, 'warning');
    assert.match(w.message, /could not be confirmed/);
  }
  // stale with last-known exposure names it, incl. the missing stop
  const w = closeWarning(report([pos({ sl: null })], [pos()]), REPORT_STALE_MS + 1);
  assert.match(w.detail, /Last known: 1 open position\(s\), 1 pending order\(s\), 1 with NO STOP LOSS/);
});

test('unprotected rows survive the dialog line cap', () => {
  const many = Array.from({ length: 20 }, (_, i) => pos({ symbol: `SYM${i}` }));
  many.push(pos({ symbol: 'NAKED', sl: null }));
  const w = closeWarning(report(many), 1000);
  assert.match(w.detail, /⚠ NAKED BUY 0\.1 \[Demo\] — NO STOP LOSS/);
  assert.match(w.detail, /…and 9 more/);
});

test('sanitizeReport: rejects junk, treats 0/negative/NaN levels as missing, caps rows', () => {
  assert.equal(sanitizeReport(null), null);
  assert.equal(sanitizeReport({ positions: 'x', pendings: [] }), null);
  const r = report([
    pos({ sl: 0, tp: -5 }), pos({ symbol: '  ' }), null, 'junk',
    pos({ symbol: 'EURUSD', sl: Number.NaN, side: 'weird', volume: -1 }),
  ]);
  assert.equal(r.positions.length, 2);
  assert.deepEqual(summarize(r), { positions: 2, pendings: 0, noSl: 2, noTp: 1, pendingNoSl: 0 });
  assert.equal(r.positions[1].side, 'buy');
  assert.equal(r.positions[1].volume, null);
  const capped = report(Array.from({ length: 500 }, () => pos()));
  assert.equal(capped.positions.length, policy.MAX_ROWS);
});

test('renderer report: connected flattens accounts with names; disconnected reports nothing', () => {
  const state = {
    connected: true,
    accounts: { a: { name: 'Demo' }, b: {} },
    positions: { a: [{ symbol: 'XAUUSD', side: 'buy' as const, volume: 0.1, sl: null, tp: 2700 }] },
    pendings: { b: [{ symbol: 'EURUSD', side: 'sell' as const, volume: 0.03, sl: 1.1, tp: null }] },
  };
  assert.deepEqual(closeGuardReport(state), {
    positions: [{ symbol: 'XAUUSD', side: 'buy', volume: 0.1, sl: null, tp: 2700, account: 'Demo' }],
    pendings: [{ symbol: 'EURUSD', side: 'sell', volume: 0.03, sl: 1.1, tp: null, account: '' }],
  });
  assert.equal(closeGuardReport({ ...state, connected: false }), null);
});
