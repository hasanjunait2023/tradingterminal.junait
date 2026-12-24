// Session/time-based studies: trading sessions, TWAP, ADR, auto-anchored VWAP, relative volume at
// time, session volume profile, higher-timeframe candles, visible average price.
import { C, bool, num, str, type Box, type Label, type Plot, type Seg, type Spec } from './spec.ts';
import { bucketKeys, hlc3, ohlc4, type Bar, type Num } from './math.ts';

const MIN = 60_000;
const DAY = 86_400_000;

/** Session windows in UTC minutes-of-day [start, end); end < start wraps past midnight. */
export const SESSIONS: Record<string, { start: number; end: number; color: string }> = {
  Sydney: { start: 21 * 60, end: 6 * 60, color: 'rgba(156,39,176,0.08)' },
  Tokyo: { start: 0, end: 9 * 60, color: 'rgba(255,152,0,0.08)' },
  London: { start: 7 * 60, end: 16 * 60, color: 'rgba(41,98,255,0.08)' },
  'New York': { start: 12 * 60, end: 21 * 60, color: 'rgba(8,153,129,0.08)' },
};

export function inSession(t: number, s: { start: number; end: number }): boolean {
  const m = Math.floor((t % DAY) / MIN);
  return s.start <= s.end ? m >= s.start && m < s.end : m >= s.start || m < s.end;
}

export const tradingSessions: Spec = {
  type: 'tt.trading-sessions', title: 'Trading Sessions', short: 'Sessions', overlay: true,
  inputs: [
    { key: 'Sydney', title: 'Sydney', type: 'bool', defval: false },
    { key: 'Tokyo', title: 'Tokyo', type: 'bool', defval: true },
    { key: 'London', title: 'London', type: 'bool', defval: true },
    { key: 'New York', title: 'New York', type: 'bool', defval: true },
    { key: 'boxes', title: 'High/low boxes', type: 'bool', defval: true },
    { key: 'days', title: 'Days shown', type: 'int', defval: 10, min: 1, max: 60 },
  ],
  compute: (b, i) => {
    const boxes: Box[] = [];
    const bgs: { from: number; to: number; color: string }[] = [];
    if (!b.length) return {};
    const cutoff = b[b.length - 1]!.time - num(i.days, 10) * DAY;
    for (const [name, s] of Object.entries(SESSIONS)) {
      if (!bool(i[name], name !== 'Sydney')) continue;
      let k = 0;
      while (k < b.length) {
        if (b[k]!.time < cutoff || !inSession(b[k]!.time, s)) { k++; continue; }
        const a = k;
        let hi = -Infinity, lo = Infinity;
        while (k < b.length && inSession(b[k]!.time, s) && b[k]!.time - b[a]!.time < DAY) { hi = Math.max(hi, b[k]!.high); lo = Math.min(lo, b[k]!.low); k++; }
        const z = k - 1;
        if (bool(i.boxes, true)) boxes.push({ left: a, right: z, top: hi, bottom: lo, bg: s.color, border: s.color.replace('0.08', '0.6'), text: name });
        else bgs.push({ from: b[a]!.time, to: b[z]!.time + 1, color: s.color });
      }
    }
    return { boxes, backgrounds: bgs };
  },
};

export const twap: Spec = {
  type: 'tt.twap', title: 'Time Weighted Average Price', short: 'TWAP', overlay: true, multi: true,
  inputs: [{ key: 'anchor', title: 'Anchor period', type: 'string', defval: 'D', options: ['D', 'W', 'M'] }],
  compute: (b, i) => {
    const keys = bucketKeys(b, str(i.anchor, 'D') as 'D' | 'W' | 'M');
    const src = ohlc4(b);
    const out: Num[] = [];
    let sum = 0, n = 0;
    for (let k = 0; k < b.length; k++) {
      if (k === 0 || keys[k] !== keys[k - 1]) { sum = 0; n = 0; }
      sum += src[k]!; n++;
      out.push(sum / n);
    }
    return { plots: [{ title: 'TWAP', values: out, color: C.purple, width: 2, colors: out.map((_, k) => (k > 0 && keys[k] !== keys[k - 1] ? null : C.purple)) }] };
  },
};

