// Trader's toolkit: the multi-timeframe EMA workflow as native indicators (our own code).
//  - EMA stack (any lengths), EMA 9/15 cross with a 200 filter
//  - UT Bot style ATR trailing stop with buy/sell signals
//  - MTF EMA trend panel: close vs EMA on several timeframes, ADX, score and a summary signal
//  - MTF alignment markers: the first bar where every timeframe agrees
//  - FX strength panel: the 8 major currencies ranked from 28 pairs against their EMA
import { atr, closes, ema, highs, lows, rma, type Bar, type Num } from './math.ts';
import { bool, C, num, str, type Output, type Spec } from './spec.ts';

const lengths = (s: string, max = 8) => s.split(/[ ,;]+/).map(Number).filter((n) => Number.isFinite(n) && n >= 1 && n <= 1000).slice(0, max);
const RIBBON = [C.yellow, C.orange, C.pink, C.blue, C.purple, C.teal, C.lime, C.white];

export function tfLabel(tf: string): string {
  const t = tf.toUpperCase();
  if (/^\d+$/.test(t)) { const m = Number(t); return m % 1440 === 0 ? `D${m / 1440}` : m % 60 === 0 ? `H${m / 60}` : `M${m}`; }
  if (t === 'D' || t === '1D') return 'D1';
  if (t === 'W' || t === '1W') return 'W1';
  if (t === 'M' || t === '1M') return 'MN';
  return t;
}
const tfList = (s: string) => s.split(/[ ,;]+/).map((x) => x.trim()).filter(Boolean).slice(0, 8);

/** ATR trailing stop (UT Bot style): the stop trails price by key×ATR and flips when price crosses it. */
export function atrTrail(b: readonly Bar[], key: number, period: number) {
  const c = closes(b);
  const a = atr(b, period);
  const stop: Num[] = new Array(b.length).fill(null);
  const buy: number[] = [], sell: number[] = [];
  let prev: number | null = null;
  for (let i = 0; i < b.length; i++) {
    const x = a[i];
    if (x == null) continue;
    const loss = key * x;
    const src = c[i]!, prevSrc = i > 0 ? c[i - 1]! : src;
    let ts: number;
    if (prev == null) ts = src - loss;
    else if (src > prev && prevSrc > prev) ts = Math.max(prev, src - loss);
    else if (src < prev && prevSrc < prev) ts = Math.min(prev, src + loss);
    else ts = src > prev ? src - loss : src + loss;
    if (prev != null) {
      if (prevSrc <= prev && src > ts) buy.push(i);
      else if (prevSrc >= prev && src < ts) sell.push(i);
    }
    stop[i] = ts;
    prev = ts;
  }
  return { stop, buy, sell };
}

export function adx(b: readonly Bar[], n = 14): Num[] {
  const h = highs(b), l = lows(b), c = closes(b);
  const plus: Num[] = [null], minus: Num[] = [null], tr: Num[] = [null];
  for (let i = 1; i < b.length; i++) {
    const up = h[i]! - h[i - 1]!, dn = l[i - 1]! - l[i]!;
    plus.push(up > dn && up > 0 ? up : 0);
    minus.push(dn > up && dn > 0 ? dn : 0);
    tr.push(Math.max(h[i]! - l[i]!, Math.abs(h[i]! - c[i - 1]!), Math.abs(l[i]! - c[i - 1]!)));
  }
  const t = rma(tr, n), p = rma(plus, n), m = rma(minus, n);
  const dx: Num[] = t.map((tv, i) => {
    if (tv == null || !tv || p[i] == null || m[i] == null) return null;
    const pd = (100 * p[i]!) / tv, md = (100 * m[i]!) / tv;
    return pd + md === 0 ? 0 : (100 * Math.abs(pd - md)) / (pd + md);
  });
  return rma(dx, n);
}

/** Last EMA value of a series that is complete at or before `time` (no look-ahead). */
function emaAt(series: readonly Bar[], emaVals: readonly Num[], time: number): number | null {
  let lo = 0, hi = series.length - 1, k = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (series[mid]!.time <= time) { k = mid; lo = mid + 1; } else hi = mid - 1; }
  // the HTF bar that contains `time` is still forming: use the one before it, except at the live edge
  const idx = k - 1;
  return idx >= 0 ? emaVals[idx] ?? null : null;
}

