// Trade management form, OCO picking, guard bar, notification dedupe, start-up summary, notify settings, backups.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildManageRules, buildNotify, dec, emptyManageForm, fmtBytes, guardMeters, managedIndex, noticeDedupeKey, notifyToForm,
  ocoIndex, ocoProblem, restoreConfirmed, riskEventPairsWith, riskEventText, ruleSummary, rulesToForm, startupSummary, tpTotal,
  type GuardLevel, type ManageForm,
} from '../src/panels/manageRules.ts';

const form = (p: (f: ManageForm) => void): ManageForm => { const f = emptyManageForm(); p(f); return f; };

test('dec accepts plain decimals with dot or comma only', () => {
  assert.equal(dec('1.5'), 1.5); assert.equal(dec('1,5'), 1.5); assert.equal(dec('.5'), 0.5); assert.equal(dec(' 20 '), 20);
  for (const bad of ['', '-1', '1e3', 'abc', '1.2.3', 'NaN']) assert.equal(dec(bad), null, bad);
});

test('break-even, trailing and a TP ladder build the engine body', () => {
  const f = form((f) => {
    f.be = { on: true, kind: 'r', value: '1', offset: '2' };
    f.tr = { ...f.tr, on: true, mode: 'pips', distance: '15', step: '1', startR: '' };
    f.tps = [{ kind: 'r', value: '1', percent: '50' }, { kind: 'price', value: '2400.5', percent: '25' }];
  });
  const r = buildManageRules(f);
  assert.ok(r.ok);
  assert.deepEqual(r.ok && r.rules, {
    take_profits: [{ r: 1, percent: 50 }, { price: 2400.5, percent: 25 }], sl_to_be_after_tp1: false,
    break_even: { trigger_r: 1, offset_pips: 2 }, trailing: { mode: 'pips', timeframe: '15', step_pips: 1, distance_pips: 15 },
  });
});

test('round trip: saved rules fill the form and build the same rules', () => {
  const rules = { break_even: { trigger_pips: 30, offset_pips: 1 }, trailing: { mode: 'atr', atr_mult: 2.5, atr_period: 14, timeframe: '60', step_pips: 2, start_r: 1 },
    take_profits: [{ r: 2, percent: 40 }], sl_to_be_after_tp1: true, risk_pips: 25 };
  const r = buildManageRules(rulesToForm(rules));
  assert.ok(r.ok);
  assert.deepEqual(r.ok && r.rules, { take_profits: [{ r: 2, percent: 40 }], sl_to_be_after_tp1: true, break_even: { trigger_pips: 30, offset_pips: 1 },
    trailing: { mode: 'atr', timeframe: '60', step_pips: 2, start_r: 1, atr_mult: 2.5, atr_period: 14 }, risk_pips: 25 });
});

test('validation mirrors the engine and names the field', () => {
  assert.deepEqual(Object.keys((buildManageRules(emptyManageForm()) as any).errors), ['form']);
  const bad = buildManageRules(form((f) => {
    f.be = { on: true, kind: 'r', value: '0', offset: '-1' };
    f.tr = { ...f.tr, on: true, mode: 'atr', atrMult: '60', atrPeriod: '1.5' };
    f.tps = [{ kind: 'r', value: '1', percent: '70' }, { kind: 'r', value: '2', percent: '40' }];
  }));
  assert.equal(bad.ok, false);
  const e = (bad as any).errors;
  for (const k of ['be.value', 'be.offset', 'tr.atrMult', 'tr.atrPeriod', 'tps']) assert.ok(e[k], k);
  assert.match(e.tps, /110%/);
  const swing = buildManageRules(form((f) => { f.tr = { ...f.tr, on: true, mode: 'swing', swingBars: '1' }; }));
  assert.ok((swing as any).errors['tr.swingBars']);
});

test('rules in R need a stop loss or 1 R in pips', () => {
  const f = form((f) => { f.tps = [{ kind: 'r', value: '1', percent: '50' }]; });
  assert.ok((buildManageRules(f, false) as any).errors.riskPips);
  assert.ok(buildManageRules({ ...f, riskPips: '20' }, false).ok);
  assert.ok(buildManageRules(f, true).ok);
  // price levels and pips triggers need no stop loss
  assert.ok(buildManageRules(form((f) => { f.tps = [{ kind: 'price', value: '1.1', percent: '50' }]; f.be = { on: true, kind: 'pips', value: '10', offset: '0' }; }), false).ok);
});

test('tp total and rule summary', () => {
  assert.equal(tpTotal([{ kind: 'r', value: '1', percent: '33.3' }, { kind: 'r', value: '2', percent: '33,3' }]), 66.6);
  assert.equal(ruleSummary({ break_even: { trigger_r: 1 }, trailing: { mode: 'pips', distance_pips: 20 }, take_profits: [{}, {}], sl_to_be_after_tp1: false }),
    'Break-even at 1R · Trailing 20 pips · 2 take-profits');
  assert.equal(ruleSummary(null), '');
});

test('managed and OCO indexes; OCO picking needs two free orders', () => {
  const m = managedIndex([{ account_id: 'a', ticket: 1, active: true }, { account_id: 'a', ticket: 2, active: false }]);
  assert.ok(m.has('a|1')); assert.ok(!m.has('a|2'));
  const o = ocoIndex([{ id: 'x', account_id: 'a', ticket_a: 10, ticket_b: 11, status: 'active' }, { id: 'y', account_id: 'b', ticket_a: 12, ticket_b: 13, status: 'active' },
    { id: 'z', account_id: 'a', ticket_a: 14, ticket_b: 15, status: 'filled' }], 'a');
  assert.deepEqual(o.get(11), { id: 'x', other: 10 });
  assert.ok(!o.has(12) && !o.has(14));
  assert.match(ocoProblem([20], o)!, /two/);
  assert.match(ocoProblem([20, 10], o)!, /already/);
  assert.equal(ocoProblem([20, 21], o), null);
});

