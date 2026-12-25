import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-ignore -- plain .mjs bench helpers, same pattern as perfBudget.test.ts
import {
  assertPaperAccounts, envInt, isPaperAccount, localUiUrl, percentile, preflightPaperEngine, summarize,
} from '../../tests-ui/bench_stats.mjs';

test('percentile: linear interpolation, endpoints, single sample, unsorted input untouched', () => {
  const xs = [40, 10, 30, 20];
  assert.equal(percentile(xs, 0), 10);
  assert.equal(percentile(xs, 1), 40);
  assert.equal(percentile(xs, 0.5), 25);
  assert.equal(percentile([1, 2, 3, 4, 5], 0.95), 4.8);
  assert.equal(percentile([7], 0.95), 7);
  assert.deepEqual(xs, [40, 10, 30, 20]); // caller's array is not sorted in place
});

test('percentile/summarize: empty, non-finite and bad q fail loudly, never NaN', () => {
  assert.throws(() => percentile([], 0.5), /no samples/);
  assert.throws(() => summarize([]), /no samples/);
  assert.throws(() => summarize([1, Number.NaN]), /non-finite/);
  assert.throws(() => summarize([1, Infinity]), /non-finite/);
  assert.throws(() => percentile([1, 2], 1.5), /\[0, 1\]/);
  assert.throws(() => percentile([1, 2], Number.NaN), /\[0, 1\]/);
});

test('summarize: n/min/p50/p95/max/mean rounded to 0.1 ms', () => {
  assert.deepEqual(summarize([10, 20, 30, 40]), { n: 4, min: 10, p50: 25, p95: 38.5, max: 40, mean: 25 });
  assert.deepEqual(summarize([16.66]), { n: 1, min: 16.7, p50: 16.7, p95: 16.7, max: 16.7, mean: 16.7 });
});

test('envInt: unset/blank falls back, typos and out-of-range are loud errors', () => {
  assert.equal(envInt('RUNS', undefined, 3, { min: 1, max: 10 }), 3);
  assert.equal(envInt('RUNS', '  ', 3, { min: 1, max: 10 }), 3);
  assert.equal(envInt('RUNS', '5', 3, { min: 1, max: 10 }), 5);
  assert.throws(() => envInt('RUNS', 'five', 3, { min: 1, max: 10 }), /RUNS must be an integer/);
  assert.throws(() => envInt('RUNS', '0', 3, { min: 1, max: 10 }), /RUNS must be an integer/);
  assert.throws(() => envInt('RUNS', '2.5', 3, { min: 1, max: 10 }), /RUNS must be an integer/);
  assert.throws(() => envInt('TT_PORT', '70000', 8765, { min: 1, max: 65535 }), /TT_PORT/);
});

test('localUiUrl: localhost only, fail closed, refused value never echoed', () => {
  assert.equal(localUiUrl(undefined), 'http://localhost:5173');
  assert.equal(localUiUrl('  '), 'http://localhost:5173');
  assert.equal(localUiUrl('http://localhost:5173/'), 'http://localhost:5173');
  assert.equal(localUiUrl('http://127.0.0.1:5173'), 'http://127.0.0.1:5173');
  assert.equal(localUiUrl('https://[::1]:5173/app/'), 'https://[::1]:5173/app');
  for (const bad of ['http://example.com:5173', 'http://192.168.1.5:5173', 'http://localhost.evil.com',
    'http://user:pass@localhost:5173', 'file:///etc/passwd', 'not a url', 'http://0.0.0.0:5173'])
    assert.throws(() => localUiUrl(bad), /TT_UI_URL must be a localhost URL/, bad);
  // BARS cap wired in bench_startup_tick via envInt max (100k in-page bars refused)
  assert.throws(() => envInt('BARS', '100000', 2000, { min: 100, max: 20000 }), /BARS must be an integer in \[100, 20000\]/);
});

test('isPaperAccount: only positively-identified simulator/demo/paper passes', () => {
  for (const a of [{ platform: 'simulator' }, { kind: 'demo' }, { type: 'Paper' }, { platform: 'mt5-demo' }, { platform: 'mt5', kind: 'demo' }])
    assert.equal(isPaperAccount(a), true, JSON.stringify(a));
  for (const a of [{ platform: 'mt5' }, { kind: 'live' }, { kind: 'prop' }, {}, null, 'demo',
    { platform: 'sim', kind: 'live' }, { platform: 'demo', live: true }, { platform: 'demo', environment: 'live' }])
    assert.equal(isPaperAccount(a), false, JSON.stringify(a));
});

test('assertPaperAccounts: list and {accounts} shapes; empty/unknown/live all refuse', () => {
  assert.equal(assertPaperAccounts([{ platform: 'simulator' }]).length, 1);
  assert.equal(assertPaperAccounts({ accounts: [{ kind: 'demo' }, { kind: 'paper' }] }).length, 2);
  assert.throws(() => assertPaperAccounts([]), /no accounts/);
  assert.throws(() => assertPaperAccounts({}), /no accounts/);
  assert.throws(() => assertPaperAccounts(null), /no accounts/);
  assert.throws(() => assertPaperAccounts([{ kind: 'demo' }, { kind: 'mt5' }]), /non-paper account.*mt5/);
});

test('preflightPaperEngine: ok only on a paper answer; every failure refuses', async () => {
  const ok = async () => ({ ok: true, status: 200, json: async () => [{ platform: 'simulator' }] });
  assert.equal((await preflightPaperEngine({ port: 8765, token: 'dev', fetchImpl: ok })).length, 1);

  const live = async () => ({ ok: true, status: 200, json: async () => [{ platform: 'mt5' }] });
  await assert.rejects(preflightPaperEngine({ port: 8765, token: 'dev', fetchImpl: live }), /non-paper/);

  const http500 = async () => ({ ok: false, status: 500, json: async () => ({}) });
  await assert.rejects(preflightPaperEngine({ port: 8765, token: 'dev', fetchImpl: http500 }), /HTTP 500/);

  const notJson = async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad'); } });
  await assert.rejects(preflightPaperEngine({ port: 8765, token: 'dev', fetchImpl: notJson }), /did not answer JSON/);

  const down = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(preflightPaperEngine({ port: 8765, token: 'dev', fetchImpl: down }), /cannot reach engine/);
});