/** Daily high/low per UTC day from intraday (or daily) bars. */
export function dailyRanges(b: readonly Bar[]): { key: number; high: number; low: number; first: number }[] {
  const keys = bucketKeys(b, 'D');
  const out: { key: number; high: number; low: number; first: number }[] = [];
  for (let k = 0; k < b.length; k++) {
    const last = out[out.length - 1];
    if (!last || last.key !== keys[k]) out.push({ key: keys[k]!, high: b[k]!.high, low: b[k]!.low, first: k });
    else { last.high = Math.max(last.high, b[k]!.high); last.low = Math.min(last.low, b[k]!.low); }
  }
  return out;
}

export const averageDailyRange: Spec = {
  type: 'tt.adr', title: 'Average Daily Range', short: 'ADR', overlay: false, multi: true,
  inputs: [
    { key: 'length', title: 'Days', type: 'int', defval: 14, min: 1 },
    { key: 'pct', title: 'In percent', type: 'bool', defval: false },
  ],
  compute: (b, i) => {
    const days = dailyRanges(b);
    const n = num(i.length, 14);
    const pct = bool(i.pct, false);
    const perDay = days.map((d) => (pct ? ((d.high - d.low) / d.low) * 100 : d.high - d.low));
    // ADR known at a day's start = mean of the previous n completed days
    const avg = perDay.map((_, j) => (j < n ? null : perDay.slice(j - n, j).reduce((s, x) => s + x, 0) / n));
    const out: Num[] = new Array(b.length).fill(null);
    days.forEach((d, j) => { const end = days[j + 1]?.first ?? b.length; for (let k = d.first; k < end; k++) out[k] = avg[j] ?? null; });
    return { plots: [{ title: 'ADR', values: out, color: C.orange, kind: 'step' }] };
  },
};

export const vwapAutoAnchored: Spec = {
  type: 'tt.vwap-auto-anchored', title: 'VWAP Auto Anchored', short: 'Auto AVWAP', overlay: true, multi: true,
  inputs: [
    { key: 'anchor', title: 'Anchor', type: 'string', defval: 'Highest High', options: ['Highest High', 'Lowest Low', 'Highest Volume'] },
    { key: 'length', title: 'Lookback bars', type: 'int', defval: 100, min: 2 },
    { key: 'bands', title: 'StdDev bands', type: 'float', defval: 1, min: 0, step: 0.5 },
  ],
  compute: (b, i) => {
    const n = Math.min(num(i.length, 100), b.length);
    if (!n) return {};
    const start = b.length - n;
    const mode = str(i.anchor, 'Highest High');
    let a = start;
    for (let k = start; k < b.length; k++) {
      if (mode === 'Lowest Low' ? b[k]!.low < b[a]!.low : mode === 'Highest Volume' ? (b[k]!.volume ?? 0) > (b[a]!.volume ?? 0) : b[k]!.high > b[a]!.high) a = k;
    }
    const src = hlc3(b);
    const v: Num[] = new Array(b.length).fill(null), up: Num[] = [...v], dn: Num[] = [...v];
    let pv = 0, vv = 0, p2v = 0;
    const m = num(i.bands, 1);
    for (let k = a; k < b.length; k++) {
      const w = Math.max(b[k]!.volume ?? 0, 1e-12);
      pv += src[k]! * w; vv += w; p2v += src[k]! * src[k]! * w;
      const mean = pv / vv;
      const sd = Math.sqrt(Math.max(0, p2v / vv - mean * mean));
      v[k] = mean; up[k] = m > 0 ? mean + m * sd : null; dn[k] = m > 0 ? mean - m * sd : null;
    }
    const plots: Plot[] = [{ title: 'AVWAP', values: v, color: C.blue, width: 2 }];
    if (m > 0) plots.push({ title: 'Upper', values: up, color: C.green }, { title: 'Lower', values: dn, color: C.green });
    return { plots, fills: m > 0 ? [{ a: 1, b: 2, color: 'rgba(8,153,129,0.08)' }] : [] };
  },
};

