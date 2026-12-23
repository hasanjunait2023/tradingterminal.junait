import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OPTION_CAPS, breakEven, bsPrice, layoutMarkerLabels, maxProfitLoss, normCdf, optionDelta, pnlAt,
  pnlColor, pnlGrid, probabilityOfProfit, sanitizeOptionInput, theoreticalPrice,
  type OptionInput,
} from '../src/panels/optionsPnlModel.ts';

const base: OptionInput = {
  strategy: 'long-call', spot: 100, strike: 100, premium: 5,
  daysToExpiry: 30, ivPct: 20, contracts: 1, multiplier: 100, ratePct: 0,
};
const near = (a: number, b: number, tol = 1e-3) => assert.ok(Math.abs(a - b) <= tol, `${a} !~= ${b}`);

describe('options P&L model (theoretical, manual inputs)', () => {
  it('normCdf known values', () => {
    near(normCdf(0), 0.5, 1e-6);
    near(normCdf(1), 0.8413447, 1e-6);
    near(normCdf(-1.96), 0.0249979, 1e-6);
  });

  it('Black-Scholes matches the textbook Hull example', () => {
    // S=K=100, T=1y, r=5%, sigma=20% -> call 10.4506, put 5.5735
    near(bsPrice('long-call', 100, 100, 1, 0.05, 0.2), 10.4506, 1e-3);
    near(bsPrice('long-put', 100, 100, 1, 0.05, 0.2), 5.5735, 1e-3);
  });

  it('put-call parity: C - P = S - K e^-rT across strikes/vols', () => {
    for (const [s, k, t, r, v] of [[100, 100, 1, 0.05, 0.2], [120, 90, 0.25, 0.02, 0.45], [80, 110, 2, 0, 0.15], [2650, 2600, 30 / 365, 0.04, 0.18]] as const) {
      const c = bsPrice('long-call', s, k, t, r, v);
      const p = bsPrice('long-put', s, k, t, r, v);
      near(c - p, s - k * Math.exp(-r * t), 1e-6);
    }
  });

  it('expiry collapses to intrinsic; zero vol to discounted forward intrinsic', () => {
    assert.equal(bsPrice('long-call', 110, 100, 0, 0.05, 0.2), 10);
    assert.equal(bsPrice('long-call', 90, 100, 0, 0.05, 0.2), 0);
    assert.equal(bsPrice('long-put', 90, 100, 0, 0.05, 0.2), 10);
    near(bsPrice('long-call', 100, 100, 1, 0.05, 0), 100 - 100 * Math.exp(-0.05), 1e-9);
    near(bsPrice('long-put', 100, 100, 1, 0.05, 0), 0, 1e-9);
  });

  it('break-even and max profit/loss for all four strategies', () => {
    assert.equal(breakEven(base), 105);
    assert.equal(breakEven({ ...base, strategy: 'long-put' }), 95);
    assert.deepEqual(maxProfitLoss(base), { maxProfit: null, maxLoss: -500 });
    assert.deepEqual(maxProfitLoss({ ...base, strategy: 'short-call' }), { maxProfit: 500, maxLoss: null });
    assert.deepEqual(maxProfitLoss({ ...base, strategy: 'long-put' }), { maxProfit: 9500, maxLoss: -500 });
    assert.deepEqual(maxProfitLoss({ ...base, strategy: 'short-put' }), { maxProfit: 500, maxLoss: -9500 });
    // contracts x multiplier scale
    assert.deepEqual(maxProfitLoss({ ...base, contracts: 3, multiplier: 10 }), { maxProfit: null, maxLoss: -150 });
  });

  it('expiry payoff: zero at break-even, premium lost far OTM, linear ITM', () => {
    near(pnlAt(base, 105, 0), 0, 1e-9);
    near(pnlAt(base, 80, 0), -500, 1e-9);
    near(pnlAt(base, 120, 0), 1500, 1e-9);
    near(pnlAt({ ...base, strategy: 'short-call' }, 120, 0), -1500, 1e-9);
    near(pnlAt({ ...base, strategy: 'long-put' }, 95, 0), 0, 1e-9);
    near(pnlAt({ ...base, strategy: 'long-put' }, 0, 0), 9500, 1e-9);
    near(pnlAt({ ...base, strategy: 'short-put' }, 0, 0), -9500, 1e-9);
  });

  it('before expiry the model keeps time value (long call worth more than intrinsic)', () => {
    const v = theoreticalPrice(base);
    assert.ok(v > 0 && v < 10, String(v)); // ATM 30d 20% IV ~ 2.3
    assert.ok(pnlAt(base, 100, 30) > pnlAt(base, 100, 0));
    // theta: same spot, fewer days left -> long option loses value
    assert.ok(pnlAt(base, 100, 30) > pnlAt(base, 100, 7));
    assert.ok(pnlAt(base, 100, 7) > pnlAt(base, 100, 0));
    // short is the mirror
    near(pnlAt({ ...base, strategy: 'short-call' }, 100, 30), -pnlAt(base, 100, 30), 1e-9);
  });

  it('probability of profit: long/short complement, direction sanity, degenerate cases', () => {
    const lc = probabilityOfProfit(base);
    assert.ok(lc > 0.1 && lc < 0.5, String(lc)); // BE 105 is +5% in 30d at 20% IV (~19%)
    near(lc + probabilityOfProfit({ ...base, strategy: 'short-call' }), 1, 1e-9);
    near(probabilityOfProfit({ ...base, strategy: 'long-put' })
      + probabilityOfProfit({ ...base, strategy: 'short-put' }), 1, 1e-9);
    // deep ITM long call (BE far below spot) -> near-certain profit
    assert.ok(probabilityOfProfit({ ...base, spot: 200 }) > 0.99);
    // premium above strike: long put can never profit, short put always does
    assert.equal(probabilityOfProfit({ ...base, strategy: 'long-put', premium: 150 }), 0);
    assert.equal(probabilityOfProfit({ ...base, strategy: 'short-put', premium: 150 }), 1);
    // expiry day: deterministic
    assert.equal(probabilityOfProfit({ ...base, daysToExpiry: 0, spot: 110 }), 1);
    assert.equal(probabilityOfProfit({ ...base, daysToExpiry: 0, spot: 90 }), 0);
  });

  it('delta sign/range per strategy', () => {
    const d = optionDelta(base);
    assert.ok(d > 0.4 && d < 0.65, String(d));
    assert.ok(optionDelta({ ...base, strategy: 'long-put' }) < 0);
    assert.ok(optionDelta({ ...base, strategy: 'short-call' }) < 0);
    assert.ok(optionDelta({ ...base, strategy: 'short-put' }) > 0);
    near(optionDelta(base) - optionDelta({ ...base, strategy: 'long-put' }), 1, 1e-9);
  });

  it('zero-vol / expiry delta follows the price kink (discounted strike), ATM = 0.5', () => {
    // Review case: spot 99 < K 100, but K*e^(-25%*5y) ~= 28.65, so the zero-vol
    // call price is spot - 28.65 and its delta is 1, not 0; the put is worth 0.
    const zv = { ...base, spot: 99, strike: 100, ratePct: 25, daysToExpiry: 1825, ivPct: 0 };
    near(optionDelta(zv), 1, 1e-9);
    near(optionDelta({ ...zv, strategy: 'long-put' }), 0, 1e-9);
    near(optionDelta({ ...zv, strategy: 'short-call' }), -1, 1e-9);
    // Consistent with bsPrice slope around spot 99.
    const slope = (bsPrice('long-call', 99.01, 100, 5, 0.25, 0)
      - bsPrice('long-call', 98.99, 100, 5, 0.25, 0)) / 0.02;
    near(slope, 1, 1e-9);
    // Exactly at the discounted kink: symmetric convention.
    const kink = 100 * Math.exp(-0.25 * 5);
    near(optionDelta({ ...zv, spot: kink }), 0.5, 1e-9);
    near(optionDelta({ ...zv, spot: kink, strategy: 'long-put' }), -0.5, 1e-9);
    // At expiry the kink is the strike itself: ATM call 0.5, ATM put -0.5.
    near(optionDelta({ ...base, daysToExpiry: 0 }), 0.5, 1e-9);
    near(optionDelta({ ...base, daysToExpiry: 0, strategy: 'long-put' }), -0.5, 1e-9);
    near(optionDelta({ ...base, daysToExpiry: 0, strategy: 'short-call' }), -0.5, 1e-9);
    near(optionDelta({ ...base, daysToExpiry: 0, spot: 110 }), 1, 1e-9);
    near(optionDelta({ ...base, daysToExpiry: 0, spot: 90 }), 0, 1e-9);
    near(optionDelta({ ...base, daysToExpiry: 0, spot: 90, strategy: 'long-put' }), -1, 1e-9);
  });

  it('marker labels merge when lines coincide and never overlap', () => {
    const widthOf = (label: string) => label.length * 6;
    // Default spot = strike = 100: one merged label, break-even shifted clear.
    const merged = layoutMarkerLabels([
      { x: 200, label: 'Spot' }, { x: 200, label: 'Strike' }, { x: 260, label: 'Break-even' },
    ], 46, 600, widthOf);
    assert.equal(merged.length, 2);
    assert.equal(merged[0]!.label, 'Spot = Strike');
    assert.ok(merged[0]!.labelX + merged[0]!.width + 6 <= merged[1]!.labelX,
      JSON.stringify(merged));
    // Near but not coincident: separate labels, pushed apart.
    const nearLabels = layoutMarkerLabels([
      { x: 200, label: 'Spot' }, { x: 215, label: 'Strike' },
    ], 46, 600, widthOf);
    assert.equal(nearLabels.length, 2);
    assert.ok(nearLabels[0]!.labelX + nearLabels[0]!.width + 6 <= nearLabels[1]!.labelX);
    // At the right edge labels stay inside the plot.
    const edge = layoutMarkerLabels([
      { x: 590, label: 'Strike' }, { x: 598, label: 'Break-even' },
    ], 46, 600, widthOf);
    for (const g of edge) assert.ok(g.labelX >= 46 && g.labelX + g.width <= 600, JSON.stringify(g));
    assert.ok(edge[0]!.labelX + edge[0]!.width + 6 <= edge[1]!.labelX);
  });

  it('grid is bounded, spans spot/strike/BE, expiry row is the payoff', () => {
    const g = pnlGrid(base, { priceSteps: 9999, timeSteps: 9999 });
    assert.equal(g.prices.length, OPTION_CAPS.maxPriceSteps);
    assert.equal(g.daysRemaining.length, OPTION_CAPS.maxTimeSteps);
    assert.equal(g.values.length, OPTION_CAPS.maxTimeSteps);
    assert.ok(g.values.every((row) => row.length === OPTION_CAPS.maxPriceSteps));
    assert.ok(g.prices[0]! < 100 && g.prices[g.prices.length - 1]! > 105);
    assert.equal(g.daysRemaining[0], 30);
    assert.equal(g.daysRemaining[g.daysRemaining.length - 1], 0);
    const lastRow = g.values[g.values.length - 1]!;
    g.prices.forEach((p, k) => near(lastRow[k]!, pnlAt(base, p, 0), 1e-9));
    assert.ok(g.min >= -500 - 1e-9, String(g.min)); // long call cannot lose more than premium
    assert.ok(g.max > 0);
    const small = pnlGrid(base);
    assert.equal(small.prices.length, 61);
    assert.equal(small.daysRemaining.length, 25);
    // Hoisted sanitize: every cell identical to the per-call pnlAt path.
    small.daysRemaining.forEach((days, r) => small.prices.forEach((p, c) =>
      near(small.values[r]![c]!, pnlAt(base, p, days), 1e-9)));
  });

  it('sanitize clamps typed garbage into the safe domain', () => {
    const s = sanitizeOptionInput({
      strategy: 'bogus' as never, spot: NaN, strike: -5, premium: -1,
      daysToExpiry: 99999, ivPct: 9999, contracts: 0, multiplier: 0, ratePct: 999,
    });
    assert.equal(s.strategy, 'long-call');
    assert.ok(s.spot > 0 && s.strike > 0 && s.premium === 0);
    assert.equal(s.daysToExpiry, OPTION_CAPS.maxDays);
    assert.equal(s.ivPct, OPTION_CAPS.maxIvPct);
    assert.equal(s.contracts, 1);
    assert.ok(s.multiplier > 0);
    assert.equal(s.ratePct, 25);
  });

  it('heatmap colour: green profit, red loss, neutral zero', () => {
    assert.match(pnlColor(100, 100), /^rgba\(38,166,90,/);
    assert.match(pnlColor(-100, 100), /^rgba\(214,48,49,/);
    assert.match(pnlColor(0, 100), /^rgba\(128,128,128,/);
    // bigger magnitude -> stronger alpha
    const alpha = (c: string) => Number(c.match(/,([\d.]+)\)$/)![1]);
    assert.ok(alpha(pnlColor(100, 100)) > alpha(pnlColor(10, 100)));
  });
});
