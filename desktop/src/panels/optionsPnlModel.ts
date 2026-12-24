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
export function layoutMarkerLabels<T extends { x: number; label: string; shortLabel?: string }>(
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
  // Narrow plot / extreme inputs (lines crushed to one edge): if the full
  // labels cannot fit side by side, fall back to the short forms (S / K / BE)
  // rather than letting them garble over each other.
  const available = Math.max(0, plotRight - plotLeft);
  const totalWidth = groups.reduce((sum, g) => sum + g.width, 0) + gapPx * Math.max(0, groups.length - 1);
  if (totalWidth > available && groups.some((g) => g.markers.some((m) => m.shortLabel))) {
    for (const g of groups) {
      g.label = g.markers.map((m) => m.shortLabel ?? m.label).join('=');
      g.width = widthOf(g.label);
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

/* ------------------------------------------------------------------ */
/* Field drafts: clearing a box must not collapse the panel.           */
/* The panel keeps the typed draft for display and a last-valid value  */
/* for the model; an empty/partial/invalid draft never reaches the     */
/* model (Number('') === 0 used to slam spot/strike to ~0).            */
/* ------------------------------------------------------------------ */

export type OptionFieldKey =
  | 'spot' | 'strike' | 'premium' | 'days' | 'iv' | 'contracts' | 'multiplier' | 'rate';

export const OPTION_FIELD_KEYS: OptionFieldKey[] = [
  'spot', 'strike', 'premium', 'days', 'iv', 'contracts', 'multiplier', 'rate',
];

export const OPTION_FIELD_DEFAULTS: Record<OptionFieldKey, string> = {
  spot: '100', strike: '100', premium: '5', days: '30',
  iv: '20', contracts: '1', multiplier: '100', rate: '0',
};

// Fields that must stay strictly positive vs merely non-negative. The rate
// may be negative (sanitize clamps it to -5..25).
const POSITIVE_FIELDS: ReadonlySet<OptionFieldKey> = new Set(['spot', 'strike', 'contracts', 'multiplier']);

/**
 * Parse one typed field. Returns null for empty, partial ('-', '.', '1e'),
 * non-numeric, non-finite, or out-of-domain text — the caller keeps the
 * last valid value instead of feeding 0/NaN to the model.
 */
export function parseOptionField(key: OptionFieldKey, text: unknown): number | null {
  if (typeof text !== 'string') return null;
  const t = text.trim();
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) return null;
  const v = Number(t);
  if (!Number.isFinite(v)) return null;
  if (POSITIVE_FIELDS.has(key) ? v <= 0 : key !== 'rate' && v < 0) return null;
  return v;
}

/**
 * Resolve a draft against its last valid value: a valid draft becomes the
 * new last-valid; an invalid one leaves the model on the previous value.
 */
export function resolveOptionDraft(
  key: OptionFieldKey, draft: string, lastValid: string,
): { value: number; valid: boolean; lastValid: string } {
  const parsed = parseOptionField(key, draft);
  if (parsed != null) return { value: parsed, valid: true, lastValid: String(parsed) };
  const fallback = parseOptionField(key, lastValid) ?? Number(OPTION_FIELD_DEFAULTS[key]);
  return { value: fallback, valid: false, lastValid: String(fallback) };
}

/**
 * Next last-valid fields for a typed draft. An invalid keystroke (or one
 * resolving to the same value) returns the SAME object, so the panel's
 * memoised model input / P&L grid / canvas do not recompute per keystroke
 * while a field is empty or partial.
 */
export function nextOptionLastValid(
  fields: Record<OptionFieldKey, string>, key: OptionFieldKey, draft: string,
): Record<OptionFieldKey, string> {
  const resolved = resolveOptionDraft(key, draft, fields[key]);
  return resolved.lastValid === fields[key]
    ? fields
    : { ...fields, [key]: resolved.lastValid };
}

/** Build the model input from last-valid field strings (defaults fill gaps). */
export function optionInputFromFields(
  strategy: OptionStrategy, fields: Record<OptionFieldKey, string>,
): OptionInput {
  const num = (key: OptionFieldKey) =>
    parseOptionField(key, fields[key]) ?? Number(OPTION_FIELD_DEFAULTS[key]);
  return sanitizeOptionInput({
    strategy, spot: num('spot'), strike: num('strike'), premium: num('premium'),
    daysToExpiry: num('days'), ivPct: num('iv'), contracts: num('contracts'),
    multiplier: num('multiplier'), ratePct: num('rate'),
  });
}

export const OPTION_FIELD_LABELS: Record<OptionFieldKey, string> = {
  spot: 'Underlying price', strike: 'Strike', premium: 'Premium',
  days: 'Days to expiry', iv: 'Implied volatility', contracts: 'Contracts',
  multiplier: 'Units per contract', rate: 'Risk-free rate',
};

export interface OptionClampNote {
  key: OptionFieldKey;
  label: string;
  /** What was typed (parsed). */
  typed: number;
  /** What the model actually uses after caps/rounding. */
  used: number;
}

/**
 * Fields whose typed value the model does NOT use verbatim (hard caps in
 * sanitizeOptionInput, contracts rounding). The panel flags these instead
 * of silently diverging from the number on screen.
 */
export function optionClampNotes(
  fields: Record<OptionFieldKey, string>,
): OptionClampNote[] {
  const input = optionInputFromFields('long-call', fields);
  const usedByKey: Record<OptionFieldKey, number> = {
    spot: input.spot, strike: input.strike, premium: input.premium,
    days: input.daysToExpiry, iv: input.ivPct, contracts: input.contracts,
    multiplier: input.multiplier, rate: input.ratePct,
  };
  const notes: OptionClampNote[] = [];
  for (const key of OPTION_FIELD_KEYS) {
    const typed = parseOptionField(key, fields[key]);
    if (typed != null && typed !== usedByKey[key]) {
      notes.push({ key, label: OPTION_FIELD_LABELS[key], typed, used: usedByKey[key] });
    }
  }
  return notes;
}

/* ------------------------------------------------------------------ */
/* Guarded persistence: localStorage can throw (privacy mode, quota,   */
/* disabled storage) and stored data can be corrupt or from an older   */
/* shape. Loading/saving never throws; anything unusable falls back    */
/* to defaults field by field.                                         */
/* ------------------------------------------------------------------ */

export interface OptionPanelState {
  strategy: OptionStrategy;
  fields: Record<OptionFieldKey, string>; // last-valid values only
}

export const OPTION_STORAGE_KEY = 'tt.options.v1';
const OPTION_STORAGE_VERSION = 1;
// Pre-versioning builds stored one key per field (tt.options.spot, ...).
const LEGACY_PREFIX = 'tt.options.';

export interface OptionStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function defaultOptionPanelState(): OptionPanelState {
  return { strategy: 'long-call', fields: { ...OPTION_FIELD_DEFAULTS } };
}

function validStrategy(v: unknown): OptionStrategy {
  return OPTION_STRATEGIES.some((s) => s.id === v) ? (v as OptionStrategy) : 'long-call';
}

function validFields(raw: unknown): Record<OptionFieldKey, string> {
  const out = { ...OPTION_FIELD_DEFAULTS };
  if (raw && typeof raw === 'object') {
    for (const key of OPTION_FIELD_KEYS) {
      const v = (raw as Record<string, unknown>)[key];
      const parsed = parseOptionField(key, v);
      if (parsed != null) out[key] = String(parsed);
    }
  }
  return out;
}

export type OptionLoadSource = 'stored' | 'legacy' | 'default' | 'corrupt';

export interface OptionLoadResult {
  state: OptionPanelState;
  /**
   * Where the state came from. 'corrupt' = a stored blob existed but was
   * unusable (bad JSON, wrong version, wrong shape): the caller must not
   * overwrite it with defaults on mount, or recoverable data is destroyed
   * before the user changes anything.
   */
  source: OptionLoadSource;
}

export function loadOptionStateDetailed(
  storage: OptionStorageLike | null | undefined,
): OptionLoadResult {
  if (!storage) return { state: defaultOptionPanelState(), source: 'default' };
  const safeGet = (key: string): string | null => {
    try { return storage.getItem(key); } catch { return null; }
  };
  const raw = safeGet(OPTION_STORAGE_KEY);
  if (raw != null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object'
        && (parsed as { v?: unknown }).v === OPTION_STORAGE_VERSION) {
        const p = parsed as { strategy?: unknown; fields?: unknown };
        return {
          state: { strategy: validStrategy(p.strategy), fields: validFields(p.fields) },
          source: 'stored',
        };
      }
    } catch { /* corrupt blob: defaults below, blob left untouched */ }
    return { state: defaultOptionPanelState(), source: 'corrupt' };
  }
  // No versioned blob yet: migrate the legacy per-field keys if present.
  const legacyStrategy = safeGet(`${LEGACY_PREFIX}strategy`);
  const legacyFields: Record<string, unknown> = {};
  let anyLegacy = legacyStrategy != null;
  for (const key of OPTION_FIELD_KEYS) {
    legacyFields[key] = safeGet(`${LEGACY_PREFIX}${key}`);
    if (legacyFields[key] != null) anyLegacy = true;
  }
  return {
    state: { strategy: validStrategy(legacyStrategy), fields: validFields(legacyFields) },
    source: anyLegacy ? 'legacy' : 'default',
  };
}

