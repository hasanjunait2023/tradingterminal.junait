import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  OPTION_CAPS, OPTION_FIELD_DEFAULTS, OPTION_STORAGE_KEY, breakEven, breakEvenNote, bsPrice,
  defaultOptionPanelState, formatAxisPrice, formatMoney, formatPrice, layoutMarkerLabels,
  layoutPriceTicks, loadOptionState, loadOptionStateDetailed, maxProfitLoss,
  nextOptionLastValid, normCdf, optionClampNotes, optionDelta, optionInputFromFields,
  outcomeLabels, parseOptionField, pnlAt, pnlColor, pnlGrid, probabilityOfProfit,
  resolveOptionDraft, sanitizeOptionInput, saveOptionState, theoreticalPrice,
  type OptionInput, type OptionStorageLike,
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

describe('options P&L leftovers: premium > strike, field clear, storage guard', () => {
  const fakeStorage = (seed: Record<string, string> = {}) => {
    const map = new Map(Object.entries(seed));
    const storage: OptionStorageLike = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => { map.set(k, v); },
    };
    return { map, storage };
  };

  it('premium > strike (put): honest outcome labels, break-even note, finite grid', () => {
    const longPut = { ...base, strategy: 'long-put' as const, premium: 150 };
    const shortPut = { ...base, strategy: 'short-put' as const, premium: 150 };
    assert.equal(breakEven(longPut), -50);
    assert.match(breakEvenNote(longPut)!, /even at 0 this put loses/);
    assert.match(breakEvenNote(shortPut)!, /profits at every expiry price/);
    assert.equal(breakEvenNote(base), null);
    assert.match(breakEvenNote({ ...base, strategy: 'long-put', premium: 100 })!, /premium = strike/);
    // Best outcome is still a loss / worst still a profit: labels must say so.
    const lp = maxProfitLoss(longPut);
    assert.deepEqual(lp, { maxProfit: -5000, maxLoss: -15000 });
    assert.equal(outcomeLabels(lp.maxProfit, lp.maxLoss).profitLabel,
      'Best outcome (still a loss)');
    const sp = maxProfitLoss(shortPut);
    assert.deepEqual(sp, { maxProfit: 15000, maxLoss: 5000 });
    assert.equal(outcomeLabels(sp.maxProfit, sp.maxLoss).lossLabel,
      'Worst outcome (still a profit)');
    assert.deepEqual(outcomeLabels(null, -500),
      { profitLabel: 'Max profit', lossLabel: 'Max loss' });
    const g = pnlGrid(longPut);
    assert.ok(g.prices[0]! >= 0 && g.values.flat().every(Number.isFinite));
    assert.ok(g.max < 0, 'long put with premium > strike loses everywhere on the grid');
    assert.ok(pnlGrid(shortPut).min > 0, 'short put mirror profits everywhere');
  });

  it('extreme premium (call): axis ticks stay compact, distinct, non-overlapping', () => {
    const g = pnlGrid({ ...base, premium: 1e9 });
    const lo = g.prices[0]!;
    const hi = g.prices[g.prices.length - 1]!;
    assert.ok(Number.isFinite(hi) && hi > 1e9);
    const widthOf = (label: string) => label.length * 6;
    const ticks = layoutPriceTicks(lo, hi, 46, 546, widthOf, 2, 554);
    assert.ok(ticks.length >= 2);
    assert.equal(new Set(ticks.map((t) => t.label)).size, ticks.length, 'distinct labels');
    for (let k = 1; k < ticks.length; k++) {
      assert.ok(ticks[k]!.labelX >= ticks[k - 1]!.labelX + ticks[k - 1]!.width + 6,
        JSON.stringify(ticks));
    }
    for (const t of ticks) assert.ok(t.labelX >= 2 && t.labelX + t.width <= 554);
    assert.ok(ticks.every((t) => t.label.length <= 8), JSON.stringify(ticks.map((t) => t.label)));
    // Narrow plot: interior ticks dropped, endpoints kept, still no overlap.
    const narrow = layoutPriceTicks(70, 135, 46, 106, widthOf, 2, 114);
    assert.ok(narrow.length >= 2 && narrow.length < 5, JSON.stringify(narrow));
    for (let k = 1; k < narrow.length; k++) {
      assert.ok(narrow[k]!.labelX >= narrow[k - 1]!.labelX + narrow[k - 1]!.width + 6);
    }
  });

  it('tiny prices: tick labels carry enough decimals to stay distinct', () => {
    const g = pnlGrid({ ...base, spot: 0.0001, strike: 0.0001, premium: 0.00001 });
    const ticks = layoutPriceTicks(g.prices[0]!, g.prices[g.prices.length - 1]!,
      46, 546, (label) => label.length * 6, 2, 554);
    assert.equal(new Set(ticks.map((t) => t.label)).size, ticks.length, JSON.stringify(ticks));
    assert.ok(ticks.some((t) => t.label !== '0'));
    assert.equal(formatAxisPrice(0, 100), '0');
    assert.match(formatPrice(1.25e9), /B$/);
    assert.equal(formatPrice(0.000123), '0.000123');
    assert.equal(formatMoney(null), 'Unlimited');
    assert.match(formatMoney(2.5e9), /^\+2\.5B$/);
    assert.equal(formatMoney(-500), '-500');
  });

  it('marker labels fall back to short forms on a narrow plot', () => {
    const widthOf = (label: string) => label.length * 6;
    const labels = layoutMarkerLabels([
      { x: 50, label: 'Spot', shortLabel: 'S' },
      { x: 52, label: 'Strike', shortLabel: 'K' },
      { x: 90, label: 'Break-even', shortLabel: 'BE' },
    ], 46, 150, widthOf);
    assert.deepEqual(labels.map((g) => g.label), ['S=K', 'BE']);
    for (const g of labels) assert.ok(g.labelX >= 46 && g.labelX + g.width <= 150);
    assert.ok(labels[0]!.labelX + labels[0]!.width + 6 <= labels[1]!.labelX);
  });

  it('clearing a field keeps the last valid value (no zero collapse)', () => {
    for (const draft of ['', ' ', '-', '.', 'abc', '1e', '0x10', 'NaN', 'Infinity']) {
      const r = resolveOptionDraft('spot', draft, '100');
      assert.equal(r.valid, false, JSON.stringify(draft));
      assert.equal(r.value, 100);
      assert.equal(r.lastValid, '100');
    }
    // Zero/negative are invalid only where the domain forbids them.
    assert.equal(parseOptionField('spot', '0'), null);
    assert.equal(parseOptionField('strike', '-5'), null);
    assert.equal(parseOptionField('premium', '0'), 0);
    assert.equal(parseOptionField('days', '0'), 0);
    assert.equal(parseOptionField('iv', '0'), 0);
    assert.equal(parseOptionField('rate', '-1.5'), -1.5);
    assert.equal(parseOptionField('premium', '-1'), null);
    // A valid draft becomes the new last-valid; partial-typing '1.' is valid.
    assert.deepEqual(resolveOptionDraft('spot', '2650.5', '100'),
      { value: 2650.5, valid: true, lastValid: '2650.5' });
    assert.equal(resolveOptionDraft('spot', '1.', '100').valid, true);
    // Corrupt last-valid itself falls back to the field default.
    assert.equal(resolveOptionDraft('spot', '', 'garbage').value, 100);
    // Model input from last-valid fields is unaffected by an empty draft
    // because the draft never reaches it.
    const input = optionInputFromFields('long-call', { ...OPTION_FIELD_DEFAULTS, spot: '' });
    assert.equal(input.spot, 100);
  });

  it('storage: roundtrip, corrupt/version/bogus data fall back, never throws', () => {
    const { map, storage } = fakeStorage();
    const state = {
      strategy: 'short-put' as const,
      fields: { ...OPTION_FIELD_DEFAULTS, spot: '2650', premium: '12.5' },
    };
    assert.equal(saveOptionState(storage, state), true);
    assert.deepEqual(loadOptionState(storage), state);

    // Corrupt JSON and wrong version -> full defaults.
    map.set(OPTION_STORAGE_KEY, '{not json');
    assert.deepEqual(loadOptionState(storage), defaultOptionPanelState());
    map.set(OPTION_STORAGE_KEY, JSON.stringify({ v: 99, strategy: 'short-put', fields: state.fields }));
    assert.deepEqual(loadOptionState(storage), defaultOptionPanelState());
    map.set(OPTION_STORAGE_KEY, JSON.stringify('a string'));
    assert.deepEqual(loadOptionState(storage), defaultOptionPanelState());

    // Bogus strategy / corrupt fields default individually, valid ones kept.
    map.set(OPTION_STORAGE_KEY, JSON.stringify({
      v: 1, strategy: 'bogus',
      fields: { spot: '2650', strike: '', premium: 'abc', days: -3, iv: '45' },
    }));
    const loaded = loadOptionState(storage);
    assert.equal(loaded.strategy, 'long-call');
    assert.equal(loaded.fields.spot, '2650');
    assert.equal(loaded.fields.strike, OPTION_FIELD_DEFAULTS.strike);
    assert.equal(loaded.fields.premium, OPTION_FIELD_DEFAULTS.premium);
    assert.equal(loaded.fields.days, OPTION_FIELD_DEFAULTS.days);
    assert.equal(loaded.fields.iv, '45');

    // Throwing storage (privacy mode / quota) and missing storage.
    const throwing: OptionStorageLike = {
      getItem: () => { throw new Error('denied'); },
      setItem: () => { throw new Error('quota'); },
    };
    assert.deepEqual(loadOptionState(throwing), defaultOptionPanelState());
    assert.equal(saveOptionState(throwing, state), false);
    assert.deepEqual(loadOptionState(null), defaultOptionPanelState());
    assert.equal(saveOptionState(undefined, state), false);

    // An empty field can never be persisted (would resurrect the collapse).
    const clean = fakeStorage();
    saveOptionState(clean.storage,
      { strategy: 'long-call', fields: { ...OPTION_FIELD_DEFAULTS, spot: '' } });
    assert.equal(loadOptionState(clean.storage).fields.spot, OPTION_FIELD_DEFAULTS.spot);
  });

  it('storage: legacy per-field keys migrate, invalid legacy values default', () => {
    const { storage } = fakeStorage({
      'tt.options.strategy': 'long-put',
      'tt.options.spot': '180',
      'tt.options.strike': '',
      'tt.options.premium': '7',
    });
    const loaded = loadOptionState(storage);
    assert.equal(loaded.strategy, 'long-put');
    assert.equal(loaded.fields.spot, '180');
    assert.equal(loaded.fields.strike, OPTION_FIELD_DEFAULTS.strike);
    assert.equal(loaded.fields.premium, '7');
    const bogus = fakeStorage({ 'tt.options.strategy': 'yolo' });
    assert.equal(loadOptionState(bogus.storage).strategy, 'long-call');
  });
});