const lv = (p: Partial<GuardLevel>): GuardLevel => ({ rule: 'own_daily', key: 'k', label: 'daily loss 5%', loss: 0, limit: 500, used: 0, warn_at: 0.8, breach_at: 1, flatten: false, floor_equity: 9500, ...p });

test('guard meters colour at the warning and at the buffer', () => {
  const [g] = guardMeters([lv({ loss: 100, used: 0.2 })], 'USD');
  assert.equal(g!.tone, 'good'); assert.equal(g!.room, 400); assert.equal(g!.short, 'Daily');
  assert.match(g!.tooltip, /Lost 100\.00 USD of 500\.00 USD \(20% of the limit\)/);
  assert.equal(guardMeters([lv({ loss: 420, used: 0.84 })])[0]!.tone, 'warn');
  // prop buffer: the guard acts at 90% of the limit, so room is measured to there
  const p = guardMeters([lv({ rule: 'prop_daily', label: 'FTMO daily loss 5%', loss: 400, used: 0.8, warn_at: 0.7, breach_at: 0.9, flatten: true })])[0]!;
  assert.equal(p.tone, 'warn'); assert.equal(p.room, 50); assert.equal(p.short, 'Prop daily');
  assert.match(p.tooltip, /safety buffer/); assert.match(p.tooltip, /closes every position/);
  assert.equal(guardMeters([lv({ loss: 460, used: 0.92, breach_at: 0.9 })])[0]!.tone, 'bad');
  assert.equal(guardMeters([lv({ loss: 900, used: 1.8 })])[0]!.fill, 1);
  assert.deepEqual(guardMeters(undefined), []);
});

test('risk events read plainly and pair with the notify that repeats them', () => {
  assert.equal(riskEventText('daily loss 5%', 'guard_flatten'), 'daily loss 5%: guard closed every position and locked the account');
  assert.equal(riskEventPairsWith('warn'), 'drawdown');
  assert.equal(riskEventPairsWith('guard_gave_up'), 'guard');
  assert.equal(riskEventPairsWith('guard_retry'), null);
  assert.equal(noticeDedupeKey('a', 'XAUUSD buy 0.1 #42 has no stop loss'), noticeDedupeKey('a', 'XAUUSD buy 0.10 #42 has no stop loss'));
  assert.notEqual(noticeDedupeKey('a', 'x #42 has no stop loss'), noticeDedupeKey('b', 'x #42 has no stop loss'));
});

test('start-up summary counts issues per account', () => {
  assert.equal(startupSummary(null), null);
  assert.equal(startupSummary({ ok: null, accounts: [] }), null);
  const s = startupSummary({ time_ms: 5, ok: false, issues: ['a', 'b'], accounts: [
    { account_id: 'p', name: 'Paper', status: 'connected', issues: ['x has no stop loss', '1 trade closed'], positions_without_sl: [{ ticket: 7, symbol: 'EURUSD', side: 'buy', volume: 0.1 }],
      closed_while_away: [3], unknown_orders: [], opened_outside_app: [], locked: false },
    { account_id: 'q', name: 'Prop', status: 'error', issues: [] }] })!;
  assert.equal(s.issueCount, 2); assert.equal(s.ok, false); assert.equal(s.time, 5);
  assert.equal(s.accounts[0]!.noSl[0]!.ticket, 7); assert.equal(s.accounts[0]!.closedAway, 1); assert.equal(s.accounts[1]!.noSl.length, 0);
  assert.equal(startupSummary({ time_ms: 1, ok: true, accounts: [{ account_id: 'p', issues: [] }] })!.ok, true);
});

test('notification settings validate before saving', () => {
  const base = notifyToForm({ enabled: true, telegram: true, telegram_chat_id: '', app: true, margin_level_pct: 150, disconnect_s: 60, no_sl_grace_s: 30, cooldown_min: 30, kinds: { margin: true } });
  assert.ok((buildNotify(base) as any).errors.telegram_chat_id, 'telegram on needs a chat id');
  const ok = buildNotify({ ...base, telegram_chat_id: '-100123456' });
  assert.ok(ok.ok);
  assert.deepEqual(ok.ok && ok.body, { enabled: true, app: true, telegram: true, telegram_chat_id: '-100123456', margin_level_pct: 150, disconnect_s: 60, no_sl_grace_s: 30, cooldown_min: 30, kinds: { margin: true } });
  const bad = buildNotify({ ...base, telegram: false, disconnect_s: '2', cooldown_min: '1.5', margin_level_pct: 'x', telegram_chat_id: 'hello world' }) as any;
  for (const k of ['disconnect_s', 'cooldown_min', 'margin_level_pct', 'telegram_chat_id']) assert.ok(bad.errors[k], k);
  assert.ok(buildNotify({ ...base, telegram: false }).ok);
});

test('backups: size text and the typed confirm', () => {
  assert.equal(fmtBytes(512), '512 B'); assert.equal(fmtBytes(2048), '2.0 KB'); assert.equal(fmtBytes(5 * 1024 * 1024), '5.0 MB'); assert.equal(fmtBytes(null), '—');
  assert.ok(restoreConfirmed('RESTORE')); assert.ok(restoreConfirmed(' RESTORE '));
  for (const w of ['restore', 'RESTOR', '', 'RESTORE!']) assert.ok(!restoreConfirmed(w), w);
});
