import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atr14, autoLevels, chipLabel, fieldFromDrag, pipsBetween, priceFromPips, projectedMoney, refreshAutoLevels, symbolClass } from '../src/panels/prepRules.ts';
import type { PreviewSpecs } from '../src/panels/ticketPreview.ts';

// XAUUSD-like specs: pip 0.1, tick 0.01 worth $1 per lot -> $100 per 1.0 move per lot
const GOLD: PreviewSpecs = { digits: 2, tick_size: 0.01, tick_value: 1, contract_size: 100, min_lot: 0.01, lot_step: 0.01, max_lot: 50, pip_size: 0.1 };

test('symbol class + preset fallback when no ATR', () => {
  assert.equal(symbolClass('XAUUSD'), 'gold');
  assert.equal(symbolClass('XAGUSD'), 'silver');
  assert.equal(symbolClass('USDJPY'), 'jpy');
  assert.equal(symbolClass('EURUSD'), 'fx');
  const r = autoLevels({ side: 'buy', entry: 3580, sl: null, tp: null, symbol: 'XAUUSD', pipSize: 0.1, digits: 2 });
  assert.equal(r.sl, 3550); // 300 pips x 0.1
  assert.equal(r.tp, 3640); // 1:2
  assert.equal(r.slSource, 'preset');
  assert.equal(r.tpSource, 'rr');
});

test('ATR-based SL, sell side mirrored', () => {
  const r = autoLevels({ side: 'sell', entry: 40.85, sl: null, tp: null, symbol: 'XAGUSD', pipSize: 0.01, digits: 3, atr: 0.2 });
  assert.equal(r.sl, 41.15); // entry + 1.5*0.2
  assert.equal(r.tp, 40.25); // entry - 2*0.3
  assert.equal(r.slSource, 'atr');
});

test('Boss preset pips + RR override ATR/defaults, remembered values win', () => {
  const r = autoLevels({ side: 'buy', entry: 3580, sl: null, tp: null, symbol: 'XAUUSD', pipSize: 0.1, digits: 2, atr: 10, slPipsPreset: 100, rr: 3 });
  assert.equal(r.sl, 3570);
  assert.equal(r.tp, 3610);
});

test('auto-set never overwrites typed levels; TP derives from kept SL', () => {
  const both = autoLevels({ side: 'buy', entry: 3580, sl: 3575, tp: 3595, symbol: 'XAUUSD', pipSize: 0.1, digits: 2, atr: 10 });
  assert.deepEqual([both.sl, both.tp, both.slSource, both.tpSource], [3575, 3595, 'kept', 'kept']);
  const tpOnly = autoLevels({ side: 'buy', entry: 3580, sl: 3570, tp: null, symbol: 'XAUUSD', pipSize: 0.1, digits: 2 });
  assert.equal(tpOnly.tp, 3600);
  const noEntry = autoLevels({ side: 'buy', entry: null, sl: null, tp: null, symbol: 'XAUUSD', pipSize: 0.1, digits: 2 });
  assert.deepEqual([noEntry.sl, noEntry.tp], [null, null]);
});

test('atr14 Wilder, null on short/bad bars', () => {
  const bars = Array.from({ length: 30 }, (_, i) => ({ high: 101 + i * 0, low: 99, close: 100 }));
  assert.equal(atr14(bars), 2);
  assert.equal(atr14(bars.slice(0, 10)), null);
  assert.equal(atr14(null), null);
});

test('drag <-> field conversion round-trips', () => {
  assert.equal(pipsBetween(3580, 3550, 0.1), 300);
  assert.equal(priceFromPips('buy', 3580, 300, 0.1, 'sl', 2), 3550);
  assert.equal(priceFromPips('sell', 3580, 300, 0.1, 'tp', 2), 3550);
  const f = fieldFromDrag(3580, 3550.04, 0.1, 2);
  assert.equal(f.price, '3550.04');
  assert.equal(f.pips, '299.6');
  assert.equal(priceFromPips('buy', 3580, Number(f.pips), 0.1, 'sl', 2), 3550.04);
});

test('projected $ and Exness chip label', () => {
  assert.equal(projectedMoney('buy', 3580, 3640, 0.01, GOLD), 60);
  assert.equal(projectedMoney('buy', 3580, 3550, 0.01, GOLD), -30);
  assert.equal(projectedMoney('sell', 3580, 3550, 0.01, GOLD), 30);
  assert.equal(projectedMoney('buy', 3580, 3640, 0, GOLD), null);
  assert.equal(chipLabel(0.01, 30.5), '0.01  +30.50 USD  ×');
  assert.equal(chipLabel(0.01, -9.95), '0.01  -9.95 USD  ×');
  assert.equal(chipLabel(null, null), '—  —  ×');
});

test('Buy->Sell flip recomputes AUTO levels; typed levels untouched (reviewer defect)', () => {
  const base = { entry: 3580, symbol: 'XAUUSD', pipSize: 0.1, digits: 2 };
  const buy = refreshAutoLevels({ ...base, side: 'buy', sl: null, tp: null, auto: { sl: null, tp: null } });
  assert.deepEqual([buy.levels.sl, buy.levels.tp], [3550, 3640]); // SL below, TP above
  assert.deepEqual(buy.auto, { sl: 3550, tp: 3640 });
  // click Sell with the auto values still in the fields: must flip sides, not keep wrong-side
  const sell = refreshAutoLevels({ ...base, side: 'sell', sl: buy.levels.sl, tp: buy.levels.tp, auto: buy.auto });
  assert.deepEqual([sell.levels.sl, sell.levels.tp], [3610, 3520]); // SL above, TP below
  assert.deepEqual([sell.slWasAuto, sell.tpWasAuto], [true, true]);
  assert.deepEqual(sell.auto, { sl: 3610, tp: 3520 });
  // and back to Buy flips again
  const buy2 = refreshAutoLevels({ ...base, side: 'buy', sl: sell.levels.sl, tp: sell.levels.tp, auto: sell.auto });
  assert.deepEqual([buy2.levels.sl, buy2.levels.tp], [3550, 3640]);
  // typed/dragged (tracking cleared): kept exactly, even wrong-side for Sell
  const typed = refreshAutoLevels({ ...base, side: 'sell', sl: 3550, tp: 3640, auto: { sl: null, tp: null } });
  assert.deepEqual([typed.levels.sl, typed.levels.tp, typed.levels.slSource, typed.levels.tpSource], [3550, 3640, 'kept', 'kept']);
  assert.deepEqual(typed.auto, { sl: null, tp: null });
  // mixed: SL typed 3570, TP auto from it; flip keeps SL, recomputes TP from kept SL
  const mixedBuy = refreshAutoLevels({ ...base, side: 'buy', sl: 3570, tp: null, auto: { sl: null, tp: null } });
  assert.deepEqual([mixedBuy.levels.tp, mixedBuy.auto], [3600, { sl: null, tp: 3600 }]);
  const mixedSell = refreshAutoLevels({ ...base, side: 'sell', sl: 3570, tp: 3600, auto: mixedBuy.auto });
  assert.deepEqual([mixedSell.levels.sl, mixedSell.levels.tp], [3570, 3560]);
  // no entry yet: levels + tracking preserved for the next attempt
  const waiting = refreshAutoLevels({ ...base, entry: null, side: 'sell', sl: 3550, tp: 3640, auto: buy.auto });
  assert.deepEqual([waiting.levels.sl, waiting.levels.tp, waiting.auto], [3550, 3640, buy.auto]);
});