describe('options P&L review lows: recompute, clamp flag, corrupt blob, aria', () => {
  const fakeStorage = (seed: Record<string, string> = {}) => {
    const map = new Map(Object.entries(seed));
    const storage: OptionStorageLike = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => { map.set(k, v); },
    };
    return { map, storage };
  };

  it('invalid keystroke keeps last-valid identity (no grid recompute)', () => {
    const fields = { ...OPTION_FIELD_DEFAULTS };
    for (const draft of ['', '-', '.', 'abc', '1e', '0', '-5']) {
      assert.equal(nextOptionLastValid(fields, 'spot', draft), fields,
        `draft ${JSON.stringify(draft)} must not create a new last-valid object`);
    }
    // A valid draft that resolves to the same value also keeps identity.
    assert.equal(nextOptionLastValid(fields, 'spot', '100.0'), fields);
    const next = nextOptionLastValid(fields, 'spot', '2650');
    assert.notEqual(next, fields);
    assert.equal(next.spot, '2650');
    assert.equal(fields.spot, '100'); // original untouched
  });

  it('clamped/rounded typed values are flagged with typed -> used', () => {
    assert.deepEqual(optionClampNotes({ ...OPTION_FIELD_DEFAULTS }), []);
    const notes = optionClampNotes({
      ...OPTION_FIELD_DEFAULTS,
      days: '99999', iv: '9999', contracts: '2000', rate: '99',
      multiplier: '99999', spot: '2000000000',
    });
    const byKey = Object.fromEntries(notes.map((n) => [n.key, n]));
    assert.deepEqual(byKey.days, { key: 'days', label: 'Days to expiry', typed: 99999, used: 1825 });
    assert.equal(byKey.iv!.used, 500);
    assert.equal(byKey.contracts!.used, 1000);
    assert.equal(byKey.rate!.used, 25);
    assert.equal(byKey.multiplier!.used, 10000);
    assert.equal(byKey.spot!.used, 1e9);
    // Negative rate below the floor and contracts rounding diverge too.
    const low = optionClampNotes({ ...OPTION_FIELD_DEFAULTS, rate: '-9', contracts: '1.5' });
    assert.deepEqual(low.map((n) => [n.key, n.used]), [['contracts', 2], ['rate', -5]]);
    // In-range values (incl. zero premium/days/iv) are not flagged.
    assert.deepEqual(optionClampNotes({
      ...OPTION_FIELD_DEFAULTS, premium: '0', days: '0', iv: '0', rate: '-1.5',
    }), []);
  });

  it('load source distinguishes stored/legacy/default/corrupt', () => {
    const stored = fakeStorage();
    saveOptionState(stored.storage,
      { strategy: 'long-put', fields: { ...OPTION_FIELD_DEFAULTS } });
    assert.equal(loadOptionStateDetailed(stored.storage).source, 'stored');

    const legacy = fakeStorage({ 'tt.options.spot': '180' });
    const legacyResult = loadOptionStateDetailed(legacy.storage);
    assert.equal(legacyResult.source, 'legacy');
    assert.equal(legacyResult.state.fields.spot, '180');

    assert.equal(loadOptionStateDetailed(fakeStorage().storage).source, 'default');
    assert.equal(loadOptionStateDetailed(null).source, 'default');

    for (const blob of ['{not json', JSON.stringify({ v: 99 }), JSON.stringify('x'), '42']) {
      const corrupt = fakeStorage({ [OPTION_STORAGE_KEY]: blob });
      const result = loadOptionStateDetailed(corrupt.storage);
      assert.equal(result.source, 'corrupt', blob);
      assert.deepEqual(result.state, defaultOptionPanelState());
      // Loading alone never rewrites the corrupt blob.
      assert.equal(corrupt.map.get(OPTION_STORAGE_KEY), blob);
    }
  });

  it('panel: no mount save, aria-describedby wiring, clamp note (source guard)', async () => {
    const { readFileSync } = await import('node:fs');
    const tsx = readFileSync(new URL('../src/panels/OptionsPnl.tsx', import.meta.url), 'utf8');
    // Mount save skipped: effect compares against the loaded snapshot.
    assert.match(tsx, /lastSavedRef = useRef\(JSON\.stringify\(\{ strategy, fields: lastValid \}\)\)/);
    assert.match(tsx, /if \(json === lastSavedRef\.current\) return;/);
    // Invalid/clamped inputs describe themselves via the note elements.
    assert.match(tsx, /id="optpnl-invalid-note"/);
    assert.match(tsx, /id="optpnl-clamp-note"/);
    assert.match(tsx, /aria-describedby=\{describedBy\(key\)\}/);
    assert.match(tsx, /aria-describedby=\{describedBy\('spot'\)\}/);
    assert.match(tsx, /optionClampNotes\(lastValid\)/);
    assert.match(tsx, /nextOptionLastValid\(s\.lastValid, key, text\)/);
  });
});
