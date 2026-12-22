// The trade copier asks before a save that starts copying, and names the live / prop followers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copierConfirmText, newlyCopying } from '../src/panels/copierRules.ts';

const accounts = [{ id: 'm', name: 'Master', kind: 'demo' }, { id: 'l', name: 'Exness Pro', kind: 'live' },
  { id: 'p', name: 'FTMO', kind: 'prop' }, { id: 'd', name: 'Demo 2', kind: 'demo' }];
const off = { enabled: false, master: 'm', followers: [{ account_id: 'l' }, { account_id: 'd' }] };
const on = { ...off, enabled: true };

test('turning the copier on always asks, and names the live follower as real money', () => {
  const t = copierConfirmText(off, on, accounts);
  assert.ok(t && t.includes('Turn the copier on') && t.includes('REAL MONEY') && t.includes('Exness Pro (LIVE)'));
  assert.ok(!t!.split('REAL MONEY')[1].includes('Demo 2'));
});

test('the saved config is the reference: an unchanged running copier saves without a question', () => {
  assert.equal(copierConfirmText(on, on, accounts), null);
  assert.equal(copierConfirmText(on, { ...on, enabled: false }, accounts), null); // turning off never asks
});

test('a follower added or un-paused while it runs asks; a paused one does not', () => {
  const added = { ...on, followers: [...on.followers, { account_id: 'p' }] };
  assert.deepEqual(newlyCopying(on, added), ['p']);
  assert.ok(copierConfirmText(on, added, accounts)!.includes('FTMO (PROP)'));
  const paused = { ...on, followers: [{ account_id: 'l', paused: true }, { account_id: 'd' }] };
  assert.equal(copierConfirmText(on, { ...paused, followers: [...paused.followers, { account_id: 'p', paused: true }] }, accounts), null);
  assert.deepEqual(newlyCopying(paused, on), ['l']);
});

test('a new master restarts copying for every follower', () => {
  assert.deepEqual(newlyCopying(on, { ...on, master: 'd', followers: [{ account_id: 'l' }] }), ['l']);
});
