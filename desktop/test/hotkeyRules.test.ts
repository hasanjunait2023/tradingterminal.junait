// Safety rules of armed trading hotkeys and click-to-place: key-combo names, conflicts with the app's
// shortcuts, typing detection, arming / lot cap / stop-loss checks, reverse sizing, pending order types.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HOTKEYS_OFF, actionFor, bindingConflict, clickStopSource, comboOf, hotkeyBlocked, isTypingTarget, normalizeCombo,
  nothingToDo, parseBindings, parseBindingsReport, pendingTypeFor, qtyShortcutFor, reversePlan, roundToDigits, stepRiskPct, stepTicketQty, stopOnRightSide, tpFromR,
} from '../src/panels/hotkeyRules.ts';
import { droppedBindingsNotice } from '../src/panels/hotkeyNotice.ts';
import { workspaceImportEntries, workspaceKeyAllowed } from '../src/panels/tradeRules.ts';

const prefs = { lots: 0.1, slPips: 20, tpPips: 0, maxLots: 0.5 };
const ARMED = { on: true, allowLive: false };
const ARMED_LIVE = { on: true, allowLive: true };

test('comboOf names keys by their physical key, modifiers in a fixed order', () => {
  assert.equal(comboOf({ key: 'b', code: 'KeyB', altKey: true }), 'Alt+B');
  assert.equal(comboOf({ key: '∫', code: 'KeyB', altKey: true }), 'Alt+B'); // Mac option letter
  assert.equal(comboOf({ key: 'B', code: 'KeyB', ctrlKey: true, shiftKey: true, altKey: true }), 'Ctrl+Alt+Shift+B');
  assert.equal(comboOf({ key: '1', code: 'Digit1', ctrlKey: true }), 'Ctrl+1');
  assert.equal(comboOf({ key: 'F2', code: 'F2' }), 'F2');
  assert.equal(comboOf({ key: 'ArrowUp', code: 'ArrowUp', ctrlKey: true }), 'Ctrl+Up');
  assert.equal(comboOf({ key: 'Alt', code: 'AltLeft', altKey: true }), null);
  assert.equal(comboOf({ key: 'Shift', code: 'ShiftLeft', shiftKey: true }), null);
  assert.equal(comboOf({ key: 'x', code: 'KeyX', metaKey: true }), 'Ctrl+X');
});

test('normalizeCombo reads typed and stored forms', () => {
  assert.equal(normalizeCombo('alt + b'), 'Alt+B');
  assert.equal(normalizeCombo('Shift+Control+F2'), 'Ctrl+Shift+F2');
  assert.equal(normalizeCombo('Alt+B+C'), null);
  assert.equal(normalizeCombo('Ctrl+'), null);
  assert.equal(normalizeCombo(''), null);
});

test('bindings that clash with app, chart or browser keys are refused', () => {
  assert.match(bindingConflict('Ctrl+K', 'buy', {})!, /Command bar/);
  assert.match(bindingConflict('Alt+T', 'buy', {})!, /theme/);
  assert.match(bindingConflict('Alt+3', 'buy', {})!, /workspace/i);
  assert.match(bindingConflict('Ctrl+Z', 'buy', {})!, /Undo/);
  assert.match(bindingConflict('F5', 'buy', {})!, /Reload/);
  assert.match(bindingConflict('B', 'buy', {})!, /Ctrl or Alt/); // plain letters change the chart symbol
  assert.match(bindingConflict('Shift+B', 'buy', {})!, /Ctrl or Alt/);
  assert.match(bindingConflict('5', 'buy', {})!, /Ctrl or Alt/);
  assert.match(bindingConflict('Alt+Shift+B', 'sell', { buy: 'Alt+Shift+B' })!, /already bound/);
  assert.equal(bindingConflict('Alt+Shift+B', 'buy', { buy: 'Alt+Shift+B' }), null); // rebinding itself
  assert.equal(bindingConflict('Alt+B', 'buy', {}), null);
  assert.equal(bindingConflict('F2', 'flatten', {}), null);
  assert.equal(bindingConflict('Ctrl+Alt+B', 'buy', {}), null);
  assert.ok(bindingConflict('nonsense+', 'buy', {}));
});

