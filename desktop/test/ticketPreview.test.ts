// UX-01: instant local order-ticket preview. Pure maths mirroring the engine
// (sizing.py / planner.py / risk.py) so lot/risk/margin show on the keystroke,
// while the server preview stays the only authority that can enable Send.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVER_PREVIEW_DEBOUNCE_MS, localLevelPrice, localPreview, localVsServer, quoteStaleness,
  roundVolumeDown, volumeForRisk, type PreviewSpecs,
} from '../src/panels/ticketPreview.ts';

// EURUSD-like: 5 digits, tick 0.00001 worth 1.0 per lot, contract 100k, pip 0.0001
const eur: PreviewSpecs = { digits: 5, tick_size: 0.00001, tick_value: 1, contract_size: 100000, min_lot: 0.01, lot_step: 0.01, max_lot: 100, pip_size: 0.0001 };
// XAUUSD-like: 2 digits, tick 0.01 worth 1.0 per lot, contract 100, pip 0.1
const gold: PreviewSpecs = { digits: 2, tick_size: 0.01, tick_value: 1, contract_size: 100, min_lot: 0.01, lot_step: 0.01, max_lot: 100, pip_size: 0.1 };

test('volume rounding mirrors sizing.round_volume_down (down, capped, never up)', () => {
  assert.equal(roundVolumeDown(eur, 0.259), 0.25);
  assert.equal(roundVolumeDown(eur, 0.25), 0.25);
  assert.equal(roundVolumeDown(eur, 250), 100);
  assert.equal(roundVolumeDown(eur, 0.001), 0);
  assert.equal(roundVolumeDown({ ...eur, lot_step: 0.1 }, 0.39), 0.3);
});

test('volumeForRisk: largest step volume whose loss fits the money, 0 below min lot', () => {
  // 50 pips stop, $10/pip/lot -> $500/lot; $100 risk -> 0.20 lots
  assert.equal(volumeForRisk(eur, 1.1000, 1.0950, 100), 0.2);
  assert.equal(volumeForRisk(eur, 1.1000, 1.0950, 99), 0.19);
  assert.equal(volumeForRisk(eur, 1.1000, 1.0950, 4), 0); // min lot risks $5
  assert.equal(volumeForRisk(eur, 1.1, 1.1, 100), 0);
  assert.equal(volumeForRisk(eur, 1.1, 1.09, 0), 0);
});

test('local level conversion mirrors planner.price_from_offset', () => {
  const base = { side: 'buy' as const, entry: 1.1, volume: 0.1, equity: 10000, specs: eur };
  assert.equal(localLevelPrice({ ...base, kind: 'price', value: 1.095, role: 'sl' }), 1.095);
  assert.equal(localLevelPrice({ ...base, kind: 'pips', value: 50, role: 'sl' }), 1.095);
  assert.equal(localLevelPrice({ ...base, kind: 'pips', value: 100, role: 'tp' }), 1.11);
  // money: $50 at 0.1 lot ($1/pip) = 50 pips
  assert.equal(localLevelPrice({ ...base, kind: 'money', value: 50, role: 'sl' }), 1.095);
  // 0.5% of 10000 = $50, same distance
  assert.equal(localLevelPrice({ ...base, kind: 'equity_pct', value: 0.5, role: 'sl' }), 1.095);
  // sell side flips
  assert.equal(localLevelPrice({ ...base, side: 'sell', kind: 'pips', value: 50, role: 'sl' }), 1.105);
  // invalid inputs give null, never a made-up price
  assert.equal(localLevelPrice({ ...base, kind: 'pips', value: 0, role: 'sl' }), null);
  assert.equal(localLevelPrice({ ...base, kind: 'money', value: 50, role: 'sl', volume: 0 }), null);
  assert.equal(localLevelPrice({ ...base, kind: 'equity_pct', value: 1, role: 'sl', equity: 0 }), null);
  assert.equal(localLevelPrice({ ...base, kind: 'pips', value: 20000, role: 'sl' }), null); // below zero
});

test('risk-sized local preview: lot, risk money/%, R:R, margin, pip value, SL pips', () => {
  const p = localPreview({
    side: 'buy', entry: 1.1, sl: 1.095, tp: 1.11, sizeBy: 'risk', lots: 0.01, riskPct: 1,
    maxRiskPct: 1, equity: 10000, leverage: 100, specs: eur,
  });
  assert.equal(p.ok, true);
  if (!p.ok) return;
  assert.equal(p.volume, 0.2);
  assert.equal(p.riskMoney, 100);
  assert.equal(p.riskPct, 1);
  assert.equal(p.rewardRisk, 2);
  assert.equal(p.slPips, 50);
  assert.equal(p.pipValue, 2); // 0.2 lot * $10/pip
  // margin: 0.2 * 100000 * 1.1 / 100 = 220 (conv = 1 for this spec)
  assert.equal(p.margin, 220);
  assert.equal(p.cappedRiskPct, false);
});

