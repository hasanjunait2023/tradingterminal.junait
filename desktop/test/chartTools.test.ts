// Alert lines and the position tool to order (pure helpers in panels/chartToolRules.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ALERT_LINE_TYPE, alertLevel, alertLinesFor, alertLineLabel, alertPriceFrom, lineMayChange, movedAlertBody, newPriceAlert,
  defaultPlanMode, planOrder, planRiskPct, positionPlan, type AlertRow,
} from '../src/panels/chartToolRules.ts';

const row = (p: Partial<AlertRow> = {}): AlertRow => ({
  id: 'al-1', account_id: 'paper', symbol: 'XAUUSD', timeframe: '1', trigger: 'tick', frequency: 'once', delivery: ['app'],
  condition: { left: { src: 'close' }, op: 'crosses', right: { value: 2650.5 } }, active: true, name: '', message: '',
  last_fired_ms: null, fired_count: 0, description: 'close crosses 2650.5', ...p,
});

test('the drawing type is namespaced', () => { assert.equal(ALERT_LINE_TYPE, 'tt.alertline'); });

test('a price-level alert maps to its level; anything else has none', () => {
  assert.equal(alertLevel(row().condition), 2650.5);
  assert.equal(alertLevel({ left: { src: 'close' }, op: 'crosses_above', right: 1.1 }), 1.1); // bare number on the right
  assert.equal(alertLevel({ left: { src: 'close' }, op: '<', right: { value: 30 } }), 30);
  assert.equal(alertLevel({ left: { ind: 'rsi', len: 14 }, op: '<', right: { value: 30 } }), null); // an indicator, not a price
  assert.equal(alertLevel({ left: { src: 'close' }, op: 'crosses', right: { line: [1, 2, 3, 4] } }), null); // a drawn line
  assert.equal(alertLevel({ left: { src: 'close' }, op: 'crosses', right: { ind: 'ema', len: 20 } }), null);
  assert.equal(alertLevel({ all: [row().condition] }), null);
  assert.equal(alertLevel({ left: { src: 'close' }, op: 'crosses', right: { value: -1 } }), null);
  assert.equal(alertLevel({ left: { src: 'close', tf: '60' }, op: 'crosses', right: { value: 5 } }), null); // other timeframe: not a plain line
  assert.equal(alertLevel(null), null);
});

test('only active level alerts of this account and symbol become lines', () => {
  const rows = [row(), row({ id: 'al-2', active: false }), row({ id: 'al-3', symbol: 'EURUSD' }), row({ id: 'al-4', account_id: 'other' }),
    row({ id: 'al-5', condition: { left: { ind: 'rsi', len: 14 }, op: '<', right: { value: 30 } } }),
    row({ id: 'al-6', condition: { left: { src: 'close' }, op: 'crosses_below', right: { value: 2600 } } })];
  assert.deepEqual(alertLinesFor(rows, 'paper', 'XAUUSD'), [{ id: 'al-1', price: 2650.5, op: 'crosses' }, { id: 'al-6', price: 2600, op: 'crosses_below' }]);
  assert.deepEqual(alertLinesFor(rows, '', 'XAUUSD'), []);
});

test('a watchlist alert is never a chart line, and a line only changes its own chart\'s alert (security review 5)', () => {
  const wl = row({ id: 'al-w', symbols: ['XAUUSD', 'EURUSD'], watchlist: 'majors' } as any);
  assert.deepEqual(alertLinesFor([wl], 'paper', 'XAUUSD'), []);
  assert.equal(movedAlertBody(wl, 2660), null); // a drag can't move the level of every symbol in the list
  assert.equal(lineMayChange(wl, 'paper', 'XAUUSD'), false);
  assert.equal(lineMayChange(row(), 'paper', 'XAUUSD'), true);
  assert.equal(lineMayChange(row(), 'paper', 'EURUSD'), false); // the chart switched symbol since the line was drawn
  assert.equal(lineMayChange(row(), 'other', 'XAUUSD'), false);
  assert.equal(lineMayChange(undefined, 'paper', 'XAUUSD'), false);
  assert.equal(lineMayChange(row({ condition: { left: { ind: 'rsi' }, op: '<', right: { value: 30 } } }), 'paper', 'XAUUSD'), false);
});