test('parseBindings keeps only usable, distinct bindings and drops junk', () => {
  assert.deepEqual(parseBindings(null), {});
  assert.deepEqual(parseBindings('not json'), {});
  assert.deepEqual(parseBindings('[1,2]'), {});
  const b = parseBindings(JSON.stringify({ buy: 'alt+b', sell: 'Alt+B', flatten: 'Ctrl+K', reverse: 'F2', armed: true, bogus: 'Alt+Q' }));
  assert.deepEqual(b, { buy: 'Alt+B', reverse: 'F2' }); // sell duplicates buy, flatten clashes with the command bar
});

test('parseBindingsReport: dropped stored bindings are reported, never silent', () => {
  const r = parseBindingsReport(JSON.stringify({ buy: 'alt+b', sell: 'Alt+B', flatten: 'Ctrl+K', bogus: 'Alt+Q', reverse: 42 }));
  assert.deepEqual(r.bindings, { buy: 'Alt+B' });
  const byAction = Object.fromEntries(r.dropped.map((d) => [d.action, d]));
  assert.match(byAction.sell.reason, /already bound/);
  assert.match(byAction.flatten.reason, /already used: Command bar/);
  assert.equal(byAction.bogus.reason, 'unknown hotkey action');
  assert.equal(byAction.reverse.reason, 'not a key combination');
  const notice = droppedBindingsNotice(r.dropped)!;
  assert.match(notice, /not loaded/);
  assert.match(notice, /Sell market \(Alt\+B\)/);
  assert.match(notice, /nothing is armed/);
  // clean / empty storage: nothing dropped, no notice
  assert.deepEqual(parseBindingsReport(null), { bindings: {}, dropped: [] });
  assert.deepEqual(parseBindingsReport('{"buy":"Alt+B"}').dropped, []);
  assert.equal(droppedBindingsNotice([]), null);
  // corrupt storage is said plainly instead of silently wiping every binding
  const bad = parseBindingsReport('not json');
  assert.deepEqual(bad.bindings, {});
  assert.match(droppedBindingsNotice(bad.dropped)!, /could not be read/);
});

test('actionFor matches bindings and never fires on auto-repeat', () => {
  const b = { buy: 'Alt+B', sell: 'Alt+S' };
  assert.equal(actionFor({ key: 'b', code: 'KeyB', altKey: true }, b), 'buy');
  assert.equal(actionFor({ key: 's', code: 'KeyS', altKey: true }, b), 'sell');
  assert.equal(actionFor({ key: 'b', code: 'KeyB', altKey: true, repeat: true }, b), null);
  assert.equal(actionFor({ key: 'b', code: 'KeyB' }, b), null);
  assert.equal(actionFor({ key: 'b', code: 'KeyB', altKey: true }, {}), null); // default: nothing bound
});

test('isTypingTarget: fields, editors and dialogs keep the keys', () => {
  const el = (tagName: string, extra: any = {}) => ({ tagName, getAttribute: (n: string) => extra.attrs?.[n] ?? null, closest: (s: string) => (extra.inside && s.includes(extra.inside) ? {} : null), ...extra });
  assert.ok(isTypingTarget(el('INPUT')));
  assert.ok(isTypingTarget(el('INPUT', { type: 'number' })));
  assert.ok(!isTypingTarget(el('INPUT', { type: 'checkbox' })));
  assert.ok(isTypingTarget(el('TEXTAREA')));
  assert.ok(isTypingTarget(el('SELECT')));
  assert.ok(isTypingTarget(el('DIV', { isContentEditable: true })));
  assert.ok(isTypingTarget(el('DIV', { inside: '.cm-editor' })));
  assert.ok(isTypingTarget(el('BUTTON', { inside: '.modal' })));
  assert.ok(isTypingTarget(el('DIV', { attrs: { role: 'textbox' } })));
  assert.ok(!isTypingTarget(el('CANVAS')));
  assert.ok(!isTypingTarget(el('BODY')));
  assert.ok(!isTypingTarget(null));
});

