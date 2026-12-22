// UX-03: the all-accounts risk strip. Every account's equity, day P/L, guard distance and
// lock/kill state must read correctly without switching to that account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountChips, stripTotals, type StripAccount } from '../src/panels/accountsStripRules.ts';

const base: StripAccount = {
  id: 'demo1', name: 'Exness Demo', color: '#2f6feb', kind: 'demo', status: 'connected',
  locked: false, lock_reason: '', kill_switch: false, currency: 'USD',
  equity: 10_250.5, pnl_today: 250.5,
  daily_loss_used_pct: 0, daily_loss_limit_pct: 5, drawdown_pct: 1.2, max_dd_pct: 20,
  guard: [],
};
const prop: StripAccount = {
  ...base, id: 'prop1', name: 'FTMO 100k', kind: 'prop', equity: 96_000, pnl_today: -4_000,
  daily_loss_used_pct: 4, drawdown_pct: 4,
  guard: [
    { rule: 'own_daily', key: 'own_daily', label: 'Own daily loss', loss: 4_000, limit: 5_000, used: 0.8, warn_at: 0.7, breach_at: 0.95, flatten: true, floor_equity: 95_250 },
    { rule: 'prop_daily', key: 'prop_daily', label: 'Prop daily loss', loss: 4_000, limit: 5_000, used: 0.8, warn_at: 0.8, breach_at: 1, flatten: false, floor_equity: 95_000 },
    { rule: 'prop_max', key: 'prop_max', label: 'Prop max loss', loss: 4_000, limit: 10_000, used: 0.4, warn_at: 0.8, breach_at: 1, flatten: false, floor_equity: 90_000 },
  ],
};

test('one chip per account, risk-first order (live, prop, demo), active marked', () => {
  const live = { ...base, id: 'live1', name: 'Exness Pro', kind: 'live' as const };
  const chips = accountChips([base, prop, live], {}, 'demo1');
  assert.deepEqual(chips.map((c) => c.id), ['live1', 'prop1', 'demo1']);
  assert.equal(chips.find((c) => c.id === 'demo1')!.active, true);
  assert.equal(chips.find((c) => c.id === 'prop1')!.active, false);
  assert.equal(chips.find((c) => c.id === 'live1')!.kindLabel, 'LIVE');
});

test('chip shows equity, signed day P/L with tone, and open-position floating', () => {
  const [chip] = accountChips([prop], { prop1: [{ profit: -120.25 }, { profit: 20.25 }] }, 'demo1');
  assert.equal(chip.equityText, '96,000.00 USD');
  assert.equal(chip.pnlText, '-4,000.00');
  assert.equal(chip.pnlTone, 'bad');
  assert.equal(chip.positionsText, '2 open · -100.00');
  const [up] = accountChips([base], {}, 'demo1');
  assert.equal(up.pnlText, '+250.50');
  assert.equal(up.pnlTone, 'good');
  assert.equal(up.positionsText, '');
});

test('guard distance: the limit closest to acting wins; >=80% used is an alert on a non-active account', () => {
  const [chip] = accountChips([prop], {}, 'demo1'); // prop is NOT active
  // own_daily: 80% used, acts at 95% -> closer to acting than prop_daily (80% of 100%)
  assert.equal(chip.guard!.label, 'Daily');
  assert.equal(chip.guard!.usedPct, 80);
  assert.equal(chip.guard!.roomText, '750.00 left'); // 5000*0.95 - 4000
  assert.equal(chip.guard!.tone, 'warn'); // past warn_at 70%, before breach 95%
  assert.equal(chip.alert, true);
  assert.ok(chip.tooltip.includes('Prop daily loss')); // every limit still in the tooltip
});

