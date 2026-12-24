// Built-in strategy templates: counts and ids, every new classic carries an explicit stop exit
// and no lookahead, rule templates stay inside the engine condition language, and the new
// classics compile and run in PineTS (the same engine the chart uses) on synthetic bars.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PineTS } from 'pinets';
import { PINE_TEMPLATES, RULE_TEMPLATES } from '../src/lib/pineLibrary.ts';
import { CLASSIC_STRATEGIES } from '../src/lib/pineStrategies.ts';

const NEW_IDS = ['ichimoku-cloud', 'ema-pullback', 'opening-range', 'obv-breakout',
  'bb-keltner-squeeze', 'vwap-reversion', 'cci-reversion', 'rsi2-reversion',
  'chaikin-oscillator', 'elder-impulse', 'envelopes', 'hull-cross',
  'williams-r', 'stoch-rsi', 'aroon-cross', 'adx-di-cross'];

test('template counts and unique ids (PARITY.md / STATUS.md quote these)', () => {
  const strategies = PINE_TEMPLATES.filter((t) => t.kind === 'strategy');
  const indicators = PINE_TEMPLATES.filter((t) => t.kind === 'indicator');
  assert.equal(CLASSIC_STRATEGIES.length, 34);
  assert.equal(strategies.length, 42);
  assert.equal(indicators.length, 3); // + LuxAlgo Sessions (Boss 2026-12-24)
  assert.equal(PINE_TEMPLATES.length, 45);
  assert.equal(new Set(PINE_TEMPLATES.map((t) => t.id)).size, PINE_TEMPLATES.length);
  for (const id of NEW_IDS) assert.ok(strategies.some((t) => t.id === id), `missing ${id}`);
});

test('every strategy sizes by risk and enters; new classics have a stop exit and no lookahead', () => {
  for (const t of PINE_TEMPLATES.filter((x) => x.kind === 'strategy')) {
    assert.match(t.source, /^\/\/@version=5\nstrategy\(/, t.id);
    assert.match(t.source, /riskPct = input\.float\(1\.0/, t.id);
    assert.match(t.source, /strategy\.entry\(/, t.id);
    assert.doesNotMatch(t.source, /alert\(/, t.id);  // templates never arm alerts
  }
  for (const id of NEW_IDS) {
    const t = PINE_TEMPLATES.find((x) => x.id === id)!;
    assert.match(t.source, /strategy\.exit\("[LS] x", "[LS]", stop=/, `${id} needs an explicit stop exit`);
    assert.doesNotMatch(t.source, /lookahead_on|request\.security/, `${id} must not look ahead`);
    assert.match(t.source, /qty=qtyFor\(/, `${id} sizes from the stop distance`);
  }
});

// Mirrors engine/tt_engine/conditions.py (indicators, ops, sessions) and backtest.py StrategySpec
// stop/target kinds; engine/tests/test_strategy_templates.py runs the same templates for real.
const INDS = new Set(['sma', 'ema', 'wma', 'rma', 'rsi', 'atr', 'cci', 'roc', 'stdev', 'highest',
  'lowest', 'macd', 'bb', 'stoch', 'supertrend', 'vwap', 'donchian']);
const OPS = new Set(['>', '<', '>=', '<=', 'crosses_above', 'crosses_below', 'crosses']);
const SESSIONS = new Set(['Sydney', 'Tokyo', 'London', 'New York']);

function checkCondition(cond: any, path: string): void {
  assert.ok(cond && typeof cond === 'object', path);
  if (cond.all || cond.any) {
    for (const c of cond.all ?? cond.any) checkCondition(c, path);
    return;
  }
  if (cond.not) return checkCondition(cond.not, path);
  if (cond.session) {
    assert.ok(SESSIONS.has(cond.session), `${path}: session ${cond.session}`);
    return;
  }
  if (cond.hours) return;
  assert.ok(OPS.has(cond.op), `${path}: op ${cond.op}`);
  for (const side of [cond.left, cond.right]) {
    const spec = side?.of ?? side;
    if (spec?.ind) assert.ok(INDS.has(spec.ind), `${path}: indicator ${spec.ind}`);
  }
}

test('rule templates stay inside the engine condition language', () => {
  const names = Object.keys(RULE_TEMPLATES);
  assert.equal(names.length, 9);
  for (const [name, raw] of Object.entries(RULE_TEMPLATES)) {
    const spec = raw as any;
    assert.ok(spec.long || spec.short, name);
    for (const key of ['long', 'short', 'exit_long', 'exit_short']) {
      if (spec[key]) checkCondition(spec[key], `${name}.${key}`);
    }
    const stopKinds = ['atr', 'points', 'pct', 'swing'].filter((k) => spec.stop?.[k] != null);
    assert.equal(stopKinds.length, 1, `${name}: exactly one stop kind`);
    assert.ok(spec.risk_pct > 0 && spec.risk_pct <= 1, `${name}: template risk stays at or under 1%`);
  }
});

// The older templates already compile+run in tests-ui/ui_reference.mjs (browser); here the newer
// classics get the same proof in the unit suite without adding ~30 s of PineTS transpiles.
test('every new classic compiles and runs in PineTS on synthetic bars', async () => {
  const bars: any[] = [];
  let p = 100;
  const t0 = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 400; i++) {
    const o = p;
    p = p * (1 + Math.sin(i / 17) * 0.004 + ((i * 37) % 11 - 5) * 0.0006);
    bars.push({
      openTime: t0 + i * 3_600_000, closeTime: t0 + (i + 1) * 3_600_000,
      open: o, high: Math.max(o, p) * 1.002, low: Math.min(o, p) * 0.998, close: p,
      volume: 1000 + ((i * 53) % 500),
    });
  }
  for (const id of NEW_IDS) {
    const t = PINE_TEMPLATES.find((x) => x.id === id)!;
    const ctx: any = await new PineTS(bars, 'EURUSD', '60').run(t.source);
    assert.ok(ctx?.strategy, `${id}: strategy context`);
  }
});