export const relativeVolumeAtTime: Spec = {
  type: 'tt.rvol-at-time', title: 'Relative Volume at Time', short: 'RVOL@T', overlay: false, multi: true,
  inputs: [
    { key: 'days', title: 'Days to average', type: 'int', defval: 10, min: 1, max: 100 },
    { key: 'cumulative', title: 'Cumulative within day', type: 'bool', defval: true },
  ],
  compute: (b, i) => {
    const keys = bucketKeys(b, 'D');
    const days = num(i.days, 10);
    const cum = bool(i.cumulative, true);
    // per day: minute-of-day -> volume (or cumulative volume)
    const byDay = new Map<number, Map<number, number>>();
    let run = 0;
    const vAt: number[] = [];
    for (let k = 0; k < b.length; k++) {
      if (k === 0 || keys[k] !== keys[k - 1]) run = 0;
      run += b[k]!.volume ?? 0;
      const val = cum ? run : b[k]!.volume ?? 0;
      vAt.push(val);
      const m = Math.floor((b[k]!.time % DAY) / MIN);
      if (!byDay.has(keys[k]!)) byDay.set(keys[k]!, new Map());
      byDay.get(keys[k]!)!.set(m, val);
    }
    const dayList = [...byDay.keys()];
    const out: Num[] = b.map((x, k) => {
      const d = dayList.indexOf(keys[k]!);
      if (d < days) return null;
      const m = Math.floor((x.time % DAY) / MIN);
      let s = 0, n = 0;
      for (let j = d - days; j < d; j++) { const v = byDay.get(dayList[j]!)!.get(m); if (v != null) { s += v; n++; } }
      return n && s > 0 ? vAt[k]! / (s / n) : null;
    });
    return { plots: [{ title: 'RVOL', values: out, color: C.blue, kind: 'columns', colors: out.map((v) => (v == null ? null : v >= 1 ? C.green : C.gray)) }], levels: [{ price: 1, style: 'dashed' }] };
  },
};

/** Volume profile of bars [a, z]: rows of price buckets, POC and the 70% value area. */
export function volumeProfile(b: readonly Bar[], a: number, z: number, rows: number) {
  let hi = -Infinity, lo = Infinity;
  for (let k = a; k <= z; k++) { hi = Math.max(hi, b[k]!.high); lo = Math.min(lo, b[k]!.low); }
  const step = (hi - lo) / rows || 1;
  const vol = new Array<number>(rows).fill(0);
  for (let k = a; k <= z; k++) {
    const x = b[k]!;
    const v = x.volume ?? 0;
    const r0 = Math.min(rows - 1, Math.floor((x.low - lo) / step)), r1 = Math.min(rows - 1, Math.floor((x.high - lo) / step));
    const share = v / (r1 - r0 + 1);
    for (let r = r0; r <= r1; r++) vol[r]! += share;
  }
  let poc = 0;
  vol.forEach((v, r) => { if (v > vol[poc]!) poc = r; });
  const total = vol.reduce((s, v) => s + v, 0);
  let lowR = poc, highR = poc, acc = vol[poc]!;
  while (acc < total * 0.7 && (lowR > 0 || highR < rows - 1)) {
    const below = lowR > 0 ? vol[lowR - 1]! : -1, above = highR < rows - 1 ? vol[highR + 1]! : -1;
    if (above >= below) { highR++; acc += above; } else { lowR--; acc += below; }
  }
  return { lo, step, vol, poc: lo + (poc + 0.5) * step, vah: lo + (highR + 1) * step, val: lo + lowR * step };
}

export const sessionVolumeProfile: Spec = {
  type: 'tt.session-volume-profile', title: 'Session Volume Profile', short: 'SVP', overlay: true,
  inputs: [
    { key: 'rows', title: 'Rows', type: 'int', defval: 24, min: 5, max: 100 },
    { key: 'sessions', title: 'Sessions shown', type: 'int', defval: 5, min: 1, max: 30 },
    { key: 'period', title: 'Session', type: 'string', defval: 'D', options: ['D', 'W'] },
  ],
  compute: (b, i) => {
    const keys = bucketKeys(b, str(i.period, 'D') as 'D' | 'W');
    const spans: [number, number][] = [];
    for (let k = 0; k < b.length; k++) {
      if (k === 0 || keys[k] !== keys[k - 1]) spans.push([k, k]); else spans[spans.length - 1]![1] = k;
    }
    const rows = num(i.rows, 24);
    const boxes: Box[] = [];
    const segs: Seg[] = [];
    for (const [a, z] of spans.slice(-num(i.sessions, 5))) {
      if (z - a < 2) continue;
      const p = volumeProfile(b, a, z, rows);
      const max = Math.max(...p.vol);
      const width = z - a;
      p.vol.forEach((v, r) => {
        if (v <= 0) return;
        const y0 = p.lo + r * p.step;
        const inVa = y0 >= p.val - 1e-12 && y0 < p.vah - 1e-12;
        boxes.push({ left: a, right: a + Math.max(1, Math.round((v / max) * width * 0.6)), top: y0 + p.step, bottom: y0, bg: inVa ? 'rgba(41,98,255,0.35)' : 'rgba(120,123,134,0.25)' });
      });
      segs.push({ x1: a, y1: p.poc, x2: z, y2: p.poc, color: C.red, width: 2 });
      segs.push({ x1: a, y1: p.vah, x2: z, y2: p.vah, color: C.blue, style: 'dashed' });
      segs.push({ x1: a, y1: p.val, x2: z, y2: p.val, color: C.blue, style: 'dashed' });
    }
    return { boxes, segs };
  },
};

