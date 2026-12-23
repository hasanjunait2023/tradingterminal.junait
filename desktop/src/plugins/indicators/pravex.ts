// Boss's Pravex indicators, ported faithfully to native terminal specs (Indicators menu).
// Sources: ~/workspace/local-pc-manager-shakil/pravex/*.pravex.txt, identical to the finals zip
// Junait-Pravex-Indicators-Final-20261219.zip (checked byte-for-byte), plus
// ~/workspace/projects/pravex-indicator/ema-fx-strength-mtf.pravex (expanded back to the original
// Pine v5 scope: 8 currencies / 28 pairs, M1/M3/M15/H1/H4 — the terminal has no Pravex limit).
// HTF variants: Combined is the family final (chart candles + static panel); FarRight is its
// offset=150 preset and Fixed its heightMode='Fixed (x ATR)', the panel-only base is
// showStaticPanel with the chart candles toggled off. C1C4Advanced supersets C1C4.
// Honesty rules: FX/gold volume here is tick volume (a proxy, labelled as such); buy% is shown
// only on crypto symbols and only as a tick-rule estimate (no buy/sell split in bar data).
// Pravex alert() has no native channel: `alerts` inputs default OFF and, when Boss turns one on,
// paint a prominent label on the latest event instead of firing anything.
import { atr, bucketKeys, closes, ema, pivots, sma, stdev, type Bar } from './math.ts';
import { bool, C, num, str, type Box, type Label, type Marker, type Seg, type Spec, type Table } from './spec.ts';
import { adx, FX_PAIRS, fxStrength, tfLabel } from './trader.ts';

const DAY = 86_400_000;
const GOLD = '#d4a017';
const TEAL = '#00b8a9';
const GREEN_BG = 'rgba(8,153,129,0.55)';
const RED_BG = 'rgba(242,54,69,0.55)';
const GRAY_BG = 'rgba(120,123,134,0.35)';

