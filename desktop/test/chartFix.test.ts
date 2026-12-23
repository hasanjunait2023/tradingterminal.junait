import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTransientBarsError } from '../src/lib/barsRetry.ts';
import { resolveDeduped } from '../src/panels/watchlistRules.ts';

test('bars retry: queue/worker failures transient, bad symbol not', () => {
  assert.equal(isTransientBarsError(new Error('bars waited 15.0s in the account queue and was dropped')), true);
  assert.equal(isTransientBarsError(new Error('account worker is not running; bars not executed')), true);
  assert.equal(isTransientBarsError(new Error('Failed to fetch')), true);
  assert.equal(isTransientBarsError(new Error('Engine request timed out — retry')), true);
  assert.equal(isTransientBarsError(new Error('unknown symbol NOPE')), false);
});

test('watchlist alias dedupe: OILUSD + USOIL one row on Exness', () => {
  const avail = new Set(['XAUUSD', 'USOIL', 'EURUSD']);
  assert.deepEqual(resolveDeduped(['XAUUSD', 'OILUSD', 'USOIL', 'EURUSD'], avail),
    ['XAUUSD', 'USOIL', 'EURUSD']);
});
