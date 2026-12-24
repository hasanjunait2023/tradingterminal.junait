// Tables and statistics (Performance, Seasonality, Technical Ratings), Moon Phases, basket breadth
// (Advance/Decline, Cumulative Volume Index) and tick-rule volume split (Up/Down Volume, Volume Delta, CVD).
import { C, str, type Marker, type Spec } from './spec.ts';
import { cci, closes, ema, highest, highs, lowest, lows, rsi, sma, type Bar, type Num } from './math.ts';

const DAY = 86_400_000;

/** Close at or before time t (bars sorted ascending). */
function closeAt(b: readonly Bar[], t: number): number | null {
  let lo = 0, hi = b.length - 1, ans = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m]!.time <= t) { ans = m; lo = m + 1; } else hi = m - 1; }
  return ans < 0 ? null : b[ans]!.close;
}
const pct = (a: number | null, z: number) => (a == null || a === 0 ? null : ((z - a) / a) * 100);
const fmt = (v: number | null) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`);
const tone = (v: number | null) => (v == null ? null : v >= 0 ? 'rgba(8,153,129,0.35)' : 'rgba(242,54,69,0.35)');

export function performance(b: readonly Bar[]) {
  if (!b.length) return [] as Array<[string, number | null]>;
  const last = b[b.length - 1]!;
  const year = new Date(last.time).getUTCFullYear();
  const spans: Array<[string, number]> = [['1W', 7], ['1M', 30], ['3M', 91], ['6M', 182], ['1Y', 365]];
  const out: Array<[string, number | null]> = spans.map(([k, d]) => [k, pct(closeAt(b, last.time - d * DAY), last.close)]);
  out.splice(4, 0, ['YTD', pct(closeAt(b, Date.UTC(year, 0, 1) - 1), last.close)]);
  return out;
}

export const performanceTable: Spec = {
  type: 'tt.performance', title: 'Performance', overlay: true,
  inputs: [],
  series: (_i, c) => [{ symbol: c.symbol, timeframe: '1D' }],
  compute: (b, _i, env) => {
    const d = Object.values(env.series)[0] ?? b;
    const rows = performance(d);
    return { table: { position: 'top_right', rows: [rows.map((r) => r[0]), rows.map((r) => fmt(r[1]))], colors: [rows.map(() => null), rows.map((r) => tone(r[1]))] } };
  },
};

/** Average return per calendar month over all complete months in the data. */
export function seasonality(b: readonly Bar[]) {
  const by: number[][] = Array.from({ length: 12 }, () => []);
  let i = 0;
  while (i < b.length) {
    const d = new Date(b[i]!.time);
    const y = d.getUTCFullYear(), m = d.getUTCMonth();
    let j = i;
    while (j + 1 < b.length) { const e = new Date(b[j + 1]!.time); if (e.getUTCFullYear() !== y || e.getUTCMonth() !== m) break; j++; }
    const prevClose = i > 0 ? b[i - 1]!.close : b[i]!.open;
    const complete = j + 1 < b.length; // the current month is not complete
    if (complete && prevClose) by[m]!.push(((b[j]!.close - prevClose) / prevClose) * 100);
    i = j + 1;
  }
  return by.map((xs) => ({ avg: xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null, up: xs.filter((x) => x > 0).length, n: xs.length }));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const seasonalityTable: Spec = {
  type: 'tt.seasonality', title: 'Seasonality', overlay: true,
  inputs: [],
  series: (_i, c) => [{ symbol: c.symbol, timeframe: '1D' }],
  compute: (b, _i, env) => {
    const s = seasonality(Object.values(env.series)[0] ?? b);
    return {
      table: {
        position: 'bottom_right',
        rows: [['Month', 'Avg', 'Up years'], ...s.map((x, m) => [MONTHS[m]!, fmt(x.avg), `${x.up}/${x.n}`])],
        colors: [[null, null, null], ...s.map((x) => [null, tone(x.avg), null])],
      },
    };
  },
};

/** TradingView-style Technical Ratings: MA votes and oscillator votes in [-1, 1]. */
export function technicalRating(b: readonly Bar[]) {
  const c = closes(b);
  const mas = [10, 20, 30, 50, 100, 200].flatMap((n) => [sma(c, n), ema(c, n)]);
  const r = rsi(c, 14), cc = cci(c, 20);
  const k = (() => { const hh = highest(highs(b), 14), ll = lowest(lows(b), 14); return c.map((v, i) => (hh[i] == null || hh[i] === ll[i] ? null : (100 * (v - ll[i]!)) / (hh[i]! - ll[i]!))); })();
  const m12 = ema(c, 12), m26 = ema(c, 26);
  const macd = m12.map((v, i) => (v == null || m26[i] == null ? null : v - m26[i]!));
  const sig = ema(macd, 9);
  const out = { ma: [] as Num[], osc: [] as Num[], all: [] as Num[] };
  for (let i = 0; i < b.length; i++) {
    const mv: number[] = [];
    for (const s of mas) { const m = s[i]; if (m != null) mv.push(c[i]! > m ? 1 : c[i]! < m ? -1 : 0); }
    const ov: number[] = [];
    if (r[i] != null && r[i - 1] != null) ov.push(r[i]! < 30 && r[i]! > r[i - 1]! ? 1 : r[i]! > 70 && r[i]! < r[i - 1]! ? -1 : 0);
    if (cc[i] != null && cc[i - 1] != null) ov.push(cc[i]! < -100 && cc[i]! > cc[i - 1]! ? 1 : cc[i]! > 100 && cc[i]! < cc[i - 1]! ? -1 : 0);
    if (k[i] != null) ov.push(k[i]! < 20 ? 1 : k[i]! > 80 ? -1 : 0);
    if (macd[i] != null && sig[i] != null) ov.push(macd[i]! > sig[i]! ? 1 : macd[i]! < sig[i]! ? -1 : 0);
    const mr = mv.length ? mv.reduce((s, x) => s + x, 0) / mv.length : null;
    const orr = ov.length ? ov.reduce((s, x) => s + x, 0) / ov.length : null;
    out.ma.push(mr); out.osc.push(orr);
    out.all.push(mr == null || orr == null ? null : (mr + orr) / 2);
  }
  return out;
}

export const ratingText = (v: number | null) => (v == null ? '—' : v > 0.5 ? 'Strong Buy' : v > 0.1 ? 'Buy' : v >= -0.1 ? 'Neutral' : v >= -0.5 ? 'Sell' : 'Strong Sell');

export const technicalRatings: Spec = {
  type: 'tt.technical-ratings', title: 'Technical Ratings', short: 'Ratings', overlay: false,
  inputs: [{ key: 'which', title: 'Rating', type: 'string', defval: 'All', options: ['All', 'MAs', 'Oscillators'] }],
  compute: (b, i) => {
    const t = technicalRating(b);
    const w = str(i.which, 'All');
    const v = w === 'MAs' ? t.ma : w === 'Oscillators' ? t.osc : t.all;
    const last = v[v.length - 1] ?? null;
    return {
      plots: [{ title: 'Rating', values: v, color: C.blue, kind: 'columns', colors: v.map((x) => (x == null ? null : x > 0.1 ? C.green : x < -0.1 ? C.red : C.gray)) }],
      levels: [{ price: 0.5, style: 'dashed' }, { price: 0 }, { price: -0.5, style: 'dashed' }],
      table: { position: 'top_right', rows: [[ratingText(last)]], colors: [[tone(last)]] },
    };
  },
};

/** New and full moons between two times (Meeus mean-phase approximation, about ±1 hour). */
export function moonPhases(fromMs: number, toMs: number): Array<{ time: number; full: boolean }> {
  const synodic = 29.530588853 * DAY;
  const knownNew = Date.UTC(2000, 0, 6, 18, 14); // new moon 2000-01-06 18:14 UTC
  const out: Array<{ time: number; full: boolean }> = [];
  let n = Math.floor((fromMs - knownNew) / synodic) - 1;
  for (;; n++) {
    const nm = knownNew + n * synodic;
    const fm = nm + synodic / 2;
    if (nm > toMs) break;
    if (nm >= fromMs) out.push({ time: nm, full: false });
    if (fm >= fromMs && fm <= toMs) out.push({ time: fm, full: true });
  }
  return out.sort((a, z) => a.time - z.time);
}

export const moonPhasesSpec: Spec = {
  type: 'tt.moon-phases', title: 'Moon Phases', overlay: true,
  inputs: [],
  compute: (b) => {
    if (b.length < 2) return {};
    const markers: Marker[] = [];
    for (const p of moonPhases(b[0]!.time, b[b.length - 1]!.time + DAY)) {
      // first bar at or after the phase time
      let lo = 0, hi = b.length - 1, at = -1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m]!.time >= p.time) { at = m; hi = m - 1; } else lo = m + 1; }
      if (at >= 0) markers.push({ index: at, position: p.full ? 'aboveBar' : 'belowBar', shape: 'circle', color: p.full ? '#ffeb3b' : '#90a4ae', text: p.full ? '○ Full' : '● New' });
    }
    return { markers };
  },
};

const BASKET = 'EURUSD,GBPUSD,USDJPY,AUDUSD,USDCAD,USDCHF,NZDUSD,XAUUSD';
const basketOf = (v: unknown) => String(v || BASKET).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 20);

/** Align basket series to the chart's bar times: per chart bar, each symbol's bar change sign and volume.
 *  One time->index map per series (built once), so alignment is O(bars * symbols) map hits instead of a
 *  binary search per bar per symbol. A symbol with no bar at that time (holiday, gap) is simply absent
 *  from that bar's count; unchanged symbols are counted separately and join neither side.
 *  `upVolN`/`dnVolN` are the same volumes normalised by each symbol's own mean bar volume, so a
 *  high-tick-volume symbol (XAUUSD beside the FX majors) cannot swamp the basket sum.
 *  Junk bars never poison the sums: a non-finite close makes the symbol absent for that bar (not
 *  "unchanged"), and a missing/non-finite/negative volume contributes 0 — one NaN volume used to
 *  turn the cumulative CVI NaN for every later bar. */
export function basketMoves(b: readonly Bar[], series: Bar[][]) {
  const indexed = series.map((s) => {
    let volSum = 0, volN = 0;
    for (const x of s) if (Number.isFinite(x.volume) && x.volume! > 0) { volSum += x.volume!; volN++; }
    return { s, at: new Map(s.map((x, i) => [x.time, i])), meanVol: volN ? volSum / volN : 0 };
  });
  return b.map((x) => {
    let adv = 0, dec = 0, unch = 0, upVol = 0, dnVol = 0, upVolN = 0, dnVolN = 0;
    for (const { s, at, meanVol } of indexed) {
      const i = at.get(x.time);
      if (i == null || i <= 0) continue;
      const d = s[i]!.close - s[i - 1]!.close;
      if (!Number.isFinite(d)) continue;
      const raw = s[i]!.volume;
      const vol = Number.isFinite(raw) && raw! > 0 ? raw! : 0;
      const volN = meanVol > 0 ? vol / meanVol : 0;
      if (d > 0) { adv++; upVol += vol; upVolN += volN; }
      else if (d < 0) { dec++; dnVol += vol; dnVolN += volN; }
      else unch++;
    }
    return { adv, dec, unch, upVol, dnVol, upVolN, dnVolN };
  });
}

/**
 * Cumulative Volume Index over a basket: cumulative (advancing volume − declining volume),
 * TradingView's breadth formula with the basket standing in for the exchange (FX/crypto have
 * no exchange breadth — same basis as the A/D rows). `Normalised` sums each symbol's volume
 * relative to its own mean, so basket members weigh comparably despite different tick-volume
 * scales. Null until the first bar that actually contributes volume: a flat 0 before any data
 * (or with volume-less bars only) would read as a real, balanced CVI.
 */
export function cumulativeVolumeIndexValues(b: readonly Bar[], series: Bar[][], mode: string): Num[] {
  const norm = mode === 'Normalised';
  let run = 0, started = false;
  return basketMoves(b, series).map((m) => {
    const up = norm ? m.upVolN : m.upVol, dn = norm ? m.dnVolN : m.dnVol;
    if (!started && up + dn <= 0) return null;
    started = true;
    run += up - dn;
    return run;
  });
}

const basketInputs = [{ key: 'basket', title: 'Symbols (comma separated)', type: 'string' as const, defval: BASKET }];

export const advanceDecline: Spec = {
  type: 'tt.advance-decline', title: 'Advance/Decline Ratio (basket)', short: 'A/D', overlay: false,
  inputs: [...basketInputs, { key: 'mode', title: 'Mode', type: 'string', defval: 'Ratio', options: ['Ratio', 'Line', 'Bars'] }],
  series: (i, c) => basketOf(i.basket).map((symbol) => ({ symbol, timeframe: c.timeframe })),
  compute: (b, i, env) => {
    const mv = basketMoves(b, Object.values(env.series));
    const mode = str(i.mode, 'Ratio');
    let line = 0;
    const v: Num[] = mv.map((m) => {
      if (m.adv + m.dec === 0) return mode === 'Line' ? line : null;
      if (mode === 'Line') { line += m.adv - m.dec; return line; }
      if (mode === 'Bars') return m.adv - m.dec;
      return m.dec === 0 ? null : m.adv / m.dec; // no decliners: the ratio is undefined, not a spike to `adv`
    });
    return { plots: [{ title: 'A/D', values: v, color: C.blue, kind: mode === 'Bars' ? 'columns' : 'line', colors: mode === 'Bars' ? v.map((x) => (x == null ? null : x >= 0 ? C.green : C.red)) : undefined }], levels: [{ price: mode === 'Ratio' ? 1 : 0, style: 'dashed' }] };
  },
};

export const cumulativeVolumeIndex: Spec = {
  type: 'tt.cumulative-volume-index', title: 'Cumulative Volume Index (basket)', short: 'CVI', overlay: false,
  inputs: [...basketInputs, { key: 'mode', title: 'Volume', type: 'string', defval: 'Raw', options: ['Raw', 'Normalised'] }],
  series: (i, c) => basketOf(i.basket).map((symbol) => ({ symbol, timeframe: c.timeframe })),
  compute: (b, i, env) => ({
    plots: [{ title: 'CVI', values: cumulativeVolumeIndexValues(b, Object.values(env.series), str(i.mode, 'Raw')), color: C.blue }],
    levels: [{ price: 0, style: 'dashed' }],
  }),
};

/**
 * Buy/sell split by the tick rule on bar data: a bar's volume counts as buying when it closes above
 * its open (or above the previous close on a doji), as selling when below. Without real trades this
 * is an estimate; the order-flow module uses real trades where the venue publishes them.
 */
export function tickRuleSplit(b: readonly Bar[]) {
  return b.map((x, i) => {
    const v = x.volume ?? 0;
    const ref = x.close !== x.open ? x.open : i > 0 ? b[i - 1]!.close : x.open;
    const dir = x.close > ref ? 1 : x.close < ref ? -1 : 0;
    return { up: dir > 0 ? v : dir === 0 ? v / 2 : 0, down: dir < 0 ? v : dir === 0 ? v / 2 : 0 };
  });
}

export const upDownVolume: Spec = {
  type: 'tt.up-down-volume', title: 'Up/Down Volume', short: 'U/D Vol', overlay: false,
  inputs: [],
  compute: (b) => {
    const s = tickRuleSplit(b);
    const d = s.map((x) => x.up - x.down);
    return {
      plots: [
        { title: 'Up volume', values: s.map((x) => x.up), color: C.green, kind: 'columns' },
        { title: 'Down volume', values: s.map((x) => -x.down), color: C.red, kind: 'columns' },
        { title: 'Delta', values: d, color: C.white },
      ],
    };
  },
};

export const volumeDelta: Spec = {
  type: 'tt.volume-delta', title: 'Volume Delta (estimate)', short: 'Vol Δ', overlay: false,
  inputs: [],
  compute: (b) => {
    const d = tickRuleSplit(b).map((x) => x.up - x.down);
    return { plots: [{ title: 'Delta', values: d, color: C.green, kind: 'columns', colors: d.map((x) => (x >= 0 ? C.green : C.red)) }], levels: [{ price: 0 }] };
  },
};

export const cumulativeVolumeDelta: Spec = {
  type: 'tt.cvd', title: 'Cumulative Volume Delta (estimate)', short: 'CVD', overlay: false,
  inputs: [{ key: 'anchor', title: 'Reset', type: 'string', defval: 'D', options: ['D', 'W', 'M', 'Never'] }],
  compute: (b, i) => {
    const s = tickRuleSplit(b);
    const a = str(i.anchor, 'D');
    const key = (t: number) => { const d = new Date(t); return a === 'Never' ? 0 : a === 'M' ? d.getUTCFullYear() * 12 + d.getUTCMonth() : a === 'W' ? Math.floor((Math.floor(t / DAY) + 3) / 7) : Math.floor(t / DAY); };
    let run = 0;
    const v = b.map((x, k) => { if (k > 0 && key(x.time) !== key(b[k - 1]!.time)) run = 0; run += s[k]!.up - s[k]!.down; return run; });
    return { plots: [{ title: 'CVD', values: v, color: C.teal, kind: 'area' }], levels: [{ price: 0 }] };
  },
};

export const STAT_SPECS: Spec[] = [performanceTable, seasonalityTable, technicalRatings, moonPhasesSpec, advanceDecline, cumulativeVolumeIndex, upDownVolume, volumeDelta, cumulativeVolumeDelta];