export const compact = (v: number): string => {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(a >= 1e4 ? 0 : 1)}K`;
  return `${Math.round(v)}`;
};

const CRYPTO = /(BTC|ETH|SOL|XRP|DOGE|ADA|AVAX|LINK|DOT|MATIC|LTC|BCH|NEAR|UNI|ATOM|FIL|APT|ARB|OP|INJ|SUI|PEPE|SHIB|TRX|TON|USDT|USDC|PERP)/;
export const isCryptoSymbol = (symbol?: string): boolean => {
  if (!symbol) return false;
  const s = symbol.toUpperCase().replace(/[^A-Z]/g, '');
  if (/^(XAU|XAG|XPT|XPD)/.test(s)) return false;
  return CRYPTO.test(s);
};

/** Tick-rule buy share estimate per bar (crypto only; never shown for FX/gold). */
function buyShare(b: readonly Bar[], k: number): number {
  const x = b[k]!;
  const ref = x.close !== x.open ? x.open : k > 0 ? b[k - 1]!.close : x.open;
  return x.close > ref ? 1 : x.close < ref ? 0 : 0.5;
}

// Table cells never show a raw float: decimals follow the price magnitude
// (gold 2dp, FX majors 5dp), matching how the chart axis reads.
export function fmtPrice(v: number): string {
  const a = Math.abs(v);
  const dp = a >= 100 ? 2 : a >= 10 ? 3 : a >= 1 ? 4 : 5;
  return v.toFixed(dp);
}
const alertsInput = { key: 'alerts', title: 'Alerts (label on latest event)', type: 'bool' as const, defval: false };
const alertLabel = (index: number, price: number, text: string, color: string): Label =>
  ({ index, price, text, color, textColor: '#ffffff', style: 'label_left' });

/** Confirmed swing pivots: value + origin bar, known swingLen bars after the swing. */
function swings(b: readonly Bar[], len: number) {
  const phIdx = pivots(b.map((x) => x.high), len, len, true);
  const plIdx = pivots(b.map((x) => x.low), len, len, false);
  return {
    highs: phIdx.map((index) => ({ index, price: b[index]!.high })),
    lows: plIdx.map((index) => ({ index, price: b[index]!.low })),
  };
}
/** Last `count` swings confirmed at or before bar `at` (newest first). */
function confirmedAt(list: { index: number; price: number }[], len: number, at: number, count = 15) {
  const out: { index: number; price: number }[] = [];
  for (let k = list.length - 1; k >= 0 && out.length < count; k--) {
    if (list[k]!.index + len <= at) out.push(list[k]!);
  }
  return out;
}

/** Previous completed UTC day / week high-low from the chart's own bars. */
export function prevPeriod(b: readonly Bar[], unit: 'D' | 'W'): { high: number; low: number } | null {
  if (!b.length) return null;
  const keys = bucketKeys(b, unit);
  const cur = keys[keys.length - 1]!;
  let hi = -Infinity, lo = Infinity, seen = false;
  for (let k = b.length - 1; k >= 0; k--) {
    if (keys[k] === cur) continue;
    if (keys[k]! < cur - 1 && seen) break;
    if (keys[k] === cur - 1 || (unit === 'W' && !seen)) { hi = Math.max(hi, b[k]!.high); lo = Math.min(lo, b[k]!.low); seen = true; }
    else if (seen) break;
  }
  return seen ? { high: hi, low: lo } : null;
}

/** Pravex named sessions (JunaitSessions hours, UTC). Asia = Tokyo window. */
export const PRAVEX_SESSIONS = [
  { key: 'ny', name: 'New York', start: 13 * 60, end: 22 * 60, color: C.orange },
  { key: 'ld', name: 'London', start: 7 * 60, end: 16 * 60, color: C.blue },
  { key: 'tk', name: 'Tokyo', start: 0, end: 9 * 60, color: C.pink },
  { key: 'sy', name: 'Sydney', start: 21 * 60, end: 6 * 60, color: GOLD },
] as const;
type SessDef = (typeof PRAVEX_SESSIONS)[number];

const inWin = (t: number, s: { start: number; end: number }) => {
  const m = Math.floor((t % DAY) / 60_000);
  return s.start <= s.end ? m >= s.start && m < s.end : m >= s.start || m < s.end;
};

export interface SessInstance { a: number; z: number; open: number; high: number; low: number; close: number; volume: number; live: boolean }
export function sessionInstances(b: readonly Bar[], s: { start: number; end: number }): SessInstance[] {
  const out: SessInstance[] = [];
  let k = 0;
  while (k < b.length) {
    if (!inWin(b[k]!.time, s)) { k++; continue; }
    const a = k;
    let hi = -Infinity, lo = Infinity, vol = 0;
    while (k < b.length && inWin(b[k]!.time, s) && b[k]!.time - b[a]!.time < DAY) {
      hi = Math.max(hi, b[k]!.high); lo = Math.min(lo, b[k]!.low); vol += b[k]!.volume ?? 0; k++;
    }
    const z = k - 1;
    out.push({ a, z, open: b[a]!.open, high: hi, low: lo, close: b[z]!.close, volume: vol, live: z === b.length - 1 });
  }
  return out;
}
const latestSession = (b: readonly Bar[], s: SessDef) => sessionInstances(b, s).at(-1) ?? null;
export function sessionNameAt(t: number): string {
  const ld = inWin(t, PRAVEX_SESSIONS[1]), ny = inWin(t, PRAVEX_SESSIONS[0]), tk = inWin(t, PRAVEX_SESSIONS[2]);
  return ld && ny ? 'London+NY overlap' : ny ? 'New York' : ld ? 'London' : tk ? 'Asia (caution)' : 'Off-session';
}

// ---------------------------------------------------------------- HVN Visual
export const pravexHvn: Spec = {
  type: 'tt.pravex-hvn-visual', title: 'Junait HVN Visual (Pravex, tick-vol proxy)', short: 'HVN Visual', overlay: true,
  inputs: [
    { key: 'lookback', title: 'Lookback candles', type: 'int', defval: 100, min: 10, max: 500 },
    { key: 'bins', title: 'Price bins', type: 'int', defval: 40, min: 5, max: 100 },
    { key: 'thresholdPct', title: 'HVN threshold (% of POC volume)', type: 'float', defval: 60, min: 10, max: 100, step: 1 },
    { key: 'valueAreaPct', title: 'Value area %', type: 'float', defval: 70, min: 10, max: 100, step: 1 },
    { key: 'maxZones', title: 'Max HVN zones', type: 'int', defval: 3, min: 1, max: 10 },
    { key: 'showValueArea', title: 'Show value area (VAH/VAL)', type: 'bool', defval: true },
    { key: 'showLabels', title: 'Show volume / buy% labels', type: 'bool', defval: true },
  ],
  compute: (b, i, env) => {
    const n = b.length;
    if (!n) return {};
    const lookback = Math.min(num(i.lookback, 100), n);
    const bins = Math.max(5, Math.round(num(i.bins, 40)));
    const a0 = n - lookback;
    let top = -Infinity, bottom = Infinity;
    for (let k = a0; k < n; k++) { top = Math.max(top, b[k]!.high); bottom = Math.min(bottom, b[k]!.low); }
    const binSize = (top - bottom) / bins;
    if (!(binSize > 0)) return {};
    const vols = new Array<number>(bins).fill(0);
    const buys = new Array<number>(bins).fill(0);
    const crypto = isCryptoSymbol(env.symbol);
    for (let k = a0; k < n; k++) {
      const x = b[k]!;
      const v = x.volume ?? 0;
      const bv = crypto ? v * buyShare(b, k) : 0;
      const range = x.high - x.low;
      if (range > 0) {
        const b0 = Math.max(0, Math.min(bins - 1, Math.floor((x.low - bottom) / binSize)));
        const b1 = Math.max(0, Math.min(bins - 1, Math.floor((x.high - bottom) / binSize)));
        for (let bin = b0; bin <= b1; bin++) {
          const overlap = Math.min(x.high, bottom + (bin + 1) * binSize) - Math.max(x.low, bottom + bin * binSize);
          if (overlap > 0) { const share = overlap / range; vols[bin]! += v * share; buys[bin]! += bv * share; }
        }
      } else {
        const bin = Math.max(0, Math.min(bins - 1, Math.floor((x.close - bottom) / binSize)));
        vols[bin]! += v; buys[bin]! += bv;
      }
    }
    const smooth = vols.map((v, bin) => {
      const l = bin > 0 ? vols[bin - 1]! : 0, r = bin < bins - 1 ? vols[bin + 1]! : 0;
      const w = 2 + (bin > 0 ? 1 : 0) + (bin < bins - 1 ? 1 : 0);
      return (l + 2 * v + r) / w;
    });
    let pocBin = 0, pocVol = 0, totalVol = 0;
    smooth.forEach((v, bin) => { totalVol += v; if (v > pocVol) { pocVol = v; pocBin = bin; } });
    if (!(pocVol > 0 && totalVol > 0)) return {};
    const pocPrice = bottom + (pocBin + 0.5) * binSize;
    // value area: grow from POC, heavier side first, two bins at a time (source logic)
    let vaLo = pocBin, vaHi = pocBin, vaVol = smooth[pocBin]!;
    const vaTarget = (totalVol * num(i.valueAreaPct, 70)) / 100;
    while (vaVol < vaTarget && (vaLo > 0 || vaHi < bins - 1)) {
      const upVol = vaHi < bins - 1 ? smooth[vaHi + 1]! + (vaHi + 2 < bins ? smooth[vaHi + 2]! : 0) : -1;
      const downVol = vaLo > 0 ? smooth[vaLo - 1]! + (vaLo - 2 >= 0 ? smooth[vaLo - 2]! : 0) : -1;
      if (upVol >= downVol) { vaVol += smooth[vaHi + 1]! + (vaHi + 2 < bins ? smooth[vaHi + 2]! : 0); vaHi = Math.min(bins - 1, vaHi + 2); }
      else { vaVol += smooth[vaLo - 1]! + (vaLo - 2 >= 0 ? smooth[vaLo - 2]! : 0); vaLo = Math.max(0, vaLo - 2); }
    }
    const vah = bottom + (vaHi + 1) * binSize, val = bottom + vaLo * binSize;
    const hvnMin = (pocVol * num(i.thresholdPct, 60)) / 100;
    const shoulderMin = hvnMin * 0.8;
    const zones: { s: number; e: number; peak: number }[] = [];
    for (let bin = 0; bin < bins; bin++) {
      const l = bin > 0 ? smooth[bin - 1]! : -1, r = bin < bins - 1 ? smooth[bin + 1]! : -1;
      if (smooth[bin]! >= hvnMin && smooth[bin]! >= l && smooth[bin]! >= r && (smooth[bin]! > l || smooth[bin]! > r)) {
        let s = bin, e = bin;
        while (s > 0 && smooth[s - 1]! >= shoulderMin) s--;
        while (e < bins - 1 && smooth[e + 1]! >= shoulderMin) e++;
        zones.push({ s, e, peak: smooth[bin]! });
      }
    }
    const merged: typeof zones = [];
    for (const z of zones) {
      const last = merged.at(-1);
      if (last && z.s <= last.e + 1) { last.e = Math.max(last.e, z.e); last.peak = Math.max(last.peak, z.peak); }
      else merged.push({ ...z });
    }
    const kept = merged.sort((x, y) => y.peak - x.peak).slice(0, num(i.maxZones, 3)).sort((x, y) => x.s - y.s);
    const leftX = a0, rightX = n - 1 + 12;
    const boxes: Box[] = [], segs: Seg[] = [], labels: Label[] = [];
    const showLabels = bool(i.showLabels, true);
    const volTag = crypto ? '' : ' tick-vol';
    if (bool(i.showValueArea, true)) {
      boxes.push({ left: leftX, right: rightX, top: vah, bottom: val, bg: 'rgba(41,98,255,0.08)', border: 'rgba(41,98,255,0.25)' });
      segs.push({ x1: leftX, y1: vah, x2: rightX, y2: vah, color: C.blue, style: 'dashed', extend: 'right' });
      segs.push({ x1: leftX, y1: val, x2: rightX, y2: val, color: C.blue, style: 'dashed', extend: 'right' });
      if (showLabels) labels.push(
        { index: n + 13, price: vah, text: 'VAH', color: C.blue, style: 'label_left' },
        { index: n + 13, price: val, text: 'VAL', color: C.blue, style: 'label_left' });
    }
    for (const z of kept) {
      const zoneTop = bottom + (z.e + 1) * binSize, zoneBottom = bottom + z.s * binSize;
      let zoneVol = 0, zoneBuy = 0;
      for (let bin = z.s; bin <= z.e; bin++) { zoneVol += vols[bin]!; zoneBuy += buys[bin]!; }
      boxes.push({ left: leftX, right: rightX, top: zoneTop, bottom: zoneBottom, bg: 'rgba(212,160,23,0.22)', border: 'rgba(212,160,23,0.55)' });
      if (showLabels) {
        const txt = crypto && zoneVol > 0 ? `HVN ${compact(zoneVol)} B${Math.round((zoneBuy / zoneVol) * 100)}% est` : `HVN ${compact(zoneVol)}${volTag}`;
        labels.push({ index: n + 1, price: (zoneTop + zoneBottom) / 2, text: txt, color: 'rgba(212,160,23,0.65)', style: 'label_left' });
      }
    }
    segs.push({ x1: leftX, y1: pocPrice, x2: rightX, y2: pocPrice, color: GOLD, width: 2, extend: 'right' });
    if (showLabels) {
      const txt = crypto && vols[pocBin]! > 0 ? `POC ${compact(vols[pocBin]!)} B${Math.round((buys[pocBin]! / vols[pocBin]!) * 100)}% est` : `POC ${compact(vols[pocBin]!)}${volTag}`;
      labels.push({ index: n + 13, price: pocPrice, text: txt, color: GOLD, style: 'label_left' });
    }
    return { boxes, segs, labels };
  },
};

// ---------------------------------------------------------------- Heavy Absorption
export const pravexHeavyAbsorption: Spec = {
  type: 'tt.pravex-heavy-absorption', title: 'Junait Heavy Absorption (Pravex, tick-vol proxy)', short: 'Heavy Absorption', overlay: true,
  inputs: [
    { key: 'lookback', title: 'Volume lookback', type: 'int', defval: 100, min: 10, max: 500 },
    { key: 'sigma', title: 'Sigma (mean + sigma x stdev)', type: 'float', defval: 2.0, min: 0.5, max: 5.0, step: 0.1 },
    { key: 'wickRatio', title: 'Min wick ratio of range', type: 'float', defval: 0.35, min: 0.1, max: 0.9, step: 0.05 },
    { key: 'useDelta', title: 'Use delta confirmation (crypto only, tick-rule est)', type: 'bool', defval: false },
    alertsInput,
  ],
  compute: (b, i, env) => {
    const lookback = num(i.lookback, 100), sigma = num(i.sigma, 2), wick = num(i.wickRatio, 0.35);
    const vols = b.map((x) => x.volume ?? 0);
    const mean = sma(vols, lookback), sd = stdev(vols, lookback);
    const crypto = isCryptoSymbol(env.symbol);
    const markers: Marker[] = [];
    let lastEvent: { index: number; price: number; text: string; color: string } | null = null;
    for (let k = 1; k < b.length; k++) {
      const m = mean[k - 1], s = sd[k - 1];
      if (m == null || s == null || !(vols[k]! > m + sigma * s)) continue;
      const x = b[k]!;
      const range = x.high - x.low;
      if (!(range > 0)) continue;
      const topReject = (x.high - Math.max(x.open, x.close)) / range >= wick;
      const bottomReject = (Math.min(x.open, x.close) - x.low) / range >= wick;
      // delta confirmation only where a buy/sell split can be estimated (crypto); FX/gold never blocked
      const deltaOkBuy = !bool(i.useDelta, false) || !crypto || buyShare(b, k) > 0.5;
      const deltaOkSell = !bool(i.useDelta, false) || !crypto || buyShare(b, k) < 0.5;
      const mult = m > 0 ? vols[k]! / m : 0;
      if (topReject && deltaOkBuy) {
        markers.push({ index: k, position: 'aboveBar', shape: 'circle', color: C.green, text: compact(vols[k]!) });
        lastEvent = { index: k, price: x.high, text: `Heavy Absorption TOP ${mult.toFixed(1)}x avg (tick-vol proxy)`, color: C.green };
      }
      if (bottomReject && deltaOkSell) {
        markers.push({ index: k, position: 'belowBar', shape: 'circle', color: C.red, text: compact(vols[k]!) });
        lastEvent = { index: k, price: x.low, text: `Heavy Absorption BOTTOM ${mult.toFixed(1)}x avg (tick-vol proxy)`, color: C.red };
      }
    }
    const ev = lastEvent as { index: number; price: number; text: string; color: string } | null;
    const labels = bool(i.alerts, false) && ev ? [alertLabel(ev.index, ev.price, ev.text, ev.color)] : [];
    return { markers, labels };
  },
};

// ---------------------------------------------------------------- Liquidity All-in-One
export const pravexLiquidityAllInOne: Spec = {
  type: 'tt.pravex-liquidity-all-in-one', title: 'Junait Liquidity All-in-One (Pravex)', short: 'Liquidity AIO', overlay: true,
  inputs: [
    { key: 'showSweep', title: 'Liquidity sweep / grab marks', type: 'bool', defval: true },
    { key: 'showEqual', title: 'Equal High / Equal Low pools', type: 'bool', defval: true },
    { key: 'showTrendline', title: 'Trendline liquidity', type: 'bool', defval: false },
    { key: 'showSessions', title: 'Session High/Low (Asia/London/NY)', type: 'bool', defval: false },
    { key: 'showPrevDayWeek', title: 'Previous Day High/Low', type: 'bool', defval: true },
    { key: 'showPrevWeek', title: 'Previous Week High/Low', type: 'bool', defval: false },
    { key: 'showInducement', title: 'Inducement (IDM) marks', type: 'bool', defval: false },
    { key: 'showInfo', title: 'Info box (nearest liquidity)', type: 'bool', defval: false },
    alertsInput, // source defaulted alerts on; Boss rule: default OFF
    { key: 'swingLen', title: 'Swing length (candles each side)', type: 'int', defval: 10, min: 2, max: 20 },
    { key: 'eqTolAtr', title: 'Equal level tolerance (x ATR)', type: 'float', defval: 0.10, min: 0.01, max: 1.0, step: 0.01 },
    { key: 'lineLen', title: 'Level line length (candles back)', type: 'int', defval: 50, min: 20, max: 300 },
    { key: 'zoneStyle', title: 'Visual style', type: 'string', defval: 'Zones', options: ['Zones', 'Lines'] },
    { key: 'zoneHeightAtr', title: 'Zone height (x ATR)', type: 'float', defval: 0.20, min: 0.05, max: 1.0, step: 0.05 },
    { key: 'rightExtend', title: 'Extend zones right (bars)', type: 'int', defval: 20, min: 0, max: 100 },
  ],
  compute: (b, i) => {
    const n = b.length;
    if (!n) return {};
    const swingLen = num(i.swingLen, 10);
    const sw = swings(b, swingLen);
    const minor = swings(b, 2);
    const atrVals = atr(b, 14);
    const atrVal = atrVals.at(-1) ?? null;
    const tol = atrVal != null ? atrVal * num(i.eqTolAtr, 0.10) : null;
    const pd = prevPeriod(b, 'D'), pw = prevPeriod(b, 'W');
    const sess = { asia: latestSession(b, PRAVEX_SESSIONS[2]), london: latestSession(b, PRAVEX_SESSIONS[1]), newyork: latestSession(b, PRAVEX_SESSIONS[0]) };
    const lastClose = b[n - 1]!.close;
    const markers: Marker[] = [];
    let lastEvent: { index: number; price: number; text: string; color: string } | null = null;
    const mark = (k: number, text: string, color: string, above: boolean, alertText: string) => {
      markers.push({ index: k, position: above ? 'aboveBar' : 'belowBar', shape: 'circle', color, text });
      lastEvent = { index: k, price: above ? b[k]!.high : b[k]!.low, text: alertText, color };
    };
    // per-bar sweep/IDM scan against swings confirmed by that bar (no look-ahead)
    for (let k = 1; k < n; k++) {
      const ph = confirmedAt(sw.highs, swingLen, k, 2);
      const pl = confirmedAt(sw.lows, swingLen, k, 2);
      const lastPH = ph[0]?.price, lastPL = pl[0]?.price;
      const a = atrVals[k];
      const t = a != null ? a * num(i.eqTolAtr, 0.10) : null;
      const tl = (pts: { index: number; price: number }[]) =>
        pts.length > 1 && pts[0]!.index > pts[1]!.index
          ? pts[0]!.price + ((pts[0]!.price - pts[1]!.price) / (pts[0]!.index - pts[1]!.index)) * (k - pts[0]!.index) : null;
      const tlRes = tl(ph), tlSup = tl(pl);
      const x = b[k]!, p = b[k - 1]!;
      if (bool(i.showSweep, true)) {
        if (lastPH != null && x.high > lastPH && x.close < lastPH && p.high <= lastPH) mark(k, 'SWEEP', C.red, true, 'Liquidity SWEEP (buy-side taken): wick above swing high, closed back below. Watch bearish reversal.');
        if (lastPL != null && x.low < lastPL && x.close > lastPL && p.low >= lastPL) mark(k, 'SWEEP', C.green, false, 'Liquidity SWEEP (sell-side taken): wick below swing low, closed back above. Watch bullish reversal.');
        if (pd && x.high > pd.high && x.close < pd.high && p.high <= pd.high) mark(k, 'PDH SWEEP', C.orange, true, 'PDH sweep: previous day high taken, closed back below.');
        if (pd && x.low < pd.low && x.close > pd.low && p.low >= pd.low) mark(k, 'PDL SWEEP', C.orange, false, 'PDL sweep: previous day low taken, closed back above.');
      }
      if (bool(i.showTrendline, false)) {
        if (tlRes != null && x.high > tlRes && x.close < tlRes && p.high <= tlRes) mark(k, 'TL SWEEP', C.purple, true, 'Trendline liquidity sweep: wick through swing trendline, closed back inside.');
        if (tlSup != null && x.low < tlSup && x.close > tlSup && p.low >= tlSup) mark(k, 'TL SWEEP', C.purple, false, 'Trendline liquidity sweep: wick through swing trendline, closed back inside.');
      }
      if (bool(i.showInducement, false) && t != null) {
        const mph = confirmedAt(minor.highs, 2, k, 1)[0]?.price;
        const mpl = confirmedAt(minor.lows, 2, k, 1)[0]?.price;
        if (mph != null && lastPH != null && mph < lastPH - t && x.high > mph && x.close < mph && x.close < lastPH) mark(k, 'IDM', C.gray, true, 'Inducement swept: minor liquidity taken before the major pool — possible trap.');
        if (mpl != null && lastPL != null && mpl > lastPL + t && x.low < mpl && x.close > mpl && x.close > lastPL) mark(k, 'IDM', C.gray, false, 'Inducement swept: minor liquidity taken before the major pool — possible trap.');
      }
    }
    // zones at the live edge
    const ph = confirmedAt(sw.highs, swingLen, n - 1, 2);
    const pl = confirmedAt(sw.lows, swingLen, n - 1, 2);
    const eqh = tol != null && ph.length > 1 && Math.abs(ph[0]!.price - ph[1]!.price) <= tol;
    const eql = tol != null && pl.length > 1 && Math.abs(pl[0]!.price - pl[1]!.price) <= tol;
    const eqhPrice = eqh ? (ph[0]!.price + ph[1]!.price) / 2 : null;
    const eqlPrice = eql ? (pl[0]!.price + pl[1]!.price) / 2 : null;
    const leftX = n - 1 - num(i.lineLen, 50), rightX = n - 1 + num(i.rightExtend, 20);
    const zoneH = atrVal == null ? lastClose * 0.0004 : Math.min(atrVal * num(i.zoneHeightAtr, 0.20), lastClose * 0.0008);
    const half = Math.max(zoneH, lastClose * 0.0002) / 2;
    const boxes: Box[] = [], segs: Seg[] = [], labels: Label[] = [];
    const zone = (name: string, level: number | null | undefined, fromX: number, supply: boolean) => {
      if (level == null || !Number.isFinite(level)) return;
      const col = supply ? C.red : TEAL;
      if (str(i.zoneStyle, 'Zones') === 'Zones') boxes.push({ left: fromX, right: rightX, top: level + half, bottom: level - half, bg: supply ? 'rgba(242,54,69,0.16)' : 'rgba(0,184,169,0.16)', border: supply ? 'rgba(242,54,69,0.35)' : 'rgba(0,184,169,0.35)' });
      else segs.push({ x1: fromX, y1: level, x2: rightX, y2: level, color: col, style: 'dashed' });
      const swept = supply ? lastClose > level : lastClose < level;
      labels.push({ index: rightX - 2, price: level, text: swept ? `${name} swept` : name, color: col, style: 'label_left' });
    };
    if (bool(i.showEqual, true) && eqh) zone('EQH pool', eqhPrice, ph[1]!.index, true);
    if (bool(i.showEqual, true) && eql) zone('EQL pool', eqlPrice, pl[1]!.index, false);
    if (bool(i.showSessions, false)) {
      zone('Asia H', sess.asia?.high, leftX, true); zone('Asia L', sess.asia?.low, leftX, false);
      zone('London H', sess.london?.high, leftX, true); zone('London L', sess.london?.low, leftX, false);
      zone('NY H', sess.newyork?.high, leftX, true); zone('NY L', sess.newyork?.low, leftX, false);
    }
    if (bool(i.showPrevDayWeek, true)) { zone('PDH', pd?.high, leftX, true); zone('PDL', pd?.low, leftX, false); }
    if (bool(i.showPrevWeek, false)) { zone('PWH', pw?.high, leftX, true); zone('PWL', pw?.low, leftX, false); }
    if (bool(i.showTrendline, false)) {
      const ext = (pts: { index: number; price: number }[]) => pts.length > 1 && pts[0]!.index > pts[1]!.index
        ? { x1: pts[1]!.index, y1: pts[1]!.price, x2: rightX, y2: pts[0]!.price + ((pts[0]!.price - pts[1]!.price) / (pts[0]!.index - pts[1]!.index)) * (rightX - pts[0]!.index) } : null;
      const r = ext(ph), s = ext(pl);
      if (r) segs.push({ ...r, color: 'rgba(156,39,176,0.45)', style: 'dashed' });
      if (s) segs.push({ ...s, color: 'rgba(156,39,176,0.45)', style: 'dashed' });
    }
    let table: Table | undefined;
    if (bool(i.showInfo, false)) {
      const tlAt = (pts: { index: number; price: number }[]) => pts.length > 1 && pts[0]!.index > pts[1]!.index
        ? pts[0]!.price + ((pts[0]!.price - pts[1]!.price) / (pts[0]!.index - pts[1]!.index)) * (n - 1 - pts[0]!.index) : null;
      const above = [ph[0]?.price, eqhPrice, sess.asia?.high, sess.london?.high, sess.newyork?.high, pd?.high, pw?.high, tlAt(ph)]
        .filter((v): v is number => v != null && v > lastClose).sort((x, y) => x - y)[0];
      const below = [pl[0]?.price, eqlPrice, sess.asia?.low, sess.london?.low, sess.newyork?.low, pd?.low, pw?.low, tlAt(pl)]
        .filter((v): v is number => v != null && v < lastClose).sort((x, y) => y - x)[0];
      const last = markers.at(-1);
      const event = last && last.index === n - 1 ? (last.text === 'IDM' ? 'Inducement' : last.position === 'aboveBar' ? 'Buy-side sweep' : 'Sell-side sweep') : 'No live sweep';
      table = {
        position: 'bottom_right',
        rows: [
          ['Liquidity', sessionNameAt(b[n - 1]!.time).replace(' (caution)', '')],
          ['Above (buy-side)', above == null ? '-' : `${above}`],
          ['Below (sell-side)', below == null ? '-' : `${below}`],
          ['EQH / EQL', eqh || eql ? `${eqh ? 'EQH ' : ''}${eql ? 'EQL' : ''}`.trim() : 'none'],
          ['Event', event],
        ],
      };
    }
    const ev = lastEvent as { index: number; price: number; text: string; color: string } | null;
    if (bool(i.alerts, false) && ev) labels.push(alertLabel(ev.index, ev.price, ev.text, ev.color));
    return { markers, boxes, segs, labels, table };
  },
};

// ---------------------------------------------------------------- Liquidity Zones (historical)
export const pravexLiquidityZones: Spec = {
  type: 'tt.pravex-liquidity-zones', title: 'Junait Liquidity Zones (Pravex)', short: 'Liquidity Zones', overlay: true,
  inputs: [
    { key: 'showSwing', title: 'Swing High / Low zones (historical)', type: 'bool', defval: true },
    { key: 'showEqual', title: 'Equal High / Equal Low zones (historical)', type: 'bool', defval: true },
    { key: 'showPrevDay', title: 'Previous Day High / Low zones', type: 'bool', defval: true },
    { key: 'showSessions', title: 'Session High / Low zones', type: 'bool', defval: false },
    { key: 'showLabels', title: 'Small zone name (live zones only)', type: 'bool', defval: true },
    alertsInput,
    { key: 'swingLen', title: 'Swing length (candles each side)', type: 'int', defval: 10, min: 2, max: 20 },
    { key: 'maxZones', title: 'Historical zones each side', type: 'int', defval: 10, min: 2, max: 15 },
    { key: 'historyScan', title: 'Mitigation scan (candles back)', type: 'int', defval: 600, min: 100, max: 2000 },
    { key: 'eqTolAtr', title: 'Equal level tolerance (x ATR)', type: 'float', defval: 0.10, min: 0.01, max: 1.0, step: 0.01 },
    { key: 'zoneHeightAtr', title: 'Zone height (x ATR)', type: 'float', defval: 0.20, min: 0.05, max: 1.0, step: 0.05 },
    { key: 'rightExtend', title: 'Extend live zones right (bars)', type: 'int', defval: 30, min: 0, max: 100 },
    { key: 'backLen', title: 'PDH/PDL zone start (candles back)', type: 'int', defval: 60, min: 20, max: 300 },
  ],
  compute: (b, i) => {
    const n = b.length;
    if (!n) return {};
    const swingLen = num(i.swingLen, 10), maxZones = num(i.maxZones, 10);
    const sw = swings(b, swingLen);
    const ph = confirmedAt(sw.highs, swingLen, n - 1, 15);
    const pl = confirmedAt(sw.lows, swingLen, n - 1, 15);
    const atrVal = atr(b, 14).at(-1) ?? null;
    const tol = atrVal != null ? atrVal * num(i.eqTolAtr, 0.10) : null;
    const lastClose = b[n - 1]!.close;
    const zoneH = atrVal == null ? lastClose * 0.0004 : Math.min(atrVal * num(i.zoneHeightAtr, 0.20), lastClose * 0.0008);
    const half = Math.max(zoneH, lastClose * 0.0002) / 2;
    const rightX = n - 1 + num(i.rightExtend, 30);
    const boxes: Box[] = [], labels: Label[] = [];
    const hist = (name: string, level: number, fromX: number, scanFrom: number, supply: boolean) => {
      let endX = rightX, mitigated = false;
      const start = Math.max(scanFrom, n - 1 - num(i.historyScan, 600));
      for (let k = start; k < n && !mitigated; k++) {
        if (supply ? b[k]!.high >= level - half : b[k]!.low <= level + half) { endX = k; mitigated = true; }
      }
      boxes.push({
        left: fromX, right: endX, top: level + half, bottom: level - half,
        bg: supply ? `rgba(242,54,69,${mitigated ? 0.07 : 0.16})` : `rgba(0,184,169,${mitigated ? 0.07 : 0.16})`,
        border: supply ? `rgba(242,54,69,${mitigated ? 0.18 : 0.35})` : `rgba(0,184,169,${mitigated ? 0.18 : 0.35})`,
      });
      if (bool(i.showLabels, true) && !mitigated) labels.push({ index: rightX - 2, price: level, text: name, color: supply ? C.red : TEAL, style: 'label_left' });
    };
    const live = (name: string, level: number | null | undefined, supply: boolean) => {
      if (level == null || (supply ? lastClose >= level - half : lastClose <= level + half)) return;
      boxes.push({
        left: n - 1 - num(i.backLen, 60), right: rightX, top: level + half, bottom: level - half,
        bg: supply ? 'rgba(242,54,69,0.16)' : 'rgba(0,184,169,0.16)',
        border: supply ? 'rgba(242,54,69,0.35)' : 'rgba(0,184,169,0.35)',
      });
      if (bool(i.showLabels, true)) labels.push({ index: rightX - 2, price: level, text: name, color: supply ? C.red : TEAL, style: 'label_left' });
    };
    if (bool(i.showSwing, true)) {
      for (let k = 0; k < Math.min(maxZones, ph.length); k++) hist('Supply', ph[k]!.price, ph[k]!.index, ph[k]!.index + 1, true);
      for (let k = 0; k < Math.min(maxZones, pl.length); k++) hist('Demand', pl[k]!.price, pl[k]!.index, pl[k]!.index + 1, false);
    }
    if (bool(i.showEqual, true) && tol != null) {
      for (let k = 0; k < Math.min(maxZones - 1, ph.length - 1); k++) {
        if (Math.abs(ph[k]!.price - ph[k + 1]!.price) <= tol) hist('EQH', (ph[k]!.price + ph[k + 1]!.price) / 2, ph[k + 1]!.index, ph[k]!.index + 1, true);
      }
      for (let k = 0; k < Math.min(maxZones - 1, pl.length - 1); k++) {
        if (Math.abs(pl[k]!.price - pl[k + 1]!.price) <= tol) hist('EQL', (pl[k]!.price + pl[k + 1]!.price) / 2, pl[k + 1]!.index, pl[k]!.index + 1, false);
      }
    }
    if (bool(i.showPrevDay, true)) { const pd = prevPeriod(b, 'D'); live('PDH', pd?.high, true); live('PDL', pd?.low, false); }
    if (bool(i.showSessions, false)) {
      const asia = latestSession(b, PRAVEX_SESSIONS[2]), london = latestSession(b, PRAVEX_SESSIONS[1]), ny = latestSession(b, PRAVEX_SESSIONS[0]);
      live('Asia H', asia?.high, true); live('Asia L', asia?.low, false);
      live('London H', london?.high, true); live('London L', london?.low, false);
      live('NY H', ny?.high, true); live('NY L', ny?.low, false);
    }
    if (bool(i.alerts, false)) {
      const x = b[n - 1]!;
      if (ph[0] && x.high > ph[0].price && x.close < ph[0].price) labels.push(alertLabel(n - 1, x.high, `Supply zone swept near ${ph[0].price}`, C.red));
      if (pl[0] && x.low < pl[0].price && x.close > pl[0].price) labels.push(alertLabel(n - 1, x.low, `Demand zone swept near ${pl[0].price}`, TEAL));
    }
    return { boxes, labels };
  },
};

// ---------------------------------------------------------------- Sessions
const sessInputs = (key: string, name: string) => [
  { key: `${key}On`, title: `${name}: enable`, type: 'bool' as const, defval: true },
  { key: `${key}Range`, title: `${name}: range box`, type: 'bool' as const, defval: true },
  { key: `${key}Trend`, title: `${name}: trendline`, type: 'bool' as const, defval: false },
  { key: `${key}Mean`, title: `${name}: mean`, type: 'bool' as const, defval: false },
  { key: `${key}Vwap`, title: `${name}: VWAP (tick-vol proxy)`, type: 'bool' as const, defval: false },
  { key: `${key}MaxMin`, title: `${name}: max/min extend`, type: 'bool' as const, defval: false },
];
export const pravexSessions: Spec = {
  type: 'tt.pravex-sessions', title: 'Junait Sessions (Pravex)', short: 'Junait Sessions', overlay: true,
  inputs: [
    ...sessInputs('ny', 'New York 13:00-22:00 UTC'), ...sessInputs('ld', 'London 07:00-16:00 UTC'),
    ...sessInputs('tk', 'Tokyo 00:00-09:00 UTC'), ...sessInputs('sy', 'Sydney 21:00-06:00 UTC'),
    { key: 'rangeTransparency', title: 'Range transparency (0-100)', type: 'int', defval: 90, min: 0, max: 100 },
    { key: 'showOutline', title: 'Range outline', type: 'bool', defval: true },
    { key: 'showLabel', title: 'Range label', type: 'bool', defval: true },
    { key: 'extendBars', title: 'Max/min extend (bars)', type: 'int', defval: 60, min: 1, max: 500 },
    { key: 'showDashboard', title: 'Dashboard', type: 'bool', defval: false },
    { key: 'advancedDashboard', title: 'Dashboard advanced', type: 'bool', defval: false },
    { key: 'dashPos', title: 'Dashboard position', type: 'string', defval: 'Top Right', options: ['Top Right', 'Bottom Right', 'Bottom Left'] },
    { key: 'showDivider', title: 'Session divider dots', type: 'bool', defval: false },
    { key: 'showDayDivider', title: 'Daily divider', type: 'bool', defval: true },
  ],
  compute: (b, i) => {
    const n = b.length;
    if (!n) return {};
    const opacity = (100 - num(i.rangeTransparency, 90)) / 100;
    const boxes: Box[] = [], segs: Seg[] = [], labels: Label[] = [], markers: Marker[] = [];
    const rgba = (hex: string, a: number) => {
      const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), bl = parseInt(hex.slice(5, 7), 16);
      return `rgba(${r},${g},${bl},${a})`;
    };
    const dashRows: string[][] = [];
    const dashColors: Array<Array<string | null>> = [];
    const advanced = bool(i.advancedDashboard, false);
    if (advanced) { dashRows.push(['Session', 'Status', 'Trend', 'Volume (tick)', 'Range']); dashColors.push([null, null, null, null, null]); }
    else { dashRows.push(['Session', 'Status']); dashColors.push([null, null]); }
    for (const s of PRAVEX_SESSIONS) {
      const enabled = bool(i[`${s.key}On`], true);
      const instances = sessionInstances(b, s);
      const latest = instances.at(-1);
      const isOpen = !!latest?.live;
      if (enabled) {
        // perf cap: last 60 instances per session (source draws the loaded chart; no per-tick cost)
        for (const inst of instances.slice(-60)) {
          if (bool(i[`${s.key}Range`], true)) {
            boxes.push({ left: inst.a, right: inst.z, top: inst.high, bottom: inst.low, bg: rgba(s.color, opacity), border: bool(i.showOutline, true) ? rgba(s.color, 0.6) : undefined, text: bool(i.showLabel, true) ? s.name : undefined });
          }
          const count = inst.z - inst.a + 1;
          if (bool(i[`${s.key}Trend`], false) || bool(i[`${s.key}Mean`], false) || bool(i[`${s.key}Vwap`], false)) {
            let sumC = 0, sumCV = 0, sumV = 0, sumW = 0;
            for (let k = inst.a; k <= inst.z; k++) {
              const v = b[k]!.volume ?? 0;
              sumC += b[k]!.close; sumCV += b[k]!.close * v; sumV += v; sumW += b[k]!.close * (inst.z - k + 1);
            }
            const mean = sumC / count;
            if (bool(i[`${s.key}Mean`], false)) segs.push({ x1: inst.a, y1: mean, x2: inst.z, y2: mean, color: s.color, style: 'dashed' });
            if (bool(i[`${s.key}Vwap`], false) && sumV > 0) segs.push({ x1: inst.a, y1: sumCV / sumV, x2: inst.z, y2: sumCV / sumV, color: s.color, width: 2, style: 'dotted' });
            if (bool(i[`${s.key}Trend`], false) && count > 1) {
              const wAvg = sumW / ((count * (count + 1)) / 2);
              segs.push({ x1: inst.a, y1: 4 * mean - 3 * wAvg, x2: inst.z, y2: 3 * wAvg - 2 * mean, color: s.color, width: 2 });
            }
          }
          if (bool(i[`${s.key}MaxMin`], false)) {
            segs.push({ x1: inst.z, y1: inst.high, x2: inst.z + num(i.extendBars, 60), y2: inst.high, color: s.color });
            segs.push({ x1: inst.z, y1: inst.low, x2: inst.z + num(i.extendBars, 60), y2: inst.low, color: s.color });
          }
        }
        if (bool(i.showDivider, false)) {
          for (let k = 0; k < n; k++) if (inWin(b[k]!.time, s)) markers.push({ index: k, position: 'belowBar', shape: 'circle', color: s.color, text: '.' });
        }
      }
      const status = enabled ? (isOpen ? 'Active' : 'Inactive') : 'Disabled';
      const statusBg = enabled ? (isOpen ? GREEN_BG : RED_BG) : GRAY_BG;
      if (advanced) {
        const trend = !latest ? '-' : latest.close >= latest.open ? 'Bullish' : 'Bearish';
        const pct = latest && b[n - 1]!.close > 0 ? `${(((latest.high - latest.low) / b[n - 1]!.close) * 100).toFixed(2)}%` : '-';
        dashRows.push([s.name, status, trend, latest ? compact(latest.volume) : '-', pct]);
        dashColors.push([null, statusBg, trend === 'Bullish' ? GREEN_BG : trend === 'Bearish' ? RED_BG : GRAY_BG, null, null]);
      } else {
        dashRows.push([s.name, status]);
        dashColors.push([null, statusBg]);
      }
    }
    if (bool(i.showDayDivider, true)) {
      const atrVals = atr(b, 14);
      const keys = bucketKeys(b, 'D');
      const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
      for (let k = 1; k < n; k++) {
        if (keys[k] === keys[k - 1]) continue;
        const pad = atrVals[k] != null ? atrVals[k]! * 8 : b[k]!.close * 0.01;
        segs.push({ x1: k, y1: b[k]!.high + pad, x2: k, y2: b[k]!.low - pad, color: C.gray, style: 'dashed' });
        labels.push({ index: k, price: b[k]!.high + pad, text: names[new Date(b[k]!.time).getUTCDay()]!, color: C.gray, style: 'label_left' });
      }
    }
    const pos = str(i.dashPos, 'Top Right');
    const table: Table | undefined = bool(i.showDashboard, false)
      ? { position: pos === 'Bottom Right' ? 'bottom_right' : pos === 'Bottom Left' ? 'bottom_left' : 'top_right', rows: dashRows, colors: dashColors }
      : undefined;
    return { boxes, segs, labels, markers, table };
  },
};

// ---------------------------------------------------------------- HTF Candles (Combined family)
const TF_MS: Record<string, number> = { '1': 60_000, '3': 180_000, '5': 300_000, '15': 900_000, '30': 1_800_000, '60': 3_600_000, '240': 14_400_000, '1D': DAY, '1W': 7 * DAY, '1M': 30 * DAY };
const seriesOf = (env: { series: Record<string, Bar[]> }, tf: string) =>
  Object.entries(env.series).find(([k]) => k.endsWith(`|${tf}`))?.[1] ?? [];
const minsLeft = (live: Bar | undefined, tf: string) => {
  if (!live) return 0;
  const span = TF_MS[tf] ?? 3_600_000;
  return Math.max(0, Math.min(span, live.time + span - Date.now()) / 60_000);
};

export const pravexHtfCandles: Spec = {
  type: 'tt.pravex-htf-candles', title: 'Junait HTF Candles (Pravex Combined)', short: 'HTF Candles', overlay: true, refreshMs: 30_000,
  inputs: [
    { key: 'show15', title: 'Show 15m candle', type: 'bool', defval: true },
    { key: 'show1h', title: 'Show 1H candle', type: 'bool', defval: true },
    { key: 'show4h', title: 'Show 4H candle', type: 'bool', defval: true },
    { key: 'showInfo', title: 'Show change % and time left', type: 'bool', defval: true },
    { key: 'offset', title: 'Gap from last candle (bars; FarRight = 150)', type: 'int', defval: 18, min: 1, max: 500 },
    { key: 'candleWidth', title: 'HTF candle width (bars)', type: 'int', defval: 6, min: 2, max: 20 },
    { key: 'gap', title: 'Gap between HTF candles (bars)', type: 'int', defval: 8, min: 1, max: 20 },
    { key: 'showStaticPanel', title: 'Show static right-side panel', type: 'bool', defval: true },
    { key: 'rowsN', title: 'Static panel mini candle height (rows)', type: 'int', defval: 9, min: 5, max: 15 },
    { key: 'heightMode', title: 'Candle height (Fixed = JunaitHTFCandlesFixed)', type: 'string', defval: 'Real price', options: ['Real price', 'Fixed (x ATR)'] },
    { key: 'heightMult', title: 'Fixed height (x ATR)', type: 'float', defval: 8, min: 2, max: 30, step: 0.5 },
  ],
  series: (_i, chart) => ['15', '60', '240'].filter((tf) => tf !== chart.timeframe).map((tf) => ({ symbol: chart.symbol, timeframe: tf })),
  compute: (b, i, env) => {
    const n = b.length;
    if (!n) return {};
    const frames = [
      { tf: '15', name: '15m', show: bool(i.show15, true) },
      { tf: '60', name: '1H', show: bool(i.show1h, true) },
      { tf: '240', name: '4H', show: bool(i.show4h, true) },
    ].map((f) => ({ ...f, live: (f.tf === env.timeframe ? b : seriesOf(env, f.tf)).at(-1) }));
    const boxes: Box[] = [], segs: Seg[] = [], labels: Label[] = [];
    const width = num(i.candleWidth, 6), slot = width + num(i.gap, 8);
    const firstCenter = n - 1 + num(i.offset, 18) + width / 2;
    const fixed = str(i.heightMode, 'Real price').startsWith('Fixed');
    const atrVal = atr(b, 14).at(-1) ?? null;
    const heightPrice = atrVal == null ? b[n - 1]!.close * 0.002 : atrVal * num(i.heightMult, 8);
    const price = b[n - 1]!.close;
    frames.forEach((f, k) => {
      if (!f.show || !f.live) return;
      const { open: o, high: h, low: l, close: c } = f.live;
      const bull = c >= o, col = bull ? C.green : C.red;
      const centerX = firstCenter + k * slot;
      let wickTop = h, wickBottom = l, bodyTop = Math.max(o, c), bodyBottom = Math.min(o, c);
      if (fixed && h > l) {
        const scale = heightPrice / (h - l);
        wickTop = price + (h - c) * scale; wickBottom = price - (c - l) * scale;
        bodyTop = price + (Math.max(o, c) - c) * scale; bodyBottom = price - (c - Math.min(o, c)) * scale;
        const minBody = heightPrice * 0.04;
        if (bodyTop - bodyBottom < minBody) { bodyTop += minBody / 2; bodyBottom -= minBody / 2; }
      } else {
        const tiny = (h - l) * 0.01;
        if (bodyTop - bodyBottom < tiny) { bodyTop += tiny / 2; bodyBottom -= tiny / 2; }
      }
      segs.push({ x1: centerX, y1: wickTop, x2: centerX, y2: wickBottom, color: col, width: 2 });
      boxes.push({ left: centerX - width / 2, right: centerX + width / 2, top: bodyTop, bottom: bodyBottom, bg: col, border: col });
      labels.push({ index: centerX, price: wickTop, text: f.name, color: col, style: 'label_left' });
      if (bool(i.showInfo, true)) {
        const chg = o > 0 ? ((c - o) / o) * 100 : 0;
        labels.push({ index: centerX, price: wickBottom, text: `${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%  ${Math.round(minsLeft(f.live, f.tf))}m left`, color: col, style: 'label_left' });
      }
    });
    let table: Table | undefined;
    if (bool(i.showStaticPanel, true)) {
      const rowsN = Math.round(num(i.rowsN, 9));
      const rows: string[][] = [frames.map((f) => f.name)];
      const colors: Array<Array<string | null>> = [frames.map((f) => (f.live ? (f.live.close >= f.live.open ? GREEN_BG : RED_BG) : GRAY_BG))];
      for (let r = 0; r < rowsN; r++) {
        rows.push(frames.map((f) => {
          if (!f.live) return '·';
          const { open: o, high: h, low: l, close: c } = f.live;
          const range = h - l;
          const topFrac = range > 0 ? (h - Math.max(o, c)) / range : 0.5;
          const botFrac = range > 0 ? (h - Math.min(o, c)) / range : 0.5;
          const center = (r + 0.5) / rowsN;
          return center >= topFrac && center <= botFrac ? '█' : '│';
        }));
        colors.push(frames.map((f) => (!f.live ? null : f.live.close >= f.live.open ? 'rgba(8,153,129,0.35)' : 'rgba(242,54,69,0.35)')));
      }
      if (bool(i.showInfo, true)) {
        rows.push(frames.map((f) => (f.live && f.live.open > 0 ? `${(((f.live.close - f.live.open) / f.live.open) * 100).toFixed(2)}%` : '-')));
        colors.push(frames.map(() => null));
        rows.push(frames.map((f) => `${Math.round(minsLeft(f.live, f.tf))}m left`));
        colors.push(frames.map(() => null));
        rows.push(frames.map((f) => (f.live ? fmtPrice(f.live.close) : '-')));
        colors.push(frames.map(() => null));
      }
      table = { position: 'middle_right', rows, colors };
    }
    return { boxes, segs, labels, table };
  },
};

// ---------------------------------------------------------------- HTF Candles C1-C4 Advanced
export function autoHtfFrame(timeframe: string): string {
  const mins = (TF_MS[timeframe] ?? 60_000) / 60_000;
  return mins <= 1 ? '15' : mins <= 3 ? '30' : mins <= 5 ? '60' : mins <= 15 ? '240' : mins <= 60 ? '1D' : mins <= 240 ? '1W' : '1M';
}
export interface C1C4Stage { stage: string; dir: 'Bullish' | 'Bearish' | ''; at: number }
export function c1c4Stage(closed: Bar[], live: Bar | undefined, cisdBull: boolean, cisdBear: boolean): C1C4Stage {
  // closed oldest-first; index 6 = last closed (C2 candidate), 5 = C1, 4 = before C1; live = forming
  const c5 = closed[4], c6 = closed[5], c7 = closed[6];
  let stage = '', dir: C1C4Stage['dir'] = '', at = -1;
  if (!c6 || !c7) return { stage, dir, at };
  const bullC2 = c7.low < c6.low && c7.close > c6.low;
  const bearC2 = c7.high > c6.high && c7.close < c6.high;
  if (bullC2 && (cisdBull || c7.close > c6.high)) { stage = 'C2'; dir = 'Bullish'; at = 6; }
  if (bearC2 && (cisdBear || c7.close < c6.low)) { stage = 'C2'; dir = 'Bearish'; at = 6; }
  if (c5 && live) {
    if (c6.low < c5.low && c6.close > c5.low && live.low >= c6.low) {
      stage = c7.close > c6.high ? 'C4' : 'C3'; dir = 'Bullish'; at = 7;
      if (stage === 'C4' && live.low < c7.low) stage = 'XC4';
    }
    if (c6.high > c5.high && c6.close < c5.high && live.high <= c6.high) {
      stage = c7.close < c6.low ? 'C4' : 'C3'; dir = 'Bearish'; at = 7;
      if (stage === 'C4' && live.high > c7.high) stage = 'XC4';
    }
  }
  return { stage, dir, at };
}

export const pravexHtfC1C4: Spec = {
  type: 'tt.pravex-htf-c1c4-advanced', title: 'Junait HTF Candles C1-C4 Advanced (Pravex)', short: 'HTF C1-C4', overlay: true, refreshMs: 30_000,
  inputs: [
    { key: 'mode', title: 'Timeframes', type: 'string', defval: 'Auto', options: ['Auto', 'Custom'] },
    { key: 'customFrame', title: 'Custom HTF', type: 'string', defval: '240', options: ['15', '30', '60', '240', '1D', '1W', '1M'] },
    { key: 'bias', title: 'Bias', type: 'string', defval: 'Neutral', options: ['Neutral', 'Bullish', 'Bearish'] },
    { key: 'count', title: 'HTF candles shown', type: 'int', defval: 4, min: 2, max: 8 },
    { key: 'offset', title: 'Gap from last candle (bars)', type: 'int', defval: 8, min: 1, max: 60 },
    { key: 'candleWidth', title: 'HTF candle width (bars)', type: 'int', defval: 6, min: 2, max: 20 },
    { key: 'gap', title: 'Gap between HTF candles (bars)', type: 'int', defval: 4, min: 1, max: 20 },
    { key: 'hideCandles', title: 'Hide candles (lines stay)', type: 'bool', defval: false },
    { key: 'showOpenLine', title: 'Open line', type: 'bool', defval: true },
    { key: 'showEq', title: 'Previous EQ (50%)', type: 'bool', defval: true },
    { key: 'showSweepLine', title: 'C1 sweep line', type: 'bool', defval: true },
    { key: 'showHiLo', title: 'High & low lines', type: 'bool', defval: false },
    { key: 'showLabels', title: 'C2 / C3 / C4 labels', type: 'bool', defval: true },
    { key: 'showInfo', title: 'Info box', type: 'bool', defval: true },
    { key: 'cisdLookback', title: 'CISD lookback (chart candles)', type: 'int', defval: 30, min: 5, max: 200 },
    { key: 'showConfluence', title: 'Multi-TF confluence (15m/1H/4H)', type: 'bool', defval: true },
    { key: 'showScore', title: 'Sweep quality score', type: 'bool', defval: true },
    { key: 'showSession', title: 'Session label', type: 'bool', defval: true },
    { key: 'showLevels', title: 'Invalidation + target lines', type: 'bool', defval: true },
    alertsInput,
  ],
  series: (i, chart) => {
    const frame = str(i.mode, 'Auto') === 'Auto' ? autoHtfFrame(chart.timeframe) : str(i.customFrame, '240');
    return [...new Set([frame, '15', '60', '240'])].filter((tf) => tf !== chart.timeframe).map((tf) => ({ symbol: chart.symbol, timeframe: tf }));
  },
  compute: (b, i, env) => {
    const n = b.length;
    if (!n) return {};
    const frame = str(i.mode, 'Auto') === 'Auto' ? autoHtfFrame(env.timeframe) : str(i.customFrame, '240');
    const htf = frame === env.timeframe ? b : seriesOf(env, frame);
    if (htf.length < 3) return { table: { position: 'top_right', rows: [['HTF C1-C4', tfLabel(frame)], ['Stage', 'loading HTF data']] } };
    const live = htf.at(-1)!;
    const closedAll = htf.slice(0, -1);
    const closed = closedAll.slice(-7); // oldest first; pad handled by stage guards
    while (closed.length < 7) closed.unshift(closed[0] ?? live);
    const all = [...closed, live]; // index 7 = live
    // CISD on chart timeframe
    let downBodyTop: number | null = null, upBodyBottom: number | null = null;
    const lb = Math.min(num(i.cisdLookback, 30), n - 1);
    for (let k = n - 1 - lb; k < n - 1; k++) {
      const x = b[k]!;
      if (x.close < x.open) downBodyTop = downBodyTop == null ? Math.max(x.open, x.close) : Math.max(downBodyTop, Math.max(x.open, x.close));
      if (x.close > x.open) upBodyBottom = upBodyBottom == null ? Math.min(x.open, x.close) : Math.min(upBodyBottom, Math.min(x.open, x.close));
    }
    const price = b[n - 1]!.close;
    const cisdBull = downBodyTop != null && price > downBodyTop;
    const cisdBear = upBodyBottom != null && price < upBodyBottom;
    const { stage, dir, at } = c1c4Stage(closed, live, cisdBull, cisdBear);
    const bias = str(i.bias, 'Neutral');
    const shown = stage !== '' && (dir === 'Bullish' ? bias !== 'Bearish' : bias !== 'Bullish');
    const c5 = closed[4]!, c6 = closed[5]!, c7 = closed[6]!;
    // confluence 15m/1H/4H: last closed vs the one before it
    const dirFor = (tf: string) => {
      const s = tf === env.timeframe ? b : seriesOf(env, tf);
      if (s.length < 3) return 0;
      const prev = s.at(-3)!, last = s.at(-2)!;
      if (last.low < prev.low && last.close > prev.low) return 1;
      if (last.high > prev.high && last.close < prev.high) return -1;
      return 0;
    };
    const dirs = [dirFor('15'), dirFor('60'), dirFor('240')];
    const sign = dir === 'Bullish' ? 1 : dir === 'Bearish' ? -1 : 0;
    const confCount = sign === 0 ? 0 : dirs.filter((d) => d === sign).length;
    const dirTxt = (d: number) => (d === 1 ? 'Bull' : d === -1 ? 'Bear' : '-');
    // sweep quality score 0-100 (source weights; volume = tick-vol proxy on FX/gold)
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
    let score = 0;
    const c1Range = c6.high - c6.low, c2Range = c7.high - c7.low;
    if (dir && c1Range > 0 && c2Range > 0) {
      const bull = dir === 'Bullish';
      const sweepDepth = clamp((bull ? c6.low - c7.low : c7.high - c6.high) / c1Range, 0, 0.5) / 0.5;
      const closePos = clamp((bull ? c7.close - c6.low : c6.high - c7.close) / c1Range, 0, 1);
      const wick = clamp((bull ? Math.min(c7.open, c7.close) - c7.low : c7.high - Math.max(c7.open, c7.close)) / c2Range, 0, 0.6) / 0.6;
      const volPart = !(c6.volume && c7.volume) ? 0.5 : clamp(c7.volume / c6.volume, 0, 2) / 2;
      score = Math.round(sweepDepth * 30 + closePos * 30 + wick * 20 + volPart * 20);
    }
    const inval = dir === 'Bullish' ? c7.low : c7.high;
    const targetEq = (c6.high + c6.low) / 2;
    const targetFar = dir === 'Bullish' ? c6.high : c6.low;
    const risk = Math.abs(price - inval);
    const rr = (t: number) => (risk > 0 ? Math.abs(t - price) / risk : 0);
    const boxes: Box[] = [], segs: Seg[] = [], labels: Label[] = [];
    const count = Math.round(num(i.count, 4)), width = num(i.candleWidth, 6), slot = width + num(i.gap, 4);
    const firstCenter = n - 1 + num(i.offset, 8) + width / 2;
    const startAt = 8 - count;
    if (!bool(i.hideCandles, false)) {
      for (let k = 0; k < count; k++) {
        const x = all[startAt + k]!;
        const bull = x.close >= x.open, col = bull ? C.green : C.red, isLive = startAt + k === 7;
        let bodyTop = Math.max(x.open, x.close), bodyBottom = Math.min(x.open, x.close);
        const tiny = (x.high - x.low) * 0.01;
        if (bodyTop - bodyBottom < tiny) { bodyTop += tiny / 2; bodyBottom -= tiny / 2; }
        const centerX = firstCenter + k * slot;
        segs.push({ x1: centerX, y1: x.high, x2: centerX, y2: x.low, color: col, width: 2, style: isLive ? 'dashed' : 'solid' });
        boxes.push({ left: centerX - width / 2, right: centerX + width / 2, top: bodyTop, bottom: bodyBottom, bg: isLive ? (bull ? 'rgba(8,153,129,0.45)' : 'rgba(242,54,69,0.45)') : col, border: col });
        if (bool(i.showHiLo, false) && !isLive) {
          segs.push({ x1: n - 61, y1: x.high, x2: centerX + width / 2, y2: x.high, color: col, style: 'dotted' });
          segs.push({ x1: n - 61, y1: x.low, x2: centerX + width / 2, y2: x.low, color: col, style: 'dotted' });
        }
      }
    }
    const rightEdge = firstCenter + count * slot;
    if (bool(i.showOpenLine, true)) segs.push({ x1: n - 61, y1: live.open, x2: rightEdge, y2: live.open, color: C.gray, style: 'dashed' });
    if (bool(i.showEq, true) && stage === '') segs.push({ x1: n - 61, y1: (c7.high + c7.low) / 2, x2: rightEdge, y2: (c7.high + c7.low) / 2, color: C.blue, style: 'dotted' });
    if (bool(i.showSweepLine, true) && shown) {
      const lvl = dir === 'Bullish' ? (stage === 'C2' ? c6.low : c5.low) : (stage === 'C2' ? c6.high : c5.high);
      segs.push({ x1: n - 61, y1: lvl, x2: rightEdge, y2: lvl, color: C.orange, style: 'dashed' });
    }
    if (bool(i.showLevels, true) && shown) {
      segs.push({ x1: n - 61, y1: inval, x2: rightEdge, y2: inval, color: C.red, width: 2 });
      segs.push({ x1: n - 61, y1: targetEq, x2: rightEdge, y2: targetEq, color: C.blue, style: 'dotted' });
      segs.push({ x1: n - 61, y1: targetFar, x2: rightEdge, y2: targetFar, color: C.green, width: 2, style: 'dashed' });
      labels.push(
        { index: n + 1, price: inval, text: 'Invalidation', color: C.red, style: 'label_left' },
        { index: n + 1, price: targetEq, text: 'Target EQ', color: C.blue, style: 'label_left' },
        { index: n + 1, price: targetFar, text: 'Target C1 extreme', color: C.green, style: 'label_left' });
    }
    if (bool(i.showLabels, true) && shown && at >= startAt) {
      const centerX = firstCenter + (at - startAt) * slot;
      labels.push({ index: centerX, price: dir === 'Bullish' ? all[at]!.high : all[at]!.low, text: stage, color: dir === 'Bullish' ? C.green : C.red, style: 'label_left' });
    }
    if (bool(i.alerts, false) && shown && (stage === 'C2' || stage === 'C4')) {
      labels.push(alertLabel(n - 1, price, stage === 'C2'
        ? `HTF C1-C4: ${dir} C2 (${tfLabel(frame)}). C2 swept C1 and closed back inside.`
        : `HTF C1-C4: ${dir} C4 continuation (${tfLabel(frame)}).`, dir === 'Bullish' ? C.green : C.red));
    }
    const table: Table | undefined = bool(i.showInfo, true) ? {
      position: 'top_right',
      rows: [
        ['HTF C1-C4', tfLabel(frame)],
        ['Pair', `${tfLabel(env.timeframe)} -> ${tfLabel(frame)}`],
        ['Close in', `${Math.round(minsLeft(live, frame))} min`],
        ['Stage', shown ? `${dir} ${stage}` : 'No live setup'],
        ['Confluence', bool(i.showConfluence, true) ? `${confCount}/3  15m ${dirTxt(dirs[0]!)} 1H ${dirTxt(dirs[1]!)} 4H ${dirTxt(dirs[2]!)}` : '-'],
        ['Sweep score', bool(i.showScore, true) ? (stage ? `${score}/100` : '-') : '-'],
        ['Session', bool(i.showSession, true) ? sessionNameAt(b[n - 1]!.time) : '-'],
        ['R:R', bool(i.showLevels, true) ? (stage ? `EQ ${rr(targetEq).toFixed(1)}R  Far ${rr(targetFar).toFixed(1)}R` : '-') : '-'],
      ],
    } : undefined;
    return { boxes, segs, labels, table };
  },
};

// ---------------------------------------------------------------- EMA + FX Strength + MTF Mini Panel
// Original Pine v5 scope (REQUEST-20261219): 8 currencies from 28 pairs, 1H close vs EMA200,
// tiers >=5 STRONG / >=2 MID STRONG / >-2 NEUTRAL / >-5 MID WEAK / else WEAK; mini panel
// M1/M3/M15/H1/H4 vs EMA200, ADX(14) on 15m, BUY score>=3 + H1/H4 up + ADX>=20 (SELL mirror).
const FLAGS: Record<string, string> = { USD: '🇺🇸 USD', EUR: '🇪🇺 EUR', GBP: '🇬🇧 GBP', JPY: '🇯🇵 JPY', AUD: '🇦🇺 AUD', NZD: '🇳🇿 NZD', CAD: '🇨🇦 CAD', CHF: '🇨🇭 CHF' };
export const strengthTier = (score: number) =>
  score >= 5 ? '🟢 STRONG' : score >= 2 ? '🟠 MID STRONG' : score > -2 ? '🟡 NEUTRAL' : score > -5 ? '🟤 MID WEAK' : '🔴 WEAK';
const tierBg = (score: number) =>
  score >= 5 ? 'rgba(0,145,80,0.75)' : score >= 2 ? 'rgba(220,125,20,0.75)' : score > -2 ? 'rgba(190,160,0,0.65)' : score > -5 ? 'rgba(125,90,65,0.75)' : 'rgba(190,40,50,0.75)';
const posOf = (v: string): Table['position'] =>
  v === 'top left' ? 'top_left' : v === 'bottom right' ? 'bottom_right' : v === 'bottom left' ? 'bottom_left' : 'top_right';

export const pravexEmaFxMtf: Spec = {
  type: 'tt.pravex-ema-fx-mtf', title: 'EMA + FX Strength + MTF Mini Panel (Pravex)', short: 'EMA+FX+MTF', overlay: true, refreshMs: 60_000,
  inputs: [
    { key: 'showEMA', title: 'Show EMA Lines', type: 'bool', defval: true },
    { key: 'ema9Len', title: 'EMA 9', type: 'int', defval: 9, min: 1 },
    { key: 'ema15Len', title: 'EMA 15', type: 'int', defval: 15, min: 1 },
    { key: 'ema100Len', title: 'EMA 100', type: 'int', defval: 100, min: 1 },
    { key: 'ema200Len', title: 'EMA 200', type: 'int', defval: 200, min: 1 },
    { key: 'showBoard', title: 'Show Strength Board', type: 'bool', defval: true },
    { key: 'sessionName', title: 'Session Name', type: 'string', defval: 'London', options: ['Asian', 'London', 'New York'] },
    { key: 'boardPos', title: 'Strength Board Position', type: 'string', defval: 'top right', options: ['top right', 'top left', 'bottom right', 'bottom left'] },
    { key: 'showMini', title: 'Show Mini Panel', type: 'bool', defval: true },
    { key: 'miniPos', title: 'Mini Panel Position', type: 'string', defval: 'top left', options: ['top left', 'top right', 'bottom left', 'bottom right'] },
    { key: 'miniEmaLen', title: 'Trend EMA Length', type: 'int', defval: 200, min: 2 },
    { key: 'adxLen', title: 'ADX Length', type: 'int', defval: 14, min: 2 },
    { key: 'adxThreshold', title: 'ADX Trend Threshold', type: 'float', defval: 20, min: 1 },
  ],
  series: (_i, chart) => {
    const prefix = chart.symbol.includes(':') ? chart.symbol.slice(0, chart.symbol.lastIndexOf(':') + 1) : '';
    const want = FX_PAIRS.map((p) => ({ symbol: prefix + p, timeframe: '60' }));
    for (const tf of ['1', '3', '15', '60', '240']) {
      if (tf !== chart.timeframe) want.push({ symbol: chart.symbol, timeframe: tf });
    }
    return want;
  },
  compute: (b, i, env) => {
    const c = closes(b);
    const plots = bool(i.showEMA, true) ? [
      { title: `EMA ${num(i.ema9Len, 9)}`, values: ema(c, num(i.ema9Len, 9)), color: C.red, width: 1 },
      { title: `EMA ${num(i.ema15Len, 15)}`, values: ema(c, num(i.ema15Len, 15)), color: C.orange, width: 1 },
      { title: `EMA ${num(i.ema100Len, 100)}`, values: ema(c, num(i.ema100Len, 100)), color: '#00e5ff', width: 2 },
      { title: `EMA ${num(i.ema200Len, 200)}`, values: ema(c, num(i.ema200Len, 200)), color: C.blue, width: 2 },
    ] : [];
    const tables: Table[] = [];
    if (bool(i.showBoard, true)) {
      const votes: Record<string, number | null> = {};
      for (const p of FX_PAIRS) {
        const s = Object.entries(env.series).find(([k]) => k.endsWith(`${p}|60`))?.[1] ?? [];
        const e = ema(closes(s), 200);
        const lc = s.at(-1)?.close, ev = e.at(-1);
        votes[p] = lc == null || ev == null ? null : lc > ev ? 1 : lc < ev ? -1 : 0;
      }
      const ranked = fxStrength(votes);
      const used = Object.values(votes).filter((v) => v != null).length;
      const bdt = new Date(Date.now() + 6 * 3_600_000).toISOString().slice(11, 16);
      tables.push({
        position: posOf(str(i.boardPos, 'top right')),
        rows: [
          ['FX CO-RELATION STRENGTH', '', '', ''],
          [`${str(i.sessionName, 'London')} | 1H EMA(200) | Live | ${bdt} BDT | ${used}/28 pairs`, '', '', ''],
          ['CCY', 'SCORE', 'STRENGTH', 'RANK'],
          ...ranked.map((r) => [FLAGS[r.ccy] ?? r.ccy, `${r.score > 0 ? '+' : ''}${r.score}`, strengthTier(r.score), `#${r.rank}`]),
        ],
        colors: [[null, null, null, null], [null, null, null, null], [null, null, null, null],
          ...ranked.map((r) => [null, tierBg(r.score), tierBg(r.score), null])],
      });
    }
    if (bool(i.showMini, true)) {
      const len = num(i.miniEmaLen, 200);
      const trend = (tf: string): number => {
        const s = tf === env.timeframe ? b : seriesOf(env, tf);
        if (!s.length) return 0;
        const e = ema(closes(s), len).at(-1);
        const lc = s.at(-1)!.close;
        return e == null ? 0 : lc > e ? 1 : lc < e ? -1 : 0;
      };
      const tfs = ['1', '3', '15', '60', '240'];
      const trends = tfs.map(trend);
      const m15 = env.timeframe === '15' ? b : seriesOf(env, '15');
      const adxVal = m15.length ? adx(m15, num(i.adxLen, 14)).at(-1) ?? null : null;
      const score = trends.reduce((s, v) => s + v, 0);
      const thr = num(i.adxThreshold, 20);
      const buy = score >= 3 && trends[3] === 1 && trends[4] === 1 && adxVal != null && adxVal >= thr;
      const sell = score <= -3 && trends[3] === -1 && trends[4] === -1 && adxVal != null && adxVal >= thr;
      const signal = buy ? 'BUY' : sell ? 'SELL' : 'WAIT';
      const arrow = (d: number) => (d === 1 ? '▲ UP' : d === -1 ? '▼ DOWN' : '• FLAT');
      tables.push({
        position: posOf(str(i.miniPos, 'top left')),
        rows: [
          [env.symbol ?? 'Chart', 'vs EMA', `${len}`],
          ...tfs.map((tf, k) => [tfLabel(tf), arrow(trends[k]!), '']),
          ['ADX 15M', adxVal == null ? '--' : adxVal.toFixed(1), adxVal == null ? 'WAIT' : adxVal >= thr ? 'TREND' : 'RANGE'],
          ['SCORE', `${score > 0 ? '+' : ''}${score}`, '/ 5'],
          ['SIGNAL', signal, ''],
        ],
        colors: [[null, null, null],
          ...trends.map((d) => [null, d === 1 ? GREEN_BG : d === -1 ? RED_BG : GRAY_BG, null]),
          [null, null, adxVal != null && adxVal >= thr ? GREEN_BG : GRAY_BG],
          [null, score > 0 ? GREEN_BG : score < 0 ? RED_BG : GRAY_BG, null],
          [null, buy ? GREEN_BG : sell ? RED_BG : 'rgba(255,152,0,0.55)', null]],
      });
    }
    return { plots, tables };
  },
};

export const PRAVEX_SPECS: Spec[] = [
  pravexHvn, pravexLiquidityAllInOne, pravexLiquidityZones, pravexSessions,
  pravexHeavyAbsorption, pravexHtfCandles, pravexHtfC1C4, pravexEmaFxMtf,
];