export function loadOptionState(storage: OptionStorageLike | null | undefined): OptionPanelState {
  return loadOptionStateDetailed(storage).state;
}

/** Persist last-valid state. Returns false (never throws) if storage fails. */
export function saveOptionState(
  storage: OptionStorageLike | null | undefined, state: OptionPanelState,
): boolean {
  if (!storage) return false;
  try {
    // Re-validate on the way out so an empty/corrupt draft can never be
    // persisted and resurrect a collapsed panel on the next load.
    const clean: OptionPanelState = {
      strategy: validStrategy(state.strategy), fields: validFields(state.fields),
    };
    storage.setItem(OPTION_STORAGE_KEY,
      JSON.stringify({ v: OPTION_STORAGE_VERSION, ...clean }));
    return true;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Axis / value formatting for extreme inputs (premium > strike, huge  */
/* or tiny prices): labels stay distinct, compact and non-overlapping. */
/* ------------------------------------------------------------------ */

/** Compact price for facts/footnotes: 1.25B, 0.000123, 105 — never a wall of digits. */
export function formatPrice(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (value === 0) return '0';
  if (Math.abs(value) >= 1e6) {
    return new Intl.NumberFormat(undefined,
      { notation: 'compact', maximumFractionDigits: 3 }).format(value);
  }
  return new Intl.NumberFormat(undefined,
    { maximumSignificantDigits: 6 }).format(value);
}

/**
 * Axis tick label: decimal places follow the tick spacing so neighbouring
 * ticks never print identically (tiny prices), and huge prices go compact
 * so five ticks cannot overlap (premium >> strike stretches the axis).
 */
export function formatAxisPrice(value: number, span: number): string {
  if (!Number.isFinite(value)) return '—';
  if (value === 0) return '0';
  if (Math.abs(value) >= 1e6) {
    return new Intl.NumberFormat(undefined,
      { notation: 'compact', maximumFractionDigits: 2 }).format(value);
  }
  const step = Math.abs(span) / 4;
  const decimals = step > 0
    ? Math.min(8, Math.max(0, Math.ceil(-Math.log10(step)) + 1))
    : 2;
  return value.toLocaleString(undefined,
    { minimumFractionDigits: 0, maximumFractionDigits: decimals });
}

export interface PriceTick { price: number; x: number; label: string; labelX: number; width: number }

/**
 * Lay out price-axis ticks: labels are centred on their tick, clamped inside
 * [boundsLeft, boundsRight], de-duplicated, and interior ticks are dropped
 * (endpoints kept where possible) rather than allowed to overlap.
 */
export function layoutPriceTicks(
  lo: number, hi: number, plotLeft: number, plotRight: number,
  widthOf: (label: string) => number,
  boundsLeft = plotLeft, boundsRight = plotRight, count = 5, gapPx = 6,
): PriceTick[] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo || count < 2) return [];
  const candidates: PriceTick[] = [];
  for (let k = 0; k < count; k++) {
    const price = lo + (hi - lo) * k / (count - 1);
    const x = plotLeft + (plotRight - plotLeft) * k / (count - 1);
    const label = formatAxisPrice(price, hi - lo);
    const width = widthOf(label);
    const labelX = clamp(x - width / 2, boundsLeft, Math.max(boundsLeft, boundsRight - width));
    if (!candidates.some((c) => c.label === label)) {
      candidates.push({ price, x, label, labelX, width });
    }
  }
  if (candidates.length <= 2) return candidates;
  const first = candidates[0]!;
  const last = candidates[candidates.length - 1]!;
  const kept: PriceTick[] = [first];
  for (const tick of candidates.slice(1, -1)) {
    const prev = kept[kept.length - 1]!;
    // Keep an interior tick only if it clears the previous label and still
    // leaves room for the final (hi) label.
    if (tick.labelX >= prev.labelX + prev.width + gapPx
      && tick.labelX + tick.width + gapPx <= last.labelX) kept.push(tick);
  }
  if (last.labelX >= kept[kept.length - 1]!.labelX + kept[kept.length - 1]!.width + gapPx) {
    kept.push(last);
  } else if (last.labelX >= first.labelX + first.width + gapPx) {
    while (kept.length > 1
      && last.labelX < kept[kept.length - 1]!.labelX + kept[kept.length - 1]!.width + gapPx) kept.pop();
    kept.push(last);
  }
  return kept;
}

/** Signed money for facts/hover; compact at extremes, 'Unlimited' for null. */
export function formatMoney(value: number | null): string {
  if (value == null) return 'Unlimited';
  if (!Number.isFinite(value)) return '—';
  const sign = value > 0 ? '+' : '';
  if (Math.abs(value) >= 1e7) {
    return sign + new Intl.NumberFormat(undefined,
      { notation: 'compact', maximumFractionDigits: 2 }).format(value);
  }
  return sign + value.toLocaleString(undefined, { maximumFractionDigits: 2 });
}

/**
 * Honest fact labels when premium > strike flips the usual signs: a long
 * put's best outcome can still be a loss, a short put's worst still a profit.
 */
export function outcomeLabels(
  maxProfit: number | null, maxLoss: number | null,
): { profitLabel: string; lossLabel: string } {
  return {
    profitLabel: maxProfit != null && maxProfit < 0
      ? 'Best outcome (still a loss)' : 'Max profit',
    lossLabel: maxLoss != null && maxLoss > 0
      ? 'Worst outcome (still a profit)' : 'Max loss',
  };
}

/**
 * Break-even explanation when there is no positive break-even price
 * (put with premium >= strike); null when a normal break-even exists.
 */
export function breakEvenNote(input: OptionInput): string | null {
  const i = sanitizeOptionInput(input);
  const be = breakEven(i);
  if (be > 0) return null;
  if (be === 0) return '0 (premium = strike)';
  return isLong(i.strategy)
    ? 'none (premium ≥ strike — even at 0 this put loses)'
    : 'none needed (premium ≥ strike — this put profits at every expiry price)';
}