const TF_MS: Record<string, number> = { '1': MIN, '5': 5 * MIN, '15': 15 * MIN, '30': 30 * MIN, '60': 60 * MIN, '240': 240 * MIN, '1D': DAY, '1W': 7 * DAY };

export const multiTimePeriod: Spec = {
  type: 'tt.multi-time-period', title: 'Multi-Time Period Charts', short: 'MTF candles', overlay: true,
  inputs: [
    { key: 'tf', title: 'Higher timeframe', type: 'string', defval: '1D', options: ['15', '30', '60', '240', '1D', '1W'] },
    { key: 'count', title: 'Candles shown', type: 'int', defval: 20, min: 1, max: 200 },
  ],
  compute: (b, i) => {
    const tf = str(i.tf, '1D');
    const span = TF_MS[tf] ?? DAY;
    const boxes: Box[] = [];
    const segs: Seg[] = [];
    // weeks start Monday: shift by 4 days (1970-01-01 Thursday)
    const key = (t: number) => (tf === '1W' ? Math.floor((t + 3 * DAY) / span) : Math.floor(t / span));
    const groups: { a: number; z: number; o: number; h: number; l: number; c: number }[] = [];
    for (let k = 0; k < b.length; k++) {
      const g = groups[groups.length - 1];
      if (!g || key(b[k]!.time) !== key(b[k - 1]?.time ?? -Infinity)) groups.push({ a: k, z: k, o: b[k]!.open, h: b[k]!.high, l: b[k]!.low, c: b[k]!.close });
      else { g.z = k; g.h = Math.max(g.h, b[k]!.high); g.l = Math.min(g.l, b[k]!.low); g.c = b[k]!.close; }
    }
    for (const g of groups.slice(-num(i.count, 20))) {
      const up = g.c >= g.o;
      const col = up ? 'rgba(8,153,129,0.18)' : 'rgba(242,54,69,0.18)';
      boxes.push({ left: g.a, right: g.z, top: Math.max(g.o, g.c), bottom: Math.min(g.o, g.c), bg: col, border: up ? C.green : C.red });
      const mid = Math.round((g.a + g.z) / 2);
      segs.push({ x1: mid, y1: g.h, x2: mid, y2: Math.max(g.o, g.c), color: up ? C.green : C.red });
      segs.push({ x1: mid, y1: Math.min(g.o, g.c), x2: mid, y2: g.l, color: up ? C.green : C.red });
    }
    return { boxes, segs };
  },
};

export const visibleAveragePrice: Spec = {
  type: 'tt.visible-average-price', title: 'Visible Average Price', short: 'VAP', overlay: true, viewport: true,
  inputs: [{ key: 'weighted', title: 'Volume weighted', type: 'bool', defval: false }],
  compute: (b, i, env) => {
    if (!b.length) return {};
    const from = Math.max(0, env.visible?.from ?? 0), to = Math.min(b.length - 1, env.visible?.to ?? b.length - 1);
    let s = 0, w = 0;
    for (let k = from; k <= to; k++) {
      const wt = bool(i.weighted, false) ? b[k]!.volume ?? 0 : 1;
      s += b[k]!.close * wt; w += wt;
    }
    if (!w) return {};
    return { levels: [{ price: s / w, title: 'Visible avg', color: C.orange, style: 'dashed' }] };
  },
};


/** Session-open boundaries (UTC) drawn as vertical separator lines (Boss
 *  2026-12-24): Tokyo 00:00, London 07:00, New York 12:00, Sydney 21:00. */