test('a new line alert: crossing, once, app delivery, tick trigger, default message', () => {
  const b = newPriceAlert('paper', 'XAUUSD', 2650.5);
  assert.deepEqual(b, {
    account_id: 'paper', symbol: 'XAUUSD', timeframe: '1', condition: { left: { src: 'close' }, op: 'crosses', right: { value: 2650.5 } },
    trigger: 'tick', frequency: 'once', delivery: ['app'], name: '', message: '',
  });
  assert.throws(() => newPriceAlert('paper', 'XAUUSD', 0));
  assert.throws(() => newPriceAlert('', 'XAUUSD', 1));
  assert.throws(() => newPriceAlert('paper', 'XAUUSD', Number.NaN));
});

test('moving a line keeps the rule and its id, changes only the level, drops server-only fields', () => {
  const r = row({ telegram_chat_id: '42', delivery: ['app', 'telegram'], frequency: 'every_time', extra_future_field: 'kept' } as any);
  const b = movedAlertBody(r, 2660)!;
  assert.equal(b.id, 'al-1');
  assert.deepEqual(b.condition, { left: { src: 'close' }, op: 'crosses', right: { value: 2660 } });
  assert.deepEqual(b.delivery, ['app', 'telegram']);
  assert.equal(b.frequency, 'every_time');
  assert.equal(b.telegram_chat_id, '42');
  assert.equal(b.extra_future_field, 'kept');
  for (const k of ['active', 'last_fired_ms', 'fired_count', 'description']) assert.ok(!(k in b), k);
  assert.equal(r.condition.right.value, 2650.5, 'the old row is not changed');
  // a bare number on the right stays a value
  assert.deepEqual(movedAlertBody(row({ condition: { left: { src: 'close' }, op: '>', right: 3 } }), 4)!.condition.right, { value: 4 });
  assert.equal(movedAlertBody(row({ condition: { left: { ind: 'rsi' }, op: '<', right: { value: 30 } } }), 40), null);
  assert.equal(movedAlertBody(row(), 0), null);
});

test('line labels say what fires it', () => {
  assert.equal(alertLineLabel('crosses'), 'Alert: crossing');
  assert.equal(alertLineLabel('crosses_above'), 'Alert: crossing up');
  assert.equal(alertLineLabel('crosses_below'), 'Alert: crossing down');
  assert.equal(alertLineLabel('>'), 'Alert: above');
  assert.equal(alertLineLabel('<='), 'Alert: at or below');
});

test('Alt+A price: the cursor on the price pane, else the market, rounded to the digits', () => {
  const q = { bid: 2650.12, ask: 2650.42 };
  assert.equal(alertPriceFrom({ price: 2655.123456, paneKind: 'price' }, q, 2), 2655.12);
  assert.equal(alertPriceFrom({ price: 55, paneKind: 'study' }, q, 2), 2650.12); // an RSI value is not a price
  assert.equal(alertPriceFrom({ price: null, paneKind: null }, q, 2), 2650.12);
  assert.equal(alertPriceFrom(null, q, 2), 2650.12);
  assert.equal(alertPriceFrom({ price: 1.234567, paneKind: undefined }, undefined, 5), 1.23457); // no pane info: trust the price
  assert.equal(alertPriceFrom(null, undefined, 2), null);
  assert.equal(alertPriceFrom({ price: -3, paneKind: 'price' }, undefined, 2), null);
});

// ---- position tool -> order --------------------------------------------------------------------------
const longD = { type: 'position', anchors: [{ time: 1, price: 2640 }, { time: 2, price: 2635 }, { time: 2, price: 2650 }] };
const shortD = { type: 'position', anchors: [{ time: 1, price: 2660 }, { time: 2, price: 2665 }, { time: 2, price: 2645 }] };
const q = { bid: 2650.0, ask: 2650.3 };

test('the drawing gives side, entry, stop and target; long when the target is above', () => {
  assert.deepEqual(positionPlan(longD), { side: 'buy', entry: 2640, sl: 2635, tp: 2650 });
  assert.deepEqual(positionPlan(shortD), { side: 'sell', entry: 2660, sl: 2665, tp: 2645 });
  assert.ok('error' in positionPlan({ type: 'trendline', anchors: longD.anchors }));
  assert.ok('error' in positionPlan({ type: 'position', anchors: longD.anchors.slice(0, 2) }));
  // stop and target on the same side of the entry: not a trade
  assert.ok('error' in positionPlan({ type: 'position', anchors: [{ time: 1, price: 10 }, { time: 2, price: 12 }, { time: 2, price: 13 }] }));
  assert.ok('error' in positionPlan({ type: 'position', anchors: [{ time: 1, price: 10 }, { time: 2, price: 10 }, { time: 2, price: 13 }] }));
  assert.ok('error' in positionPlan({ type: 'position', anchors: [{ time: 1, price: 0 }, { time: 2, price: -1 }, { time: 2, price: 3 }] }));
});

