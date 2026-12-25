// Price-vs-oscillator divergence (ATAS-style candidate, clean-room): confirmed price
// pivots compared against CVD and/or RSI at those same pivots. Bullish = price makes a
// lower low while the oscillator makes a higher low; bearish = price higher high,
// oscillator lower high.
//
// Causality: a pivot at bar k is only known `right` bars later, so an event's marker is
// emitted only once bar k+right exists and the table states that confirmation lag.
// Nothing here repaints a signal into the past as if it were known at the pivot bar.
//
// OI honesty: chart bars carry no open-interest field and no OI series is wired into
// indicator bars, so the OI leg is labelled unavailable and never estimated from volume.
// Regular divergence only (no hidden divergence).
//
// CVD honesty: chart bars carry no aggressor (bid/ask) split, so CVD here is always the
// tick-rule estimate (same split as tt.cvd). On crypto the volume is real traded volume
// but the buy/sell split is still estimated; on FX/gold the volume itself is tick volume,
// so the CVD leg is unavailable unless the user explicitly enables the labelled proxy.
// Real-trade CVD lives in the order-flow panel and is not wired into indicator bars.
import { closes, pivots, rsi, type Bar, type Num } from './math.ts';
import { bool, C, num, str, type Marker, type Seg, type Spec } from './spec.ts';
import { tickRuleSplit } from './stats.ts';
import { isCryptoSymbol } from './pravex.ts';

export interface DivergenceEvent {
  kind: 'bullish' | 'bearish';
  source: string;
  /** first (earlier) price-pivot bar index */
  from: number;
  /** second price-pivot bar index */
  to: number;
  /** bar index at which the second pivot is confirmed (to + right); known only from here */
  confirmed: number;
  priceFrom: number;
  priceTo: number;
  oscFrom: number;
  oscTo: number;
}

export interface DivergenceOpts {
  left: number;
  right: number;
  maxGap: number;
  /** only report events whose second pivot is within the last `lookback` bars */
  lookback: number;
  /** optional per-bar segment id (e.g. CVD anchor period); pairs crossing a segment
   *  boundary are skipped — oscillator values from different resets are not comparable */
  segments?: readonly number[];
}

const clampInt = (v: number, lo: number, hi: number, dflt: number) =>
  Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : dflt;

/**
 * Divergence events between price pivots and an oscillator series aligned to the bars.
 * Bounded: pivot wings clamp to 1..20, pivot gap to 5..300 bars, lookback to 100..2000.
 * Insufficient data (too few bars, null/non-finite oscillator at a pivot, unconfirmed
 * pivot at the right edge) yields no event for that pair — never a fabricated value.
 */
export function findDivergences(
  bars: readonly Bar[], osc: readonly Num[], source: string, opts: DivergenceOpts,
): DivergenceEvent[] {
  const left = clampInt(opts.left, 1, 20, 5);
  const right = clampInt(opts.right, 1, 20, 5);
  const maxGap = clampInt(opts.maxGap, 5, 300, 60);
  const lookback = clampInt(opts.lookback, 100, 2000, 500);
  const n = bars.length;
  if (n < left + right + 3 || osc.length !== n) return [];
  const earliest = n - lookback;
  const out: DivergenceEvent[] = [];
  const scan = (high: boolean) => {
    const prices = bars.map((b) => (high ? b.high : b.low));
    if (prices.some((p) => !Number.isFinite(p))) return;
    const piv = pivots(prices, left, right, high);
    for (let j = 1; j < piv.length; j++) {
      const a = piv[j - 1]!, z = piv[j]!;
      if (z < earliest || z - a > maxGap || z - a < 3) continue;
      if (opts.segments && opts.segments[a] !== opts.segments[z]) continue;
      const oa = osc[a], oz = osc[z];
      if (oa == null || oz == null || !Number.isFinite(oa) || !Number.isFinite(oz)) continue;
      const pa = prices[a]!, pz = prices[z]!;
      const bearish = high && pz > pa && oz < oa;
      const bullish = !high && pz < pa && oz > oa;
      if (!bearish && !bullish) continue;
      out.push({
        kind: bullish ? 'bullish' : 'bearish', source, from: a, to: z, confirmed: z + right,
        priceFrom: pa, priceTo: pz, oscFrom: oa, oscTo: oz,
      });
    }
  };
  scan(true);
  scan(false);
  return out.sort((x, y) => x.to - y.to || x.from - y.from);
}

const DAY = 86_400_000;

/**
 * Tick-rule CVD estimate with the same anchor resets as tt.cvd (D/W/M/Never).
 * Null where a bar has no usable volume, and all-null when no bar carries volume at
 * all — a flat zero line would pretend a measured CVD exists where none does.
 */
/** Anchor-period id per bar (all 0 for 'Never'); CVD resets where the id changes. */
export function cvdAnchorSegments(bars: readonly Bar[], anchor: string): number[] {
  const key = (t: number) => {
    const d = new Date(t);
    return anchor === 'Never' ? 0
      : anchor === 'M' ? d.getUTCFullYear() * 12 + d.getUTCMonth()
      : anchor === 'W' ? Math.floor((Math.floor(t / DAY) + 3) / 7)
      : Math.floor(t / DAY);
  };
  return bars.map((b) => key(b.time));
}

