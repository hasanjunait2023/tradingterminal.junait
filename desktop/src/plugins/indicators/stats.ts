// Tables and statistics (Performance, Seasonality, Technical Ratings), Moon Phases, basket breadth
// (Advance/Decline, Cumulative Volume Index) and tick-rule volume split (Up/Down Volume, Volume Delta, CVD).
import { C, num, str, type Marker, type Spec } from './spec.ts';
import { atr, cci, closes, ema, highest, highs, lowest, lows, ma, rsi, sma, source, type Bar, type Num } from './math.ts';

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

const MA_TYPES = ['SMA', 'EMA', 'WMA', 'RMA'];

/** ATR Bands: a moving-average basis with bands at basis ± multiplier × ATR (Wilder). Null
 *  until both the MA and the ATR have warmed up; a non-finite basis/ATR stays null, never NaN. */
export function atrBandsValues(b: readonly Bar[], maLength: number, maType: string, atrLength: number, mult: number) {
  const basis = ma(maType, closes(b), Math.max(1, Math.round(maLength)));
  const a = atr(b, Math.max(1, Math.round(atrLength)));
  const band = (sign: number): Num[] => basis.map((v, k) => (v == null || a[k] == null || !Number.isFinite(v + sign * mult * a[k]!) ? null : v + sign * mult * a[k]!));
  return { basis: basis.map((v) => (v != null && Number.isFinite(v) ? v : null)), upper: band(1), lower: band(-1) };
}

export const atrBands: Spec = {
  type: 'tt.atr-bands', title: 'ATR Bands', short: 'ATR Bands', overlay: true, multi: true,
  inputs: [
    { key: 'length', title: 'MA length', type: 'int', defval: 20, min: 1 },
    { key: 'maType', title: 'MA type', type: 'string', defval: 'EMA', options: MA_TYPES },
    { key: 'atrLength', title: 'ATR length', type: 'int', defval: 14, min: 1 },
    { key: 'mult', title: 'ATR multiplier', type: 'float', defval: 2, min: 0.1, step: 0.1 },
  ],
  compute: (b, i) => {
    const v = atrBandsValues(b, num(i.length, 20), str(i.maType, 'EMA'), num(i.atrLength, 14), num(i.mult, 2));
    return {
      plots: [
        { title: 'Upper', values: v.upper, color: C.blue },
        { title: 'Basis', values: v.basis, color: C.orange },
        { title: 'Lower', values: v.lower, color: C.blue },
      ],
      fills: [{ a: 0, b: 2, color: 'rgba(41,98,255,0.05)' }],
    };
  },
};

/** MA Deviation: how far the source sits from its moving average, in percent of the MA
 *  (100 × (source − MA) / MA). Percent, not ATR units — the plot title says so. Null during
 *  warm-up and wherever the MA is 0 or non-finite (the ratio is undefined there). */
export function maDeviationValues(src: readonly Num[], length: number, maType: string): Num[] {
  const m = ma(maType, src, Math.max(1, Math.round(length)));
  return src.map((v, k) => {
    const mv = m[k];
    if (v == null || mv == null || mv === 0 || !Number.isFinite(v) || !Number.isFinite(mv)) return null;
    const d = (100 * (v - mv)) / mv;
    return Number.isFinite(d) ? d : null;
  });
}

