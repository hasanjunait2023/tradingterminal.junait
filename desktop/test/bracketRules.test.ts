// Bracket template form and moving a pending order's entry (pure helpers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildTemplate, emptyBracketForm, movePlan, moveConfirmDisabled, pickedBracketBlock, targetTotal, templateToForm, ticketFields, wouldFillAtOnce,
  type BracketForm,
} from '../src/panels/bracketRules.ts';

const form = (p: (f: BracketForm) => void): BracketForm => { const f = emptyBracketForm(); f.name = 'Scalp'; p(f); return f; };

test('a template builds the engine body; SL, ladder, BE and trail', () => {
  const r = buildTemplate(form((f) => {
    f.slPips = '25'; f.targets = [{ kind: 'pips', value: '20', percent: '50' }, { kind: 'r', value: '2', percent: '50' }];
    f.be = { on: true, kind: 'r', value: '1', offset: '1' };
    f.tr = { ...f.tr, on: true, mode: 'pips', distance: '15' };
  }), 'paper');
  assert.ok(r.ok);
  assert.deepEqual(r.ok && r.body, {
    name: 'Scalp', account_id: null, sl_mode: 'pips', sl_pips: 25, broker_tp: true, sl_to_be_after_tp1: false,
    targets: [{ pips: 20, percent: 50 }, { r: 2, percent: 50 }], break_even: { trigger_r: 1, offset_pips: 1 },
    trailing: { mode: 'pips', timeframe: '15', step_pips: 1, distance_pips: 15 },
  });
});

test('a template always needs a stop loss', () => {
  const a = buildTemplate(form((f) => { f.slPips = ''; }), 'paper');
  assert.ok(!a.ok && /stop loss is required/.test(a.errors.sl));
  const b = buildTemplate(form((f) => { f.slMode = 'atr'; f.atrMult = '0'; }), 'paper');
  assert.ok(!b.ok && /stop loss is required/.test(b.errors.sl));
  const c = buildTemplate(form((f) => { f.slMode = 'atr'; f.atrMult = '1.5'; f.atrTf = '5'; }), 'paper');
  assert.ok(c.ok && c.body.sl_atr_mult === 1.5 && c.body.atr_timeframe === '5' && c.body.sl_pips === undefined);
});

test('targets must add up to exactly 100% and are at most 5', () => {
  const a = buildTemplate(form((f) => { f.targets = [{ kind: 'r', value: '1', percent: '60' }]; }), 'paper');
  assert.ok(!a.ok && /must add up to 100/.test(a.errors.targets));
  const six = Array.from({ length: 6 }, (_, i) => ({ kind: 'pips' as const, value: String(i + 1), percent: String(100 / 6) }));
  const b = buildTemplate(form((f) => { f.targets = six; }), 'paper');
  assert.ok(!b.ok && /Up to 5/.test(b.errors.targets));
  assert.equal(targetTotal([{ kind: 'r', value: '1', percent: '33.33' }, { kind: 'r', value: '2', percent: '66.67' }]), 100);
  const none = buildTemplate(form((f) => { f.targets = []; }), 'paper');
  assert.ok(!none.ok && /at least one rule/.test(none.errors.form));
  const beOnly = buildTemplate(form((f) => { f.targets = []; f.be = { on: true, kind: 'pips', value: '10', offset: '0' }; }), 'paper');
  assert.ok(beOnly.ok && beOnly.body.targets.length === 0);
});

test('account scope and round trip through the form', () => {
  const r = buildTemplate(form((f) => { f.scope = 'account'; }), 'paper');
  assert.ok(r.ok && r.body.account_id === 'paper');
  assert.ok(!buildTemplate(form((f) => { f.scope = 'account'; }), '').ok);
  const back = templateToForm({ id: 'x', account_id: 'paper', name: 'Scalp', template: r.ok && r.body });
  assert.equal(back.scope, 'account');
  assert.deepEqual(back.targets, [{ kind: 'r', value: '1', percent: '50' }, { kind: 'r', value: '2', percent: '50' }]);
});

test('ticket fields from the levels: SL in pips, TP = last target', () => {
  const tpl = { targets: [{ pips: 20, percent: 50 }, { r: 2, percent: 50 }] };
  assert.deepEqual(ticketFields({ sl_pips: 25, tp: 2660.2, targets: [] as any }, tpl), { sl: '25', slUnit: 'pips', tp: '2', tpUnit: 'r' });
  assert.deepEqual(ticketFields({ sl_pips: 31.4, tp: null, targets: [] as any }, tpl), { sl: '31.4', slUnit: 'pips', tp: '', tpUnit: 'pips' });
  assert.deepEqual(ticketFields({ sl_pips: 10, tp: 1.1, targets: [] as any }, { targets: [{ pips: 30, percent: 100 }] }).tp, '30');
});

test('move plan keeps distances or prices; marketable moves are spotted', () => {
  const o = { ticket: 1, side: 'buy' as const, type: 'limit', price: 2648, sl: 2643, tp: 2658, volume: 0.1 };
  assert.deepEqual(movePlan(o, 2646.504, 'distance', 2), { price: 2646.5, sl: 2641.5, tp: 2656.5 });
  assert.deepEqual(movePlan(o, 2646.5, 'prices', 2), { price: 2646.5, sl: 2643, tp: 2658 });
  const q = { bid: 2650, ask: 2650.2 };
  assert.equal(wouldFillAtOnce(o, 2650.2, q), true);
  assert.equal(wouldFillAtOnce(o, 2650.1, q), false);
  assert.equal(wouldFillAtOnce({ side: 'sell', type: 'limit' }, 2650, q), true);
  assert.equal(wouldFillAtOnce({ side: 'buy', type: 'stop' }, 2650.1, q), true);
  assert.equal(wouldFillAtOnce({ side: 'sell', type: 'stop' }, 2649.9, q), false);
  assert.equal(wouldFillAtOnce({ side: 'buy', type: 'stop_limit' }, 2660, q), true);
});

test('move confirm needs the engine yes, and the real-money tick on LIVE / PROP', () => {
  assert.equal(moveConfirmDisabled(true, 'demo', false, false), false);
  assert.equal(moveConfirmDisabled(false, 'demo', true, false), true);
  assert.equal(moveConfirmDisabled(true, 'live', false, false), true);
  assert.equal(moveConfirmDisabled(true, 'prop', true, false), false);
  assert.equal(moveConfirmDisabled(true, 'demo', false, true), true);
  // an account whose kind is not known (not loaded yet) never skips the real-money tick
  assert.equal(moveConfirmDisabled(true, undefined, false, false), true);
  assert.equal(moveConfirmDisabled(true, '', false, false), true);
  assert.equal(moveConfirmDisabled(true, undefined, true, false), false);
});

test('a picked bracket blocks the send until it is loaded and usable', () => {
  assert.equal(pickedBracketBlock('', false, false), null);
  assert.match(pickedBracketBlock('tmpl-1', false, false) || '', /still loading/);
  assert.match(pickedBracketBlock('tmpl-1', true, false) || '', /deleted or is broken/);
  assert.equal(pickedBracketBlock('tmpl-1', true, true), null);
});