// Sydney open = new trading day (Boss 2026-12-24): main day-break line,
// stronger than session lines; labels carry Bangladesh time (UTC+6).
export const SESSION_BREAKS: { name: string; minute: number; color: string; main?: boolean; bd: string }[] = [
  { name: 'Sydney', minute: 21 * 60, color: 'rgba(156,39,176,0.9)', main: true, bd: '3:00 AM BD' },
  { name: 'Tokyo', minute: 0, color: 'rgba(255,152,0,0.55)', bd: '6:00 AM BD' },
  { name: 'London', minute: 7 * 60, color: 'rgba(41,98,255,0.65)', bd: '1:00 PM BD' },
  { name: 'New York', minute: 12 * 60, color: 'rgba(8,153,129,0.65)', bd: '6:00 PM BD' },
];

/** Bar indexes where a session opens: first bar at/after the boundary whose
 *  predecessor was before it (weekend gaps land on Monday's first bar). */
export function sessionBreakBars(
  b: readonly { time: number }[],
  breaks: readonly { name: string; minute: number; color: string; main?: boolean; bd?: string }[] = SESSION_BREAKS,
  cutoffMs = 0,
): { index: number; name: string; color: string; main?: boolean; bd?: string }[] {
  const out: { index: number; name: string; color: string; main?: boolean; bd?: string }[] = [];
  if (b.length < 2) return out;
  for (const br of breaks) {
    let lastDay = -Infinity;
    for (let k = 1; k < b.length; k++) {
      const t = b[k]!.time;
      if (t < cutoffMs) continue;
      const day = Math.floor(t / DAY);
      const boundary = day * DAY + br.minute * MIN;
      // first bar crossing today's boundary (prev bar strictly before it)
      if (b[k - 1]!.time < boundary && t >= boundary && day !== lastDay) {
        // a gap longer than a day (weekend) still marks the reopen once
        out.push({ index: k, name: br.name, color: br.color, main: br.main, bd: br.bd });
        lastDay = day;
      }
    }
  }
  return out.sort((a, z) => a.index - z.index);
}

export const sessionBreaks: Spec = {
  type: 'tt.session-breaks', title: 'Session Break Lines', short: 'Session breaks', overlay: true,
  inputs: [
    { key: 'Tokyo', title: 'Tokyo open (00:00 UTC)', type: 'bool', defval: true },
    { key: 'London', title: 'London open (07:00 UTC)', type: 'bool', defval: true },
    { key: 'New York', title: 'New York open (12:00 UTC)', type: 'bool', defval: true },
    { key: 'Sydney', title: 'Sydney day break — new day (3:00 AM BD)', type: 'bool', defval: true },
    { key: 'labels', title: 'Session labels', type: 'bool', defval: true },
    { key: 'days', title: 'Days shown', type: 'int', defval: 14, min: 1, max: 90 },
  ],
  compute: (b, i) => {
    if (b.length < 2) return {};
    const cutoff = b[b.length - 1]!.time - num(i.days, 14) * DAY;
    const active = SESSION_BREAKS.filter((br) => bool(i[br.name], true));
    const hits = sessionBreakBars(b, active, cutoff);
    if (!hits.length) return {};
    let hi = -Infinity, lo = Infinity;
    for (const bar of b) { hi = Math.max(hi, bar.high); lo = Math.min(lo, bar.low); }
    // vertical segs extended both ways span the whole pane without touching autoscale
    const segs: Seg[] = hits.map((h) => ({
      x1: h.index, y1: lo, x2: h.index, y2: hi, color: h.color, width: h.main ? 2 : 1, style: h.main ? 'solid' : 'dashed', extend: 'both',
    }));
    const labels: Label[] = bool(i.labels, true)
      ? hits.map((h) => ({ index: h.index, price: hi, text: h.main ? `${h.name} · new day ${h.bd ?? ''}` : `${h.name} ${h.bd ?? ''}`, color: h.color, style: 'label_down' as const }))
      : [];
    return { segs, labels };
  },
};


/** LuxAlgo Sessions equivalent (Boss supplied Pine v6, CC BY-NC-SA 4.0 —
 *  attribution: LuxAlgo; native reimplementation, editable inputs):
 *  4 session ranges NY/London/Tokyo/Sydney, mean + VWAP + max/min,
 *  dividers, Sydney daily divider (new day, BD label), dashboard label. */
