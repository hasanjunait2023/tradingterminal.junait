// Options P&L drawing — theoretical model only (TradingView-style hypothetical
// long/short call/put, 2026-12-24 cycle). Clean-room Black–Scholes: European,
// no dividends, constant IV/rate. There is NO options data feed in this terminal
// and NO order path from here — every input is typed by hand and every number is
// a model estimate, never a broker quote or a linked position.

export type OptionStrategy = 'long-call' | 'short-call' | 'long-put' | 'short-put';
export const OPTION_STRATEGIES: { id: OptionStrategy; label: string }[] = [
  { id: 'long-call', label: 'Long call' },
  { id: 'short-call', label: 'Short call' },
  { id: 'long-put', label: 'Long put' },
  { id: 'short-put', label: 'Short put' },
];

export interface OptionInput {
  strategy: OptionStrategy;
  /** Underlying price now (manual). */
  spot: number;
  strike: number;
  /** Entry premium per share/unit, paid (long) or received (short). */
  premium: number;
  daysToExpiry: number;
  /** Implied volatility, percent per year (e.g. 20 = 20%). */
  ivPct: number;
  contracts: number;
  /** Units per contract (100 for standard equity options, 1 for per-unit). */
  multiplier: number;
  /** Risk-free rate, percent per year. */
  ratePct: number;
}

// Hard caps: the grid is recomputed on input change only, but it must stay
// bounded no matter what is typed (Boss no-lag rule).
export const OPTION_CAPS = {
  maxDays: 1825, // 5 years
  maxIvPct: 500,
  maxContracts: 1000,
  maxMultiplier: 10000,
  maxPriceSteps: 81,
  maxTimeSteps: 41,
} as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const finite = (v: number, fallback: number) => (Number.isFinite(v) ? v : fallback);

/** Clamp raw (possibly typed) values into the model's safe domain. */
export function sanitizeOptionInput(raw: OptionInput): OptionInput {
  return {
    strategy: OPTION_STRATEGIES.some((s) => s.id === raw.strategy) ? raw.strategy : 'long-call',
    spot: clamp(finite(raw.spot, 100), 0.0001, 1e9),
    strike: clamp(finite(raw.strike, 100), 0.0001, 1e9),
    premium: clamp(finite(raw.premium, 0), 0, 1e9),
    daysToExpiry: clamp(finite(raw.daysToExpiry, 30), 0, OPTION_CAPS.maxDays),
    ivPct: clamp(finite(raw.ivPct, 20), 0, OPTION_CAPS.maxIvPct),
    contracts: Math.round(clamp(finite(raw.contracts, 1), 1, OPTION_CAPS.maxContracts)),
    multiplier: clamp(finite(raw.multiplier, 100), 0.0001, OPTION_CAPS.maxMultiplier),
    ratePct: clamp(finite(raw.ratePct, 0), -5, 25),
  };
}

export const isCall = (s: OptionStrategy) => s.endsWith('call');
export const isLong = (s: OptionStrategy) => s.startsWith('long');

/** Standard normal CDF (Abramowitz–Stegun 7.1.26 via erf approximation). */
export function normCdf(x: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const poly = t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const tail = Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI) * poly;
  return x >= 0 ? 1 - tail : tail;
}

export function intrinsicValue(strategy: OptionStrategy, spot: number, strike: number): number {
  return isCall(strategy) ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0);
}

/**
 * Black–Scholes theoretical price per unit. T in years, sigma/rate as decimals.
 * At expiry (or zero vol) it collapses to the discounted forward intrinsic.
 */
export function bsPrice(strategy: OptionStrategy, spot: number, strike: number, years: number, rate: number, sigma: number): number {
  if (years <= 0) return intrinsicValue(strategy, spot, strike);
  const disc = Math.exp(-rate * years);
  if (sigma <= 0) {
    return isCall(strategy) ? Math.max(spot - strike * disc, 0) : Math.max(strike * disc - spot, 0);
  }
  const vol = sigma * Math.sqrt(years);
  const d1 = (Math.log(spot / strike) + (rate + sigma * sigma / 2) * years) / vol;
  const d2 = d1 - vol;
  return isCall(strategy)
    ? spot * normCdf(d1) - strike * disc * normCdf(d2)
    : strike * disc * normCdf(-d2) - spot * normCdf(-d1);
}

/** Theoretical price of the entered contract at the entered spot/IV. */
export function theoreticalPrice(input: OptionInput): number {
  const i = sanitizeOptionInput(input);
  return bsPrice(i.strategy, i.spot, i.strike, i.daysToExpiry / 365, i.ratePct / 100, i.ivPct / 100);
}