export function cvdEstimateValues(bars: readonly Bar[], anchor: string): Num[] {
  const usable = bars.map((b) => b.volume != null && Number.isFinite(b.volume) && b.volume > 0);
  if (!usable.some(Boolean)) return bars.map(() => null);
  const split = tickRuleSplit(bars);
  const seg = cvdAnchorSegments(bars, anchor);
  let run = 0;
  return bars.map((b, k) => {
    if (k > 0 && seg[k] !== seg[k - 1]) run = 0;
    if (!usable[k]) return null; // gap stays a gap; the running total resumes after it
    run += split[k]!.up - split[k]!.down;
    return Number.isFinite(run) ? run : null;
  });
}

export const priceFlowDivergence: Spec = {
  type: 'tt.price-flow-divergence', title: 'Price vs CVD/OI/RSI Divergence', short: 'Divergence',
  overlay: true, multi: true,
  inputs: [
    { key: 'mode', title: 'Oscillator', type: 'string', defval: 'CVD+RSI', options: ['CVD+RSI', 'CVD', 'RSI', 'OI'] },
    { key: 'rsiLength', title: 'RSI length', type: 'int', defval: 14, min: 2, max: 100 },
    { key: 'anchor', title: 'CVD reset', type: 'string', defval: 'D', options: ['D', 'W', 'M', 'Never'] }, // default matches tt.cvd
    { key: 'left', title: 'Pivot left bars', type: 'int', defval: 5, min: 1, max: 20 },
    { key: 'right', title: 'Pivot right bars (= confirmation lag)', type: 'int', defval: 5, min: 1, max: 20 },
    { key: 'maxGap', title: 'Max bars between pivots', type: 'int', defval: 60, min: 5, max: 300 },
    { key: 'lookback', title: 'Lookback bars', type: 'int', defval: 500, min: 100, max: 2000 },
    { key: 'proxyCvd', title: 'Allow tick-volume proxy CVD (FX/gold, estimate)', type: 'bool', defval: false },
  ],
  compute: (b, i, env) => {
    const mode = str(i.mode, 'CVD+RSI');
    const right = clampInt(num(i.right, 5), 1, 20, 5);
    const opts: DivergenceOpts = {
      left: num(i.left, 5), right, maxGap: num(i.maxGap, 60), lookback: num(i.lookback, 500),
    };
    const crypto = isCryptoSymbol(env.symbol);
    const proxy = bool(i.proxyCvd, false);
    const wantCvd = mode === 'CVD+RSI' || mode === 'CVD';
    const cvdAllowed = wantCvd && (crypto || proxy);
    const cvdLabel = !wantCvd ? 'off'
      : crypto ? 'tick-rule estimate (no aggressor split in chart bars)'
      : proxy ? 'tick-volume proxy estimate (FX/gold)'
      : 'unavailable on FX/gold (enable proxy to estimate)';

    const events: DivergenceEvent[] = [];
    if (cvdAllowed) {
      const anchor = str(i.anchor, 'D');
      events.push(...findDivergences(b, cvdEstimateValues(b, anchor), 'CVD',
        { ...opts, segments: cvdAnchorSegments(b, anchor) }));
    }
    // OI leg: no open-interest in chart bars — labelled unavailable below, never estimated.
    if (mode === 'CVD+RSI' || mode === 'RSI') {
      events.push(...findDivergences(b, rsi(closes(b), clampInt(num(i.rsiLength, 14), 2, 100, 14)), 'RSI', opts));
    }
    events.sort((x, y) => x.to - y.to || x.from - y.from);

    const markers: Marker[] = events.map((e) => ({
      index: e.to,
      position: e.kind === 'bullish' ? 'belowBar' : 'aboveBar',
      shape: e.kind === 'bullish' ? 'arrowUp' : 'arrowDown',
      color: e.kind === 'bullish' ? C.green : C.red,
      // lag cue on the marker itself: +N = confirmed N bars after this pivot bar
      text: `${e.kind === 'bullish' ? 'Bull' : 'Bear'} ${e.source} +${right}`,
    }));
    const segs: Seg[] = events.map((e) => ({
      x1: e.from, y1: e.priceFrom, x2: e.to, y2: e.priceTo,
      color: e.kind === 'bullish' ? C.green : C.red, style: 'dashed',
    }));
    return {
      markers, segs,
      table: {
        position: 'top_right',
        rows: [
          ['Divergence', mode],
          ['CVD source', cvdLabel],
          ['OI source', 'unavailable (no open interest in chart bars)'],
          ['Pivot lag', `confirmed ${right} bars after pivot`],
          ['Events', `${events.length}`],
        ],
      },
    };
  },
};

export const DIVERGENCE_SPECS: Spec[] = [priceFlowDivergence];