export const maDeviation: Spec = {
  type: 'tt.ma-deviation', title: 'MA Deviation (%)', short: 'MA Dev %', overlay: false, multi: true,
  inputs: [
    { key: 'length', title: 'MA length', type: 'int', defval: 20, min: 1 },
    { key: 'maType', title: 'MA type', type: 'string', defval: 'SMA', options: MA_TYPES },
    { key: 'source', title: 'Source', type: 'source', defval: 'close', options: ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'] },
  ],
  compute: (b, i) => {
    const v = maDeviationValues(source(b, str(i.source, 'close')), num(i.length, 20), str(i.maType, 'SMA'));
    return {
      plots: [{ title: 'Deviation %', values: v, color: C.blue, kind: 'columns', colors: v.map((x) => (x == null ? null : x >= 0 ? C.green : C.red)) }],
      levels: [{ price: 0 }],
    };
  },
};

/** Beta and correlation of the chart symbol against a benchmark, from simple bar returns
 *  over the last `n` returns: beta = cov(asset, bench) / var(bench), correlation the Pearson
 *  r of the same returns. `asset`/`bench` are closes aligned per chart bar (null = no bar at
 *  that time); a return needs both closes finite and the previous close non-zero, and any
 *  undefined return inside the window makes that bar null — gaps are never bridged silently.
 *  A flat benchmark (zero variance) is undefined, not beta 0. Sliding sums with a periodic
 *  rebuild (same pattern as linreg), so O(bars) at any length. */
export function betaValues(asset: readonly Num[], bench: readonly Num[], n: number): { beta: Num[]; correlation: Num[] } {
  const beta: Num[] = new Array(asset.length).fill(null);
  const correlation: Num[] = new Array(asset.length).fill(null);
  const len = Math.round(n);
  if (len < 2) return { beta, correlation };
  const ret = (s: readonly Num[]): Num[] => s.map((v, k) => {
    const p = k > 0 ? s[k - 1] : null;
    return v == null || p == null || p === 0 || !Number.isFinite(v) || !Number.isFinite(p) ? null : v / p - 1;
  });
  const ra = ret(asset), rb = ret(bench);
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, nulls = 0;
  const add = (k: number, sign: 1 | -1) => {
    const x = ra[k], y = rb[k];
    if (x == null || y == null) { nulls += sign; return; }
    sa += sign * x; sb += sign * y; saa += sign * x * x; sbb += sign * y * y; sab += sign * x * y;
  };
  for (let i = 0; i < asset.length; i++) {
    if (i < len) continue; // window of `len` returns ending at i starts at i-len+1 >= 1
    if (i === len || (i - len) % 1024 === 0) {
      sa = sb = saa = sbb = sab = nulls = 0;
      for (let k = i - len + 1; k <= i; k++) add(k, 1);
    } else {
      add(i - len, -1);
      add(i, 1);
    }
    if (nulls > 0) continue;
    const cov = sab - (sa * sb) / len;
    const varB = sbb - (sb * sb) / len;
    const varA = saa - (sa * sa) / len;
    if (!(varB > 0)) continue; // flat benchmark: beta undefined
    const bt = cov / varB;
    beta[i] = Number.isFinite(bt) ? bt : null;
    if (varA > 0) {
      const r = cov / Math.sqrt(varA * varB);
      correlation[i] = Number.isFinite(r) ? Math.max(-1, Math.min(1, r)) : null;
    }
  }
  return { beta, correlation };
}

/** Benchmark closes aligned to the chart's bar times (exact time match, like basketMoves);
 *  a missing or non-finite benchmark bar is null at that chart bar. */
export function alignedCloses(b: readonly Bar[], bench: readonly Bar[]): Num[] {
  const at = new Map(bench.map((x) => [x.time, x.close]));
  return b.map((x) => {
    const v = at.get(x.time);
    return v != null && Number.isFinite(v) ? v : null;
  });
}

/** Benchmark-data age for the Beta table: how far the newest benchmark bar lags the
 *  newest chart bar, labelled current/STALE so an old benchmark series can never pass
 *  as live beta. One bar interval of lag is normal (the benchmark's current bar may not
 *  have printed yet); more than that is STALE. The interval is the MEDIAN of the last
 *  few chart-bar intervals, not just the last one: a weekend/holiday gap as the last
 *  interval would mask a genuinely stale benchmark, and a single short interval
 *  (extra/partial bar) would brand a current one STALE. No benchmark bars = "no data",
 *  never 0. */
export function benchmarkAgeLabel(chart: readonly Bar[], bench: readonly Bar[]): string {
  const lastTime = (xs: readonly Bar[]) => xs.reduce<number | null>(
    (m, x) => (Number.isFinite(x.time) && (m == null || x.time > m) ? x.time : m), null);
  const benchLast = lastTime(bench);
  if (benchLast == null) return 'no data';
  const chartLast = lastTime(chart);
  if (chartLast == null) return 'unknown (no chart bars)';
  const fmtAge = (ms: number) => {
    const sec = Math.round(ms / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.round(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.round(min / 60);
    return hr < 72 ? `${hr}h` : `${Math.round(hr / 24)}d`;
  };
  const ageMs = chartLast - benchLast;
  if (ageMs < 0) return `ahead of chart by ${fmtAge(-ageMs)} · not stale`;
  // chart bar interval: median of the last up-to-8 intervals between distinct chart
  // times (fallback with <2 times: any lag is stale)
  const times = [...new Set(chart.map((x) => x.time).filter(Number.isFinite))].sort((a, b) => a - b);
  const recent = times.slice(-9);
  const gaps = recent.slice(1).map((t, k) => t - recent[k]!).sort((a, b) => a - b);
  const interval = gaps.length === 0 ? 0
    : gaps.length % 2 ? gaps[(gaps.length - 1) / 2]! : (gaps[gaps.length / 2 - 1]! + gaps[gaps.length / 2]!) / 2;
  return ageMs > interval ? `age ${fmtAge(ageMs)} · STALE` : `age ${fmtAge(ageMs)} · current`;
}

export const betaSpec: Spec = {
  type: 'tt.beta', title: 'Beta (vs benchmark)', short: 'Beta', overlay: false, multi: true,
  inputs: [
    { key: 'benchmark', title: 'Benchmark symbol', type: 'symbol', defval: 'XAUUSD' },
    { key: 'length', title: 'Length (returns)', type: 'int', defval: 60, min: 2, max: 500 },
  ],
  series: (i, c) => [{ symbol: str(i.benchmark, 'XAUUSD').trim().toUpperCase() || 'XAUUSD', timeframe: c.timeframe }],
  compute: (b, i, env) => {
    const benchSymbol = str(i.benchmark, 'XAUUSD').trim().toUpperCase() || 'XAUUSD';
    const benchBars = Object.values(env.series)[0] ?? [];
    // No benchmark data = all null plus a labelled table; never beta against the chart itself.
    const v = betaValues(closes(b), alignedCloses(b, benchBars), num(i.length, 60));
    const lastBeta = [...v.beta].reverse().find((x) => x != null) ?? null;
    const lastCorr = [...v.correlation].reverse().find((x) => x != null) ?? null;
    const fmt3 = (x: number | null) => (x == null ? '—' : x.toFixed(3));
    return {
      plots: [
        { title: 'Beta', values: v.beta, color: C.blue, width: 2 },
        { title: 'Correlation', values: v.correlation, color: C.gray, dashed: true },
      ],
      levels: [{ price: 1, style: 'dashed' }, { price: 0 }],
      table: {
        position: 'top_right',
        rows: [['Beta', fmt3(lastBeta)], ['Correlation', fmt3(lastCorr)], ['Benchmark', benchBars.length ? benchSymbol : `${benchSymbol} (no data)`], ['Benchmark data', benchmarkAgeLabel(b, benchBars)]],
      },
    };
  },
};

export const STAT_SPECS: Spec[] = [performanceTable, seasonalityTable, technicalRatings, moonPhasesSpec, advanceDecline, cumulativeVolumeIndex, upDownVolume, volumeDelta, cumulativeVolumeDelta, atrBands, maDeviation, betaSpec];