test('hotkeyBlocked: armed per account, real money needs the typed switch and the cap', () => {
  assert.match(hotkeyBlocked('buy', HOTKEYS_OFF, prefs, 'demo')!, /not armed/);
  assert.match(hotkeyBlocked('flatten', HOTKEYS_OFF, prefs, 'demo')!, /not armed/);
  assert.equal(hotkeyBlocked('buy', ARMED, prefs, 'demo'), null);
  assert.match(hotkeyBlocked('buy', ARMED, prefs, undefined)!, /not loaded/);
  for (const k of ['live', 'prop']) {
    assert.match(hotkeyBlocked('buy', ARMED, prefs, k)!, new RegExp(`not allowed on this ${k.toUpperCase()}`));
    assert.match(hotkeyBlocked('flatten', ARMED, prefs, k)!, /not allowed/);
    assert.equal(hotkeyBlocked('buy', ARMED_LIVE, prefs, k), null);
    assert.match(hotkeyBlocked('buy', ARMED_LIVE, { ...prefs, lots: 0.6 }, k)!, /above the cap of 0.5/);
    assert.match(hotkeyBlocked('reverse', ARMED_LIVE, prefs, k, 2)!, /2 lots is above the cap/);
    assert.match(hotkeyBlocked('buy', ARMED_LIVE, { ...prefs, maxLots: 0 }, k)!, /lot cap/);
  }
  assert.equal(hotkeyBlocked('buy', ARMED, { ...prefs, lots: 5 }, 'demo'), null); // the cap is for real money
});

test('an order hotkey without a stop loss is refused before anything is sent', () => {
  assert.match(hotkeyBlocked('buy', ARMED, { ...prefs, slPips: 0 }, 'demo')!, /stop loss/);
  assert.match(hotkeyBlocked('reverse', ARMED, { ...prefs, slPips: 0 }, 'demo', 0.1)!, /stop loss/);
  assert.equal(hotkeyBlocked('flatten', ARMED, { ...prefs, slPips: 0 }, 'demo'), null); // closing needs no SL
  assert.match(hotkeyBlocked('sell', ARMED, { ...prefs, lots: 0 }, 'demo')!, /lots/);
});

test('reversePlan nets the symbol and nothingToDo explains empty actions', () => {
  const pos = [
    { symbol: 'XAUUSD', side: 'buy', volume: 0.3 }, { symbol: 'XAUUSD', side: 'sell', volume: 0.1 }, { symbol: 'EURUSD', side: 'sell', volume: 1 },
  ];
  assert.deepEqual(reversePlan(pos, 'XAUUSD'), { close: 2, side: 'sell', volume: 0.2 });
  assert.deepEqual(reversePlan(pos, 'EURUSD'), { close: 1, side: 'buy', volume: 1 });
  assert.equal(reversePlan(pos, 'GBPUSD'), null);
  assert.equal(reversePlan([{ symbol: 'X', side: 'buy', volume: 0.1 }, { symbol: 'X', side: 'sell', volume: 0.1 }], 'X'), null); // hedged flat
  assert.match(nothingToDo('flatten', pos, [], 'GBPUSD')!, /no open position/);
  assert.match(nothingToDo('cancelPendings', pos, [{ symbol: 'EURUSD' }], 'XAUUSD')!, /no pending/);
  assert.equal(nothingToDo('cancelPendings', pos, [{ symbol: 'XAUUSD' }], 'XAUUSD'), null);
  assert.equal(nothingToDo('buy', [], [], 'XAUUSD'), null);
});

test('pendingTypeFor: limit on the better side of the market, stop on the other', () => {
  const q = { bid: 2650, ask: 2650.2 };
  assert.equal(pendingTypeFor('buy', 2640, q), 'limit');
  assert.equal(pendingTypeFor('buy', 2660, q), 'stop');
  assert.equal(pendingTypeFor('sell', 2660, q), 'limit');
  assert.equal(pendingTypeFor('sell', 2640, q), 'stop');
  assert.equal(pendingTypeFor('buy', 2650.2, q), null);
  assert.equal(pendingTypeFor('buy', 0, q), null);
  assert.equal(pendingTypeFor('buy', 2640, { bid: 0, ask: 0 }), null);
});

