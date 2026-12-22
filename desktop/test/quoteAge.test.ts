// UX-02/15/20: quote freshness, pinned critical toasts, top-bar copier chip (pure rules).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatAge, pricesStale, quoteFreshness } from '../src/panels/quoteAge.ts';
import { dismissToast, isCriticalRiskAction, pushToast, type ToastItem } from '../src/panels/toastRules.ts';
import { copierChip } from '../src/panels/copierRules.ts';

const NOW = 1_700_000_000_000;

test('fresh under 2s is green, 2-5s amber, 5s+ stale red with greyed prices', () => {
  assert.deepEqual(quoteFreshness(NOW - 400, NOW), { state: 'fresh', ageMs: 400, label: '0.4s', tone: 'good' });
  assert.equal(quoteFreshness(NOW - 1_999, NOW).state, 'fresh');
  const aging = quoteFreshness(NOW - 3_000, NOW);
  assert.equal(aging.state, 'aging'); assert.equal(aging.tone, 'warn'); assert.equal(pricesStale(aging), false);
  const stale = quoteFreshness(NOW - 12_000, NOW);
  assert.equal(stale.state, 'stale'); assert.equal(stale.label, 'stale 12s'); assert.equal(pricesStale(stale), true);
  // a killed tick source shows stale well before the engine 30s guard
  assert.equal(quoteFreshness(NOW - 5_000, NOW).state, 'stale');
});

test('missing or future stamps never look fresh', () => {
  for (const t of [undefined, null, 0, -5, NaN]) {
    assert.equal(quoteFreshness(t as any, NOW).state, 'none');
    assert.equal(pricesStale(quoteFreshness(t as any, NOW)), true);
  }
  const future = quoteFreshness(NOW + 60_000, NOW); // broker clock offset unconfirmed
  assert.equal(future.state, 'unknown'); assert.equal(future.tone, 'warn');
  assert.equal(quoteFreshness(NOW + 500, NOW).state, 'fresh'); // small skew is just a fresh tick
});

test('age formatting', () => {
  assert.equal(formatAge(250), '0.3s'); // toFixed rounds; label only
  assert.equal(formatAge(9_600), '10s');
  assert.equal(formatAge(125_000), '2m 5s');
});

const toast = (id: number, critical = false): ToastItem => ({ id, text: `t${id}`, tone: critical ? 'bad' : 'info', critical });

test('routine toasts never evict a critical one (UX-15 acceptance)', () => {
  let list: ToastItem[] = [toast(1, true)];
  for (let i = 2; i <= 12; i++) list = pushToast(list, toast(i));
  assert.ok(list.some((t) => t.id === 1 && t.critical), 'critical survived 11 routine toasts');
  assert.equal(list.filter((t) => !t.critical).length, 5, 'routine capped at 5');
  assert.deepEqual(list.map((t) => t.id), [1, 8, 9, 10, 11, 12], 'arrival order kept');
});

test('critical cap evicts only older criticals; dismiss removes exactly one', () => {
  let list: ToastItem[] = [];
  for (let i = 1; i <= 7; i++) list = pushToast(list, toast(i, true));
  assert.deepEqual(list.map((t) => t.id), [3, 4, 5, 6, 7]);
  assert.deepEqual(dismissToast(list, 5).map((t) => t.id), [3, 4, 6, 7]);
  assert.equal(isCriticalRiskAction('guard_flatten'), true);
  assert.equal(isCriticalRiskAction('blocked'), false);
});

test('copier chip hidden while off, shows master→followers while on, red on error (UX-20)', () => {
  const accounts = [{ id: 'm', name: 'Demo 1', kind: 'demo' }, { id: 'f', name: 'FTMO', kind: 'prop' }, { id: 'g', name: 'Demo 2', kind: 'demo' }];
  const cfg = { enabled: true, master: 'm', followers: [{ account_id: 'f' }, { account_id: 'g', paused: true }] };
  assert.equal(copierChip({ enabled: false, last_error: null }, cfg, accounts), null);
  assert.equal(copierChip(null, null, accounts), null);
  const on = copierChip({ enabled: true, active_links: 3 }, cfg, accounts);
  assert.equal(on?.text, 'Copier Demo 1 → 1'); // paused follower not counted
  assert.equal(on?.tone, 'good'); assert.ok(on!.title.includes('3 active copies'));
  const err = copierChip({ enabled: true, last_error: 'follower refused' }, cfg, accounts);
  assert.equal(err?.tone, 'bad'); assert.ok(err!.title.includes('follower refused'));
  // error stays visible even if it was switched off after failing
  assert.equal(copierChip({ enabled: false, last_error: 'boom' }, cfg, accounts)?.tone, 'bad');
});