export const luxSessions: Spec = {
  type: 'tt.lux-sessions', title: 'Sessions (LuxAlgo)', short: 'Lux Sessions', overlay: true,
  inputs: [
    { key: 'Sydney', title: 'Sydney (day break 3:00 AM BD)', type: 'bool', defval: true },
    { key: 'Tokyo', title: 'Tokyo', type: 'bool', defval: true },
    { key: 'London', title: 'London', type: 'bool', defval: true },
    { key: 'New York', title: 'New York', type: 'bool', defval: true },
    { key: 'mean', title: 'Mean line', type: 'bool', defval: true },
    { key: 'vwap', title: 'Session VWAP', type: 'bool', defval: true },
    { key: 'maxmin', title: 'Max/min lines', type: 'bool', defval: true },
    { key: 'dashboard', title: 'Dashboard', type: 'bool', defval: true },
    { key: 'days', title: 'Days shown', type: 'int', defval: 7, min: 1, max: 60 },
  ],
  compute: (b, i) => {
    if (!b.length) return {};
    const boxes: Box[] = []; const segs: Seg[] = []; const labels: Label[] = [];
    const vwap: Num[] = new Array(b.length).fill(null);
    const cutoff = b[b.length - 1]!.time - num(i.days, 7) * DAY;
    const dash: string[] = [];
    for (const [name, s] of Object.entries(SESSIONS)) {
      if (!bool(i[name], true)) continue;
      let k = 0;
      while (k < b.length) {
        if (b[k]!.time < cutoff || !inSession(b[k]!.time, s)) { k++; continue; }
        const a = k; let hi = -Infinity, lo = Infinity, pv = 0, vv = 0, sum = 0;
        while (k < b.length && inSession(b[k]!.time, s) && b[k]!.time - b[a]!.time < DAY) {
          hi = Math.max(hi, b[k]!.high); lo = Math.min(lo, b[k]!.low);
          const vol = b[k]!.volume ?? 1; pv += hlc3([b[k]!])[0]! * vol; vv += vol; sum += b[k]!.close;
          vwap[k] = vv ? pv / vv : null; k++;
        }
        const z = k - 1; const mean = sum / Math.max(1, z - a + 1);
        boxes.push({ left: a, right: z, top: hi, bottom: lo, bg: s.color, border: s.color.replace('0.08', '0.7'), text: name });
        if (bool(i.mean, true)) segs.push({ x1: a, y1: mean, x2: z, y2: mean, color: s.color.replace('0.08', '0.9'), width: 1, style: 'dashed' });
        if (bool(i.maxmin, true)) {
          segs.push({ x1: a, y1: hi, x2: z, y2: hi, color: s.color.replace('0.08', '0.9'), width: 1, style: 'solid' });
          segs.push({ x1: a, y1: lo, x2: z, y2: lo, color: s.color.replace('0.08', '0.9'), width: 1, style: 'solid' });
        }
        if (z >= b.length - 2 || (a <= b.length - 1 && z === b.length - 1)) dash.push(`${name} H ${hi} L ${lo}`);
      }
    }
    // Sydney daily divider = session-break main line
    const hits = sessionBreakBars(b, SESSION_BREAKS, cutoff);
    let hiAll = -Infinity, loAll = Infinity;
    for (const bar of b) { hiAll = Math.max(hiAll, bar.high); loAll = Math.min(loAll, bar.low); }
    for (const h of hits) {
      segs.push({ x1: h.index, y1: loAll, x2: h.index, y2: hiAll, color: h.color, width: h.main ? 2 : 1, style: h.main ? 'solid' : 'dashed', extend: 'both' });
      labels.push({ index: h.index, price: hiAll, text: h.main ? `Sydney · new day ${h.bd ?? ''}` : `${h.name} ${h.bd ?? ''}`, color: h.color, style: 'label_down' });
    }
    if (bool(i.dashboard, true) && dash.length)
      labels.push({ index: b.length - 1, price: hiAll, text: dash.join(' | '), color: '#ffffff', style: 'label_down' });
    return { boxes, segs, labels, plots: bool(i.vwap, true) ? [{ title: 'Session VWAP', values: vwap, color: C.orange, width: 1 }] : [] };
  },
};

export const SESSION_SPECS: Spec[] = [tradingSessions, luxSessions, sessionBreaks, twap, averageDailyRange, vwapAutoAnchored, relativeVolumeAtTime, sessionVolumeProfile, multiTimePeriod, visibleAveragePrice];