/** Position delta per unit of underlying (signed by long/short), model estimate. */
export function optionDelta(input: OptionInput): number {
  const i = sanitizeOptionInput(input);
  const years = i.daysToExpiry / 365;
  const sigma = i.ivPct / 100;
  let d: number;
  if (years <= 0 || sigma <= 0) {
    // Degenerate delta must match bsPrice: at expiry the kink is at the strike;
    // with zero vol before expiry the price is the discounted forward intrinsic,
    // so the kink sits at K*e^(-rT), not K. Exactly at the kink use the
    // symmetric 0.5 / -0.5 convention.
    const kink = years <= 0 ? i.strike : i.strike * Math.exp(-(i.ratePct / 100) * years);
    if (i.spot === kink) d = isCall(i.strategy) ? 0.5 : -0.5;
    else if (isCall(i.strategy)) d = i.spot > kink ? 1 : 0;
    else d = i.spot < kink ? -1 : 0;
  } else {
    const d1 = (Math.log(i.spot / i.strike) + (i.ratePct / 100 + sigma * sigma / 2) * years) / (sigma * Math.sqrt(years));
    d = isCall(i.strategy) ? normCdf(d1) : normCdf(d1) - 1;
  }
  return (isLong(i.strategy) ? 1 : -1) * d;
}

/** Total P&L of the hypothetical position if the underlying is at `spotAt`
 *  with `daysRemaining` left (0 = expiry payoff). Model estimate. */
export function pnlAt(input: OptionInput, spotAt: number, daysRemaining: number): number {
  return pnlAtSanitized(sanitizeOptionInput(input), spotAt, daysRemaining);
}

/** pnlAt for an already-sanitized input (the grid calls this per cell, so it
 *  must not re-sanitize; sanitize is idempotent, results are identical). */
function pnlAtSanitized(i: OptionInput, spotAt: number, daysRemaining: number): number {
  const spot = clamp(finite(spotAt, i.spot), 0, 1e12);
  const days = clamp(finite(daysRemaining, 0), 0, OPTION_CAPS.maxDays);
  const value = bsPrice(i.strategy, spot, i.strike, days / 365, i.ratePct / 100, i.ivPct / 100);
  const perUnit = isLong(i.strategy) ? value - i.premium : i.premium - value;
  return perUnit * i.contracts * i.multiplier;
}

/** Expiry break-even underlying price. May be <= 0 for a put whose premium
 *  exceeds the strike (then no expiry price profits a long put). */
export function breakEven(input: OptionInput): number {
  const i = sanitizeOptionInput(input);
  return isCall(i.strategy) ? i.strike + i.premium : i.strike - i.premium;
}

/** Best/worst expiry P&L for the whole position; null = unlimited. */
export function maxProfitLoss(input: OptionInput): { maxProfit: number | null; maxLoss: number | null } {
  const i = sanitizeOptionInput(input);
  const scale = i.contracts * i.multiplier;
  switch (i.strategy) {
    case 'long-call': return { maxProfit: null, maxLoss: -i.premium * scale };
    case 'short-call': return { maxProfit: i.premium * scale, maxLoss: null };
    case 'long-put': return { maxProfit: (i.strike - i.premium) * scale, maxLoss: -i.premium * scale };
    case 'short-put': return { maxProfit: i.premium * scale, maxLoss: -(i.strike - i.premium) * scale };
  }
}

/**
 * Entry probability of profit at expiry, risk-neutral lognormal approximation
 * (drift = rate, vol = entered IV). A model estimate, not a forecast.
 */
export function probabilityOfProfit(input: OptionInput): number {
  const i = sanitizeOptionInput(input);
  const be = breakEven(i);
  const profitAbove = i.strategy === 'long-call' || i.strategy === 'short-put';
  if (be <= 0) return profitAbove ? 1 : 0; // underlying cannot go below zero
  const years = i.daysToExpiry / 365;
  const sigma = i.ivPct / 100;
  if (years <= 0 || sigma <= 0) {
    const forward = i.spot * Math.exp((i.ratePct / 100) * years);
    return (profitAbove ? forward > be : forward < be) ? 1 : 0;
  }
  const d = (Math.log(i.spot / be) + (i.ratePct / 100 - sigma * sigma / 2) * years) / (sigma * Math.sqrt(years));
  return profitAbove ? normCdf(d) : normCdf(-d);
}

export interface PnlGrid {
  prices: number[]; // ascending underlying prices (columns)
  daysRemaining: number[]; // descending, entry day first, 0 (expiry) last (rows)
  values: number[][]; // values[row][col] = total P&L
  min: number;
  max: number;
}