test('local preview never sizes above the per-trade risk ceiling', () => {
  const p = localPreview({
    side: 'buy', entry: 1.1, sl: 1.095, tp: null, sizeBy: 'risk', lots: 0.01, riskPct: 5,
    maxRiskPct: 1, equity: 10000, leverage: 100, specs: eur,
  });
  assert.equal(p.ok, true);
  if (!p.ok) return;
  assert.equal(p.volume, 0.2); // sized at the 1% ceiling, not the typed 5%
  assert.equal(p.cappedRiskPct, true);
});

test('fixed-lots preview and gold maths', () => {
  const p = localPreview({
    side: 'sell', entry: 2650, sl: 2655, tp: 2640, sizeBy: 'lots', lots: 0.1, riskPct: 1,
    maxRiskPct: 1, equity: 10000, leverage: 500, specs: gold,
  });
  assert.equal(p.ok, true);
  if (!p.ok) return;
  assert.equal(p.volume, 0.1);
  assert.equal(p.riskMoney, 50); // $5 move * $100/lot/unit * 0.1
  assert.equal(p.riskPct, 0.5);
  assert.equal(p.slPips, 50); // $5 = 50 gold pips
  assert.equal(p.pipValue, 1);
  assert.equal(p.margin, 53); // 0.1*100*2650/500
  assert.equal(p.rewardRisk, 2);
});

test('local preview refuses to invent numbers for bad geometry or missing data', () => {
  const base = { side: 'buy' as const, entry: 1.1, tp: null, sizeBy: 'risk' as const, lots: 0.01, riskPct: 1, maxRiskPct: 1, equity: 10000, leverage: 100, specs: eur };
  const wrong = localPreview({ ...base, sl: 1.105 });
  assert.equal(wrong.ok, false);
  if (!wrong.ok) assert.match(wrong.problem, /wrong side/);
  const tiny = localPreview({ ...base, sl: 1.0, equity: 100 }); // min lot risks $100 > 1% of 100
  assert.equal(tiny.ok, false);
  if (!tiny.ok) assert.match(tiny.problem, /minimum lot/);
  assert.equal(localPreview({ ...base, sl: null }).ok, false);
  assert.equal(localPreview({ ...base, sl: 1.095, equity: 0 }).ok, false);
  assert.equal(localPreview({ ...base, sl: 1.095, entry: NaN }).ok, false);
  assert.equal(localPreview({ ...base, sl: 1.095, specs: { ...eur, tick_value: 0 } }).ok, false);
  // unknown leverage: numbers still show, margin is honestly null
  const noLev = localPreview({ ...base, sl: 1.095, leverage: null });
  assert.equal(noLev.ok, true);
  if (noLev.ok) assert.equal(noLev.margin, null);
});

test('quote staleness mirrors the engine guards (warn >5s, stale >30s)', () => {
  const now = 1_000_000;
  assert.deepEqual(quoteStaleness(now - 1000, now), { ageMs: 1000, warn: false, stale: false });
  assert.equal(quoteStaleness(now - 6000, now).warn, true);
  assert.equal(quoteStaleness(now - 6000, now).stale, false);
  assert.equal(quoteStaleness(now - 31000, now).stale, true);
  // future timestamp (clock skew) is not stale, like the engine
  assert.deepEqual(quoteStaleness(now + 5000, now), { ageMs: 0, warn: false, stale: false });
  assert.equal(quoteStaleness(0, now).stale, true); // no quote time at all
});

test('reconciliation: server numbers replace local; material difference is flagged', () => {
  const p = localPreview({
    side: 'buy', entry: 1.1, sl: 1.095, tp: null, sizeBy: 'risk', lots: 0.01, riskPct: 1,
    maxRiskPct: 1, equity: 10000, leverage: 100, specs: eur,
  });
  assert.equal(p.ok, true);
  if (!p.ok) return;
  assert.equal(localVsServer(p, { volume: 0.2, risk_money: 100 }), 'match');
  assert.equal(localVsServer(p, { volume: 0.19, risk_money: 95 }), 'differs');
  assert.equal(localVsServer(p, { volume: 0, risk_money: 0 }), 'differs');
});

test('server preview debounce is short (UX-01: ~60ms, not 250ms)', () => {
  assert.ok(SERVER_PREVIEW_DEBOUNCE_MS <= 60 && SERVER_PREVIEW_DEBOUNCE_MS > 0);
});