test('pending type from the entry against the market: limit below / stop above for a buy, mirrored for a sell', () => {
  const buyLimit = planOrder(positionPlan(longD) as any, q, 2, 'pending');
  assert.deepEqual(buyLimit, { side: 'buy', type: 'limit', price: 2640, sl: 2635, tp: 2650 });
  const buyStop = planOrder({ side: 'buy', entry: 2655, sl: 2652, tp: 2661 }, q, 2, 'pending');
  assert.equal((buyStop as any).type, 'stop');
  const sellLimit = planOrder(positionPlan(shortD) as any, q, 2, 'pending');
  assert.deepEqual(sellLimit, { side: 'sell', type: 'limit', price: 2660, sl: 2665, tp: 2645 });
  const sellStop = planOrder({ side: 'sell', entry: 2645, sl: 2648, tp: 2640 }, q, 2, 'pending');
  assert.equal((sellStop as any).type, 'stop');
  // rounded to the instrument's digits
  assert.deepEqual(planOrder({ side: 'buy', entry: 2640.123, sl: 2635.456, tp: 2650.789 }, q, 2, 'pending'), { side: 'buy', type: 'limit', price: 2640.12, sl: 2635.46, tp: 2650.79 });
  // the entry at the market (the buy's ask): no pending order, choose Market
  assert.ok('error' in planOrder({ side: 'buy', entry: 2650.3, sl: 2645, tp: 2660 }, q, 2, 'pending'));
  assert.ok('error' in planOrder({ side: 'buy', entry: 2640, sl: 2635, tp: 2650 }, undefined, 2, 'pending'));
});

test('a stop-limit is never made, and market mode sends at the market with the drawing\'s SL / TP', () => {
  assert.deepEqual(planOrder({ side: 'buy', entry: 2640, sl: 2635, tp: 2660 }, q, 2, 'market'), { side: 'buy', type: 'market', price: null, sl: 2635, tp: 2660 });
  assert.deepEqual(planOrder(positionPlan(shortD) as any, q, 2, 'market'), { side: 'sell', type: 'market', price: null, sl: 2665, tp: 2645 });
  // at the market the stop must still be on the losing side and the target on the winning side
  const badSl = planOrder({ side: 'buy', entry: 2655, sl: 2651, tp: 2660 }, { bid: 2650, ask: 2650.3 }, 2, 'market');
  assert.ok('error' in badSl && /stop loss/.test(badSl.error));
  const badTp = planOrder({ side: 'buy', entry: 2640, sl: 2635, tp: 2645 }, q, 2, 'market');
  assert.ok('error' in badTp && /take profit/.test(badTp.error));
  const badSellSl = planOrder({ side: 'sell', entry: 2645, sl: 2649, tp: 2640 }, q, 2, 'market');
  assert.ok('error' in badSellSl && /stop loss/.test(badSellSl.error));
});

test('default mode: pending, or market when the entry is at the market', () => {
  assert.equal(defaultPlanMode(positionPlan(longD) as any, q), 'pending');
  assert.equal(defaultPlanMode({ side: 'buy', entry: 2650.3, sl: 2645, tp: 2660 }, q), 'market');
  assert.equal(defaultPlanMode({ side: 'sell', entry: 2650.0, sl: 2655, tp: 2640 }, q), 'market');
  assert.equal(defaultPlanMode(positionPlan(longD) as any, undefined), 'pending');
});

test('risk % comes from the order ticket; none or nonsense = the account default (engine)', () => {
  const t = { sl: '', slUnit: 'pips' as const, tp: '', tpUnit: 'r' as const, sizeBy: 'risk' as const, lots: '0.1', riskPct: '0,5' };
  assert.equal(planRiskPct(t), 0.5);
  assert.equal(planRiskPct({ ...t, sizeBy: 'lots' }), 0.5); // the plan sizes by risk, whatever the ticket's mode
  assert.equal(planRiskPct({ ...t, riskPct: '' }), undefined);
  assert.equal(planRiskPct({ ...t, riskPct: 'abc' }), undefined);
  assert.equal(planRiskPct({ ...t, riskPct: '-1' }), undefined);
  assert.equal(planRiskPct({ ...t, riskPct: '101' }), undefined);
  assert.equal(planRiskPct({ ...t, riskPct: '1e3' }), undefined);
  assert.equal(planRiskPct(null), undefined);
});

test('Alt+A is the alert shortcut: no trading hotkey can take it', async () => {
  const { bindingConflict } = await import('../src/panels/hotkeyRules.ts');
  assert.match(bindingConflict('Alt+A', 'buy', {}) || '', /Price alert at the cursor/);
});