/**
 * Bounded P&L heatmap grid: underlying price × days remaining. The price axis
 * always spans spot, strike and break-even (when positive), widened by
 * `rangePct` of the widest anchor. Steps are clamped to OPTION_CAPS.
 */
export function pnlGrid(input: OptionInput, opts: { priceSteps?: number; timeSteps?: number; rangePct?: number } = {}): PnlGrid {
  const i = sanitizeOptionInput(input);
  const priceSteps = Math.round(clamp(finite(opts.priceSteps ?? 61, 61), 3, OPTION_CAPS.maxPriceSteps));
  const timeSteps = Math.round(clamp(finite(opts.timeSteps ?? 25, 25), 2, OPTION_CAPS.maxTimeSteps));
  const rangePct = clamp(finite(opts.rangePct ?? 30, 30), 1, 200) / 100;
  const be = breakEven(i);
  const anchors = [i.spot, i.strike, ...(be > 0 ? [be] : [])];
  const loAnchor = Math.min(...anchors);
  const hiAnchor = Math.max(...anchors);
  const pad = Math.max(hiAnchor * rangePct, (hiAnchor - loAnchor) * 0.25, hiAnchor * 0.01);
  const lo = Math.max(0, loAnchor - pad);
  const hi = hiAnchor + pad;
  const prices = Array.from({ length: priceSteps }, (_, k) => lo + (hi - lo) * (k / (priceSteps - 1)));
  const daysRemaining = Array.from({ length: timeSteps }, (_, k) =>
    i.daysToExpiry * (1 - k / (timeSteps - 1)));
  let min = Infinity;
  let max = -Infinity;
  const values = daysRemaining.map((days) => prices.map((price) => {
    const v = pnlAtSanitized(i, price, days);
    if (v < min) min = v;
    if (v > max) max = v;
    return v;
  }));
  return { prices, daysRemaining, values, min, max };
}

export interface MarkerLabel<T> {
  /** The marker(s) sharing this label (more than one when lines coincide). */
  markers: T[];
  x: number; // line position, px
  label: string;
  labelX: number; // left edge of the label text, px
  width: number;
}

/**
 * Place vertical-marker labels (Spot / Strike / Break-even) without garbling:
 * markers whose lines fall within `mergePx` share one merged label
 * ("Spot = Strike" at the default spot = strike), and remaining labels are
 * shifted right (then left at the plot edge) so none overlap. Pure layout —
 * the caller supplies text widths (canvas measureText in the panel).
 */
export function layoutMarkerLabels<T extends { x: number; label: string }>(
  markers: T[], plotLeft: number, plotRight: number,
  widthOf: (label: string) => number, mergePx = 4, gapPx = 6,
): MarkerLabel<T>[] {
  const sorted = [...markers].sort((a, b) => a.x - b.x);
  const groups: MarkerLabel<T>[] = [];
  for (const m of sorted) {
    const last = groups[groups.length - 1];
    if (last && m.x - last.x <= mergePx) {
      last.markers.push(m);
      last.label = last.markers.map((g) => g.label).join(' = ');
      last.width = widthOf(last.label);
    } else {
      groups.push({ markers: [m], x: m.x, label: m.label, labelX: m.x + 3, width: widthOf(m.label) });
    }
  }
  for (const g of groups) g.labelX = clamp(g.x + 3, plotLeft, Math.max(plotLeft, plotRight - g.width));
  for (let k = 1; k < groups.length; k++) {
    const prev = groups[k - 1]!;
    const g = groups[k]!;
    if (g.labelX < prev.labelX + prev.width + gapPx) g.labelX = prev.labelX + prev.width + gapPx;
  }
  for (let k = groups.length - 1; k >= 0; k--) {
    const g = groups[k]!;
    const limit = k === groups.length - 1 ? plotRight : groups[k + 1]!.labelX - gapPx;
    if (g.labelX + g.width > limit) g.labelX = Math.max(plotLeft, limit - g.width);
  }
  return groups;
}

/** Heatmap cell colour: green profit / red loss, alpha by sqrt of share of max. */
export function pnlColor(value: number, maxAbs: number): string {
  if (!Number.isFinite(value) || value === 0 || maxAbs <= 0) return 'rgba(128,128,128,0.12)';
  const alpha = 0.12 + 0.78 * Math.sqrt(Math.min(1, Math.abs(value) / maxAbs));
  return value > 0 ? `rgba(38,166,90,${alpha.toFixed(3)})` : `rgba(214,48,49,${alpha.toFixed(3)})`;
}