test('guard at/past the acting point is bad; a quiet account is not an alert', () => {
  const hot = { ...prop, guard: [{ ...prop.guard![0], used: 0.97, loss: 4_850 }] };
  const [hotChip] = accountChips([hot], {}, 'x');
  assert.equal(hotChip.guard!.tone, 'bad');
  assert.equal(hotChip.alert, true);
  const [quiet] = accountChips([{ ...base, guard: [{ ...prop.guard![0], used: 0.1, loss: 500 }] }], {}, 'x');
  assert.equal(quiet.guard!.tone, 'good');
  assert.equal(quiet.alert, false);
});

test('no guard levels: falls back to daily-loss / max-DD percentages like the top bar', () => {
  const a = { ...base, daily_loss_used_pct: 4.25, daily_loss_limit_pct: 5, drawdown_pct: 2, max_dd_pct: 20 };
  const [chip] = accountChips([a], {}, 'x');
  assert.equal(chip.guard!.label, 'Daily');
  assert.equal(chip.guard!.usedPct, 85); // 4.25 of 5
  assert.equal(chip.guard!.roomText, '0.75% left');
  assert.equal(chip.guard!.tone, 'bad'); // >=80% of the limit, same as TopBar Meter
  assert.equal(chip.alert, true);
});

test('kill switch outranks lock, lock outranks pause; all read as badges + alert', () => {
  const [kill] = accountChips([{ ...base, kill_switch: true, locked: true, lock_reason: 'daily loss' }], {}, 'x');
  assert.equal(kill.badge!.text, 'KILL');
  assert.equal(kill.badge!.tone, 'bad');
  assert.equal(kill.alert, true);
  const [locked] = accountChips([{ ...base, locked: true, lock_reason: 'daily loss limit' }], {}, 'x');
  assert.equal(locked.badge!.text, 'daily loss limit');
  assert.equal(locked.alert, true);
  const [paused] = accountChips([{ ...base, paused_until_ms: Date.now() + 60_000 }], {}, 'x');
  assert.equal(paused.badge!.tone, 'warn');
  assert.ok(paused.badge!.text.startsWith('paused'));
  const [none] = accountChips([base], {}, 'x');
  assert.equal(none.badge, null);
});

test('offline / starting accounts never invent numbers', () => {
  const down: StripAccount = { ...base, id: 'd1', status: 'down', error: 'terminal not responding', equity: undefined, pnl_today: undefined, guard: [] };
  const [chip] = accountChips([down], {}, 'x');
  assert.equal(chip.statusTone, 'bad');
  assert.equal(chip.equityText, '—');
  assert.equal(chip.pnlText, '—');
  assert.equal(chip.guard, null);
  assert.equal(chip.alert, true);
  assert.ok(chip.tooltip.includes('terminal not responding'));
  const [starting] = accountChips([{ ...down, status: 'starting', error: '' }], {}, 'x');
  assert.equal(starting.statusTone, 'warn');
  assert.equal(starting.alert, false);
  // stale-but-known equity on a down account is shown, marked offline
  const [stale] = accountChips([{ ...base, status: 'down', error: 'x' }], {}, 'x');
  assert.equal(stale.equityText, '10,250.50 USD');
  assert.equal(stale.statusText, 'offline');
});

test('totals group by currency and skip accounts with unknown equity', () => {
  const eur = { ...base, id: 'e1', currency: 'EUR', equity: 1_000, pnl_today: -50 };
  const down = { ...base, id: 'd1', equity: undefined, pnl_today: undefined };
  const totals = stripTotals([base, prop, eur, down]);
  assert.deepEqual(totals, [
    { currency: 'USD', equity: 106_250.5, pnlToday: -3_749.5, accounts: 2 },
    { currency: 'EUR', equity: 1_000, pnlToday: -50, accounts: 1 },
  ]);
  assert.deepEqual(stripTotals([]), []);
});

test('aria label carries the whole chip for screen readers / keyboard switch', () => {
  const [chip] = accountChips([prop], {}, 'demo1');
  for (const part of ['FTMO 100k', 'PROP', '96,000.00 USD', '-4,000.00', '80%']) assert.ok(chip.ariaLabel.includes(part), part);
});