test('click-to-place levels: stop source, side check, R targets, rounding', () => {
  const t = { sl: '30', slUnit: 'pips' as const, tp: '2', tpUnit: 'r' as const, sizeBy: 'risk' as const, lots: '0.01', riskPct: '1' };
  assert.deepEqual(clickStopSource(t, 15), { value: 30, unit: 'pips', from: 'ticket' });
  assert.deepEqual(clickStopSource({ ...t, sl: '' }, 15), { value: 15, unit: 'pips', from: 'oneclick' });
  assert.deepEqual(clickStopSource(null, 15), { value: 15, unit: 'pips', from: 'oneclick' });
  assert.equal(clickStopSource({ ...t, sl: '' }, 0), null); // no stop anywhere: nothing can be placed
  assert.equal(clickStopSource({ ...t, sl: '-3' }, 0), null);
  assert.deepEqual(clickStopSource({ ...t, sl: '2630,5', slUnit: 'price' }, 0), { value: 2630.5, unit: 'price', from: 'ticket' });
  assert.ok(stopOnRightSide('buy', 2640, 2635));
  assert.ok(!stopOnRightSide('buy', 2640, 2645));
  assert.ok(stopOnRightSide('sell', 2640, 2645));
  assert.ok(!stopOnRightSide('sell', 2640, 2640));
  assert.equal(tpFromR('buy', 2640, 2635, 2, 2), 2650);
  assert.equal(tpFromR('sell', 1.1, 1.101, 1.5, 5), 1.0985);
  assert.equal(roundToDigits(2640.123456, 2), 2640.12);
  assert.equal(roundToDigits(1.234567, 5), 1.23457);
});

test('arming never travels in a workspace file; bindings are only preferences', () => {
  assert.equal(workspaceKeyAllowed('tt.hotkeys.armed-off'), false);
  assert.equal(workspaceKeyAllowed('tt.hotkeys.bindings'), true); // a binding does nothing until armed in this window
  assert.deepEqual(workspaceImportEntries({ 'tt.hotkeys.armed-off': '1', 'tt.hotkeys.bindings': '{"buy":"Alt+B"}' }), [['tt.hotkeys.bindings', '{"buy":"Alt+B"}']]);
});

test('new actions: partial close, close-all, cancel-all, size up/down stay armed-gated', async () => {
  const { HOTKEY_ACTIONS, SUGGESTED_BINDINGS, mergeSuggestedBindings, partialClosePlan, sizeStep, clampPartialPct } =
    await import('../src/panels/hotkeyRules.ts');
  const ids = HOTKEY_ACTIONS.map((a) => a.id);
  for (const id of ['partialClose', 'closeAll', 'cancelAll', 'sizeUp', 'sizeDown']) assert.ok(ids.includes(id as any), id);
  // every new action is refused while disarmed and on real money without the typed switch
  for (const id of ['partialClose', 'closeAll', 'cancelAll', 'sizeUp', 'sizeDown'] as const) {
    assert.match(hotkeyBlocked(id, HOTKEYS_OFF, prefs, 'demo')!, /not armed/);
    assert.match(hotkeyBlocked(id, ARMED, prefs, 'live')!, /not allowed/);
    assert.equal(hotkeyBlocked(id, ARMED, { ...prefs, slPips: 0 }, 'demo'), null); // closing/sizing needs no SL
  }
  // suggested preset: every binding is conflict-free against the others, fills only unbound actions
  const merged = mergeSuggestedBindings({});
  assert.deepEqual(merged, SUGGESTED_BINDINGS);
  for (const [id, combo] of Object.entries(SUGGESTED_BINDINGS)) {
    assert.equal(bindingConflict(combo!, id as any, merged), null, `${id} ${combo}`);
  }
  const kept = mergeSuggestedBindings({ buy: 'Alt+Shift+B' });
  assert.equal(kept.buy, 'Alt+Shift+B'); // the trader's own binding is never overwritten
  assert.equal(kept.partialClose, SUGGESTED_BINDINGS.partialClose);
  // partial-close maths: floor to the lot step, never leave dust below the minimum lot
  const pos = [
    { ticket: 1, symbol: 'XAUUSD', side: 'buy', volume: 0.3 },
    { ticket: 2, symbol: 'XAUUSD', side: 'buy', volume: 0.01 },
    { ticket: 3, symbol: 'EURUSD', side: 'sell', volume: 1 },
  ];
  assert.deepEqual(partialClosePlan(pos, 'XAUUSD', 50), [{ ticket: 1, volume: 0.15 }]); // 0.01 cannot split
  assert.deepEqual(partialClosePlan(pos, 'EURUSD', 33), [{ ticket: 3, volume: 0.33 }]);
  assert.deepEqual(partialClosePlan(pos, 'GBPUSD', 50), []);
  assert.equal(clampPartialPct(0), 10);
  assert.equal(clampPartialPct(500), 90);
  assert.equal(clampPartialPct(NaN), 50);
  // size stepping respects the step, the floor and the real-money cap
  assert.equal(sizeStep(0.1, 1), 0.11);
  assert.equal(sizeStep(0.1, -1), 0.09);
  assert.equal(sizeStep(0.01, -1), 0.01);
  assert.equal(sizeStep(0.5, 1, 0.01, 0.5), 0.5);
  assert.equal(sizeStep(0, 1), 0.01);
  // nothing-to-do for the account-wide actions
  assert.match(nothingToDo('closeAll', [], [], 'XAUUSD')!, /nothing/);
  assert.equal(nothingToDo('closeAll', [], [{ symbol: 'EURUSD' }], 'XAUUSD'), null);
  assert.match(nothingToDo('cancelAll', pos, [], 'XAUUSD')!, /no pending/);
  assert.equal(nothingToDo('cancelAll', [], [{ symbol: 'EURUSD' }], 'XAUUSD'), null);
  assert.match(nothingToDo('partialClose', pos, [], 'GBPUSD')!, /no open position/);
  assert.equal(nothingToDo('sizeUp', [], [], 'XAUUSD'), null);
});