const PREFIX = (sym: string) => (sym.includes(':') ? sym.slice(0, sym.lastIndexOf(':') + 1) : '');
export const FX_PAIRS = ['EURUSD', 'GBPUSD', 'AUDUSD', 'NZDUSD', 'USDCAD', 'USDCHF', 'USDJPY', 'EURGBP', 'EURJPY', 'EURAUD',
  'EURNZD', 'EURCAD', 'EURCHF', 'GBPJPY', 'GBPAUD', 'GBPNZD', 'GBPCAD', 'GBPCHF', 'AUDJPY', 'AUDNZD', 'AUDCAD', 'AUDCHF',
  'NZDJPY', 'NZDCAD', 'NZDCHF', 'CADJPY', 'CADCHF', 'CHFJPY'];
const CCYS = ['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'NZD', 'CAD', 'CHF'];

/** Currency scores from each pair's last close against its EMA, strongest first. */
export function fxStrength(votes: Record<string, number | null>) {
  const score: Record<string, number> = {}, n: Record<string, number> = {};
  for (const c of CCYS) { score[c] = 0; n[c] = 0; }
  for (const [pair, v] of Object.entries(votes)) {
    const base = pair.slice(0, 3), quote = pair.slice(3, 6);
    if (v == null || !(base in score) || !(quote in score)) continue;
    score[base]! += v; score[quote]! -= v; n[base]!++; n[quote]!++;
  }
  const label = (s: number, k: number) => { if (!k) return 'NO DATA'; const f = s / k; return f >= 0.6 ? 'STRONG' : f >= 0.2 ? 'MID STRONG' : f > -0.2 ? 'NEUTRAL' : f > -0.6 ? 'MID WEAK' : 'WEAK'; };
  return CCYS.map((c) => ({ ccy: c, score: score[c]!, pairs: n[c]!, label: label(score[c]!, n[c]!) }))
    .sort((a, b) => b.score - a.score || a.ccy.localeCompare(b.ccy)).map((r, i) => ({ ...r, rank: i + 1 }));
}

const GREEN_BG = 'rgba(8,153,129,0.55)', RED_BG = 'rgba(242,54,69,0.55)', AMBER_BG = 'rgba(255,152,0,0.45)', GRAY_BG = 'rgba(120,123,134,0.35)';

export const emaStack: Spec = {
  type: 'tt.ema-stack', title: 'EMA stack (20/50/100/200)', short: 'EMA stack', overlay: true, multi: true,
  inputs: [{ key: 'lengths', title: 'Lengths', type: 'string', defval: '20,50,100,200' }],
  compute: (b, i) => ({ plots: lengths(str(i.lengths, '20,50,100,200')).map((n, k) => ({ title: `EMA ${n}`, values: ema(closes(b), n), color: RIBBON[k % RIBBON.length]!, width: n >= 200 ? 2 : 1.5 })) }),
};

export const emaCross: Spec = {
  type: 'tt.ema-cross', title: 'EMA 9/15 cross with EMA 200 filter', short: 'EMA cross', overlay: true,
  inputs: [
    { key: 'fast', title: 'Fast', type: 'int', defval: 9, min: 1 }, { key: 'slow', title: 'Slow', type: 'int', defval: 15, min: 2 },
    { key: 'trend', title: 'Trend EMA', type: 'int', defval: 200, min: 2 }, { key: 'filter', title: 'Only with the trend', type: 'bool', defval: true },
  ],
  compute: (b, i) => {
    const c = closes(b);
    const f = ema(c, num(i.fast, 9)), s = ema(c, num(i.slow, 15)), t = ema(c, num(i.trend, 200));
    const markers: Output['markers'] = [];
    const filter = bool(i.filter, true);
    for (let k = 1; k < b.length; k++) {
      if (f[k] == null || s[k] == null || f[k - 1] == null || s[k - 1] == null) continue;
      const up = f[k - 1]! <= s[k - 1]! && f[k]! > s[k]!, dn = f[k - 1]! >= s[k - 1]! && f[k]! < s[k]!;
      if (up && (!filter || (t[k] != null && c[k]! > t[k]!))) markers.push({ index: k, position: 'belowBar', shape: 'arrowUp', color: C.green, text: 'B' });
      if (dn && (!filter || (t[k] != null && c[k]! < t[k]!))) markers.push({ index: k, position: 'aboveBar', shape: 'arrowDown', color: C.red, text: 'S' });
    }
    return {
      plots: [
        { title: `EMA ${num(i.fast, 9)}`, values: f, color: C.yellow }, { title: `EMA ${num(i.slow, 15)}`, values: s, color: C.orange },
        { title: `EMA ${num(i.trend, 200)}`, values: t, color: C.blue, width: 2 },
      ],
      markers,
    };
  },
};

export const utBot: Spec = {
  type: 'tt.ut-bot', title: 'ATR trailing stop signals (UT Bot style)', short: 'ATR trail', overlay: true,
  inputs: [{ key: 'key', title: 'Key value (sensitivity)', type: 'float', defval: 1, min: 0.1, step: 0.1 }, { key: 'atr', title: 'ATR period', type: 'int', defval: 10, min: 1 }],
  compute: (b, i) => {
    const { stop, buy, sell } = atrTrail(b, num(i.key, 1), num(i.atr, 10));
    const c = closes(b);
    return {
      plots: [{ title: 'Trailing stop', values: stop, color: C.gray, colors: stop.map((s, k) => (s == null ? null : c[k]! > s ? C.green : C.red)), width: 1.5 }],
      markers: [
        ...buy.map((index) => ({ index, position: 'belowBar' as const, shape: 'labelUp', color: C.green, text: 'Buy' })),
        ...sell.map((index) => ({ index, position: 'aboveBar' as const, shape: 'labelDown', color: C.red, text: 'Sell' })),
      ],
    };
  },
};

export const mtfPanel: Spec = {
  type: 'tt.mtf-ema-panel', title: 'MTF EMA trend panel', short: 'MTF panel', overlay: true, refreshMs: 60_000,
  inputs: [
    { key: 'tfs', title: 'Timeframes', type: 'string', defval: '1,3,5,15,60,240' },
    { key: 'len', title: 'EMA length', type: 'int', defval: 200, min: 2 },
    { key: 'adxMin', title: 'ADX trend level', type: 'float', defval: 20, min: 1 },
    { key: 'plot', title: 'Draw this chart\'s EMA', type: 'bool', defval: true },
    { key: 'pos', title: 'Position', type: 'string', defval: 'bottom_right', options: ['top_right', 'bottom_right', 'top_left', 'bottom_left', 'middle_right'] },
  ],
  series: (i, chart) => tfList(str(i.tfs, '1,3,5,15,60,240')).filter((tf) => tf !== chart.timeframe).map((tf) => ({ symbol: chart.symbol, timeframe: tf })),
  compute: (b, i, env) => {
    const len = num(i.len, 200);
    const c = closes(b);
    const last = c.length - 1;
    const own = ema(c, len);
    const rows: string[][] = [['TF', `vs EMA ${len}`, '']];
    const colors: Array<Array<string | null>> = [[null, null, null]];
    let score = 0, n = 0;
    for (const tf of tfList(str(i.tfs, '1,3,5,15,60,240'))) {
      let e: number | null;
      if (tf === env.timeframe) e = own[last] ?? null;
      else {
        const s = Object.entries(env.series).find(([k]) => k.endsWith(`|${tf}`))?.[1] ?? [];
        const ev = ema(closes(s), len);
        e = s.length ? (ev[s.length - 1] ?? null) : null; // live HTF EMA; the panel compares the current price with it
      }
      if (e == null || last < 0) { rows.push([tfLabel(tf), '·', 'N/A']); colors.push([null, GRAY_BG, GRAY_BG]); continue; }
      const up = c[last]! > e;
      score += up ? 1 : -1; n++;
      rows.push([tfLabel(tf), up ? '▲' : '▼', up ? 'UP' : 'DOWN']);
      colors.push([null, up ? GREEN_BG : RED_BG, up ? GREEN_BG : RED_BG]);
    }
    const a = adx(b, 14)[last] ?? null;
    const trending = a != null && a >= num(i.adxMin, 20);
    rows.push([`ADX ${tfLabel(env.timeframe)}`, a == null ? '—' : a.toFixed(1), trending ? 'TREND' : 'RANGE']);
    colors.push([null, null, trending ? GREEN_BG : AMBER_BG]);
    rows.push(['SCORE', `${score > 0 ? '+' : ''}${score}`, `/ ${n}`]);
    colors.push([null, score > 0 ? GREEN_BG : score < 0 ? RED_BG : GRAY_BG, null]);
    const signal = n && trending && score === n ? 'BUY' : n && trending && score === -n ? 'SELL' : n >= 3 && Math.abs(score) >= n - 1 ? (score > 0 ? 'LEAN BUY' : 'LEAN SELL') : 'WAIT';
    rows.push(['SIGNAL', signal, '']);
    colors.push([null, signal.includes('BUY') ? GREEN_BG : signal.includes('SELL') ? RED_BG : GRAY_BG, null]);
    return {
      table: { position: str(i.pos, 'bottom_right') as any, rows, colors },
      plots: bool(i.plot, true) ? [{ title: `EMA ${len}`, values: own, color: C.blue, width: 2 }] : [],
    };
  },
};

export const mtfAlignment: Spec = {
  type: 'tt.mtf-alignment', title: 'MTF EMA alignment (first bar only)', short: 'MTF align', overlay: true, refreshMs: 60_000,
  inputs: [
    { key: 'tfs', title: 'Higher timeframes', type: 'string', defval: '15,60' },
    { key: 'len', title: 'EMA length', type: 'int', defval: 200, min: 2 },
  ],
  series: (i, chart) => tfList(str(i.tfs, '15,60')).filter((tf) => tf !== chart.timeframe).map((tf) => ({ symbol: chart.symbol, timeframe: tf })),
  compute: (b, i, env) => {
    const len = num(i.len, 200);
    const c = closes(b);
    const own = ema(c, len);
    const htf = Object.values(env.series).map((s) => ({ s, e: ema(closes(s), len) }));
    const markers: Output['markers'] = [];
    let prev = 0;
    for (let k = 0; k < b.length; k++) {
      if (own[k] == null) continue;
      const votes = [c[k]! > own[k]! ? 1 : -1];
      let missing = false;
      for (const h of htf) {
        const e = emaAt(h.s, h.e, b[k]!.time);
        if (e == null) { missing = true; break; }
        votes.push(c[k]! > e ? 1 : -1);
      }
      if (missing) { prev = 0; continue; }
      const state = votes.every((v) => v === 1) ? 1 : votes.every((v) => v === -1) ? -1 : 0;
      if (state !== 0 && state !== prev) markers.push(state > 0
        ? { index: k, position: 'belowBar', shape: 'triangleUp', color: C.green, text: 'ALIGN' }
        : { index: k, position: 'aboveBar', shape: 'triangleDown', color: C.red, text: 'ALIGN' });
      prev = state;
    }
    return { markers, plots: [{ title: `EMA ${len}`, values: own, color: C.blue, width: 1.5, dashed: true }] };
  },
};

export const fxPanel: Spec = {
  type: 'tt.fx-strength-panel', title: 'FX strength ranking (28 pairs vs EMA)', short: 'FX strength', overlay: true, refreshMs: 120_000,
  inputs: [
    { key: 'tf', title: 'Timeframe', type: 'string', defval: '60' },
    { key: 'len', title: 'EMA length', type: 'int', defval: 200, min: 2 },
    { key: 'pos', title: 'Position', type: 'string', defval: 'top_right', options: ['top_right', 'bottom_right', 'top_left', 'bottom_left', 'middle_right'] },
  ],
  series: (i, chart) => FX_PAIRS.map((p) => ({ symbol: PREFIX(chart.symbol) + p, timeframe: str(i.tf, '60') })),
  compute: (_b, i, env) => {
    const len = num(i.len, 200);
    const votes: Record<string, number | null> = {};
    for (const p of FX_PAIRS) {
      const s = Object.entries(env.series).find(([k]) => k.split('|')[0]!.endsWith(p))?.[1] ?? [];
      const e = ema(closes(s), len);
      const lc = s.length ? s[s.length - 1]!.close : null;
      const ev = s.length ? e[s.length - 1] : null;
      votes[p] = lc == null || ev == null ? null : lc > ev ? 1 : lc < ev ? -1 : 0;
    }
    const ranked = fxStrength(votes);
    const used = Object.values(votes).filter((v) => v != null).length;
    const bg = (l: string) => (l === 'STRONG' ? GREEN_BG : l === 'MID STRONG' ? 'rgba(8,153,129,0.3)' : l === 'NEUTRAL' ? GRAY_BG : l === 'MID WEAK' ? 'rgba(242,54,69,0.3)' : l === 'WEAK' ? RED_BG : null);
    return {
      table: {
        position: str(i.pos, 'top_right') as any,
        rows: [['CCY', 'SCORE', 'STRENGTH', 'RANK'], ...ranked.map((r) => [r.ccy, `${r.score > 0 ? '+' : ''}${r.score}`, r.label, `#${r.rank}`]), [`${tfLabel(str(i.tf, '60'))} EMA${len}`, `${used}/28`, 'pairs', '']],
        colors: [[null, null, null, null], ...ranked.map((r) => [null, bg(r.label), bg(r.label), null]), [null, null, null, null]],
      },
    };
  },
};

export const TRADER_SPECS: Spec[] = [emaStack, emaCross, utBot, mtfPanel, mtfAlignment, fxPanel];