test('ticket quantity shortcuts: Alt+=/Alt+- step, Alt+Shift double/halve, nothing else', () => {
  const ev = (code: string, shift = false) => ({ key: code === 'Equal' ? '=' : '-', code, altKey: true, shiftKey: shift });
  assert.equal(qtyShortcutFor(ev('Equal')), 'stepUp');
  assert.equal(qtyShortcutFor(ev('Minus')), 'stepDown');
  assert.equal(qtyShortcutFor(ev('Equal', true)), 'double');
  assert.equal(qtyShortcutFor(ev('Minus', true)), 'halve');
  assert.equal(qtyShortcutFor({ key: '=', code: 'Equal' }), null); // plain = types on the chart
  assert.equal(qtyShortcutFor({ key: '=', code: 'Equal', ctrlKey: true }), null);
  // the combos are reserved, so an armed trading hotkey can never steal them
  assert.match(bindingConflict('Alt+=', 'buy', {})!, /Ticket quantity/);
  assert.match(bindingConflict('Alt+Shift+-', 'sell', {})!, /Ticket quantity/);
});

test('stepTicketQty snaps to the lot step and clamps to min/max', () => {
  assert.equal(stepTicketQty(0.1, 'stepUp', 0.01, 0.01, 50), 0.11);
  assert.equal(stepTicketQty(0.1, 'stepDown', 0.01, 0.01, 50), 0.09);
  assert.equal(stepTicketQty(0.01, 'stepDown', 0.01, 0.01, 50), 0.01); // floor = min lot
  assert.equal(stepTicketQty(0.1, 'double', 0.01, 0.01, 50), 0.2);
  assert.equal(stepTicketQty(0.1, 'halve', 0.01, 0.01, 50), 0.05);
  assert.equal(stepTicketQty(0.01, 'halve', 0.01, 0.01, 50), 0.01);
  assert.equal(stepTicketQty(40, 'double', 0.01, 0.01, 50), 50); // instrument max
  assert.equal(stepTicketQty(NaN, 'stepUp', 0.01, 0.01, 50), 0.02); // garbage field restarts at min
  assert.equal(stepTicketQty(0.15, 'stepUp', 0.1, 0.1, 10), 0.3); // coarser step snaps
});

test('stepRiskPct steps 0.25 and never exceeds the risk ceiling', () => {
  assert.equal(stepRiskPct(0.5, 'stepUp', 1), 0.75);
  assert.equal(stepRiskPct(1, 'stepUp', 1), 1);
  assert.equal(stepRiskPct(0.75, 'double', 1), 1);
  assert.equal(stepRiskPct(0.5, 'halve', 1), 0.25);
  assert.equal(stepRiskPct(0.05, 'stepDown', 1), 0.05);
  assert.equal(stepRiskPct(2, 'stepUp', null), 1); // default 1% ceiling
});
