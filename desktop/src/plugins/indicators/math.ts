// Pure series math for the native indicators. Every function returns one value per input bar,
// `null` where the value is not defined yet (warm-up), matching Pine's `na`.
export type Num = number | null;
export interface Bar { time: number; open: number; high: number; low: number; close: number; volume?: number }

export const closes = (b: readonly Bar[]) => b.map((x) => x.close);
export const highs = (b: readonly Bar[]) => b.map((x) => x.high);
export const lows = (b: readonly Bar[]) => b.map((x) => x.low);
export const vols = (b: readonly Bar[]) => b.map((x) => x.volume ?? 0);
export const hl2 = (b: readonly Bar[]) => b.map((x) => (x.high + x.low) / 2);
export const hlc3 = (b: readonly Bar[]) => b.map((x) => (x.high + x.low + x.close) / 3);
export const ohlc4 = (b: readonly Bar[]) => b.map((x) => (x.open + x.high + x.low + x.close) / 4);

export function source(b: readonly Bar[], name: string): number[] {
  switch (name) {
    case 'open': return b.map((x) => x.open);
    case 'high': return highs(b);
    case 'low': return lows(b);
    case 'hl2': return hl2(b);
    case 'hlc3': return hlc3(b);
    case 'ohlc4': return ohlc4(b);
    default: return closes(b);
  }
}

/** Simple moving average over the last `n` defined values (a null resets the window). */
export function sma(src: readonly Num[], n: number): Num[] {
  const out: Num[] = new Array(src.length).fill(null);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    if (v == null || !Number.isFinite(v)) { sum = 0; count = 0; continue; }
    sum += v;
    count++;
    if (count > n) { sum -= src[i - n] as number; count = n; }
    if (count === n) out[i] = sum / n;
  }
  return out;
}

/** Exponential average with smoothing alpha; seeded with the SMA of the first `n` values (Pine ta.ema). */
function expAvg(src: readonly Num[], n: number, alpha: number): Num[] {
  const out: Num[] = new Array(src.length).fill(null);
  let prev: number | null = null;
  let seed = 0;
  let seen = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    if (v == null || !Number.isFinite(v)) { if (prev != null) out[i] = prev; continue; }
    if (prev == null) {
      seed += v;
      seen++;
      if (seen === n) { prev = seed / n; out[i] = prev; }
      continue;
    }
    prev = alpha * v + (1 - alpha) * prev;
    out[i] = prev;
  }
  return out;
}

export const ema = (src: readonly Num[], n: number) => expAvg(src, n, 2 / (n + 1));
/** Wilder's moving average (Pine ta.rma), used by RSI and ATR. */
export const rma = (src: readonly Num[], n: number) => expAvg(src, n, 1 / n);

export function wma(src: readonly Num[], n: number): Num[] {
  const out: Num[] = new Array(src.length).fill(null);
  const den = (n * (n + 1)) / 2;
  for (let i = n - 1; i < src.length; i++) {
    let s = 0;
    let ok = true;
    for (let k = 0; k < n; k++) {
      const v = src[i - k];
      if (v == null) { ok = false; break; }
      s += v * (n - k);
    }
    if (ok) out[i] = s / den;
  }
  return out;
}

export function ma(kind: string, src: readonly Num[], n: number): Num[] {
  switch (kind) {
    case 'EMA': return ema(src, n);
    case 'WMA': return wma(src, n);
    case 'RMA': case 'SMMA': return rma(src, n);
    default: return sma(src, n);
  }
}

/** Population standard deviation over `n` bars (Pine ta.stdev, biased). */
export function stdev(src: readonly Num[], n: number): Num[] {
  const out: Num[] = new Array(src.length).fill(null);
  for (let i = n - 1; i < src.length; i++) {
    let s = 0;
    let ok = true;
    for (let k = 0; k < n; k++) { const v = src[i - k]; if (v == null) { ok = false; break; } s += v; }
    if (!ok) continue;
    const m = s / n;
    let q = 0;
    for (let k = 0; k < n; k++) q += ((src[i - k] as number) - m) ** 2;
    out[i] = Math.sqrt(q / n);
  }
  return out;
}

export function highest(src: readonly Num[], n: number): Num[] {
  return window(src, n, (a, b) => (a > b ? a : b));
}
export function lowest(src: readonly Num[], n: number): Num[] {
  return window(src, n, (a, b) => (a < b ? a : b));
}
function window(src: readonly Num[], n: number, pick: (a: number, b: number) => number): Num[] {
  const out: Num[] = new Array(src.length).fill(null);
  for (let i = n - 1; i < src.length; i++) {
    let best: number | null = null;
    for (let k = 0; k < n; k++) {
      const v = src[i - k];
      if (v == null) { best = null; break; }
      best = best == null ? v : pick(best, v);
    }
    out[i] = best;
  }
  return out;
}

/** Bars since the highest (or lowest) value in the last `n`+1 bars, as Pine ta.highestbars (<= 0). */
export function extremeOffset(src: readonly number[], n: number, high: boolean): Num[] {
  const out: Num[] = new Array(src.length).fill(null);
  for (let i = n; i < src.length; i++) {
    let bi = i;
    for (let k = i - n; k <= i; k++) {
      if (high ? src[k]! >= src[bi]! : src[k]! <= src[bi]!) bi = k;
    }
    out[i] = bi - i;
  }
  return out;
}

export function trueRange(b: readonly Bar[]): number[] {
  return b.map((x, i) => (i === 0 ? x.high - x.low : Math.max(x.high - x.low, Math.abs(x.high - b[i - 1]!.close), Math.abs(x.low - b[i - 1]!.close))));
}
export const atr = (b: readonly Bar[], n: number) => rma(trueRange(b), n);

export function change(src: readonly Num[], n = 1): Num[] {
  return src.map((v, i) => (i < n || v == null || src[i - n] == null ? null : v - (src[i - n] as number)));
}
/** Rate of change in percent: 100 * (x - x[n]) / x[n]. */
export function roc(src: readonly Num[], n: number): Num[] {
  return src.map((v, i) => {
    const p = i >= n ? src[i - n] : null;
    return v == null || p == null || p === 0 ? null : (100 * (v - p)) / p;
  });
}

export function rsi(src: readonly Num[], n: number): Num[] {
  const ch = change(src);
  const up = rma(ch.map((d) => (d == null ? null : Math.max(d, 0))), n);
  const dn = rma(ch.map((d) => (d == null ? null : Math.max(-d, 0))), n);
  return up.map((u, i) => {
    const d = dn[i];
    if (u == null || d == null) return null;
    if (d === 0) return 100;
    if (u === 0) return 0;
    return 100 - 100 / (1 + u / d);
  });
}

export function cci(src: readonly Num[], n: number): Num[] {
  const m = sma(src, n);
  return src.map((v, i) => {
    const mi = m[i];
    if (v == null || mi == null) return null;
    let dev = 0;
    for (let k = 0; k < n; k++) dev += Math.abs((src[i - k] as number) - mi);
    dev /= n;
    return dev === 0 ? 0 : (v - mi) / (0.015 * dev);
  });
}

/** Least-squares line through the last `n` values, evaluated at the newest bar minus `offset` (Pine ta.linreg).
 *  Sliding sums (sx/sxx are constant for positions 0..n-1), so O(bars) not O(bars*n) — a 100k-bar
 *  chart with length 100 stays one pass. Sums are rebuilt from scratch every 1024 bars so float
 *  drift from the slide can never accumulate across a long series. A null in the window = null out. */
export function linreg(src: readonly Num[], n: number, offset = 0): Num[] {
  const out: Num[] = new Array(src.length).fill(null);
  if (n === 1) return [...src]; // one point: the line is the point (indicator-on-indicator allows length 1)
  if (n < 2) return out;
  const sx = (n * (n - 1)) / 2;
  const den = n * ((n - 1) * n * (2 * n - 1)) / 6 - sx * sx || 1;
  let sy = 0, sxy = 0, nulls = 0;
  const rebuild = (end: number) => {
    sy = 0; sxy = 0; nulls = 0;
    for (let k = 0; k < n; k++) {
      const v = src[end - n + 1 + k];
      if (v == null) nulls++; else { sy += v; sxy += k * v; }
    }
  };
  for (let i = 0; i < src.length; i++) {
    if (i < n - 1) continue;
    if (i === n - 1 || (i - n + 1) % 1024 === 0) rebuild(i);
    else {
      const leaving = src[i - n] ?? 0;
      const entering = src[i];
      // positions shift down by one: sxy' = sxy - (sy - leaving) + (n-1)*entering
      sxy = sxy - (sy - leaving) + (n - 1) * (entering ?? 0);
      sy = sy - leaving + (entering ?? 0);
      if (src[i - n] == null) nulls--;
      if (entering == null) nulls++;
    }
    if (nulls > 0) continue;
    const slope = (n * sxy - sx * sy) / den;
    const icpt = (sy - slope * sx) / n;
    out[i] = icpt + slope * (n - 1 - offset);
  }
  return out;
}

/** Pearson correlation between bar position and value over the last `n` values ending at `end`
 *  (the "R" TradingView shows on the Linear Regression Curve); null if undefined. */
export function pearsonR(src: readonly Num[], n: number, end = src.length - 1): number | null {
  if (n < 2 || end - n + 1 < 0) return null;
  let sy = 0;
  for (let k = 0; k < n; k++) { const v = src[end - n + 1 + k]; if (v == null) return null; sy += v; }
  const mx = (n - 1) / 2, my = sy / n;
  let cov = 0, vx = 0, vy = 0;
  for (let k = 0; k < n; k++) {
    const dx = k - mx, dy = (src[end - n + 1 + k] as number) - my;
    cov += dx * dy; vx += dx * dx; vy += dy * dy;
  }
  return vy === 0 ? null : cov / Math.sqrt(vx * vy);
}

/** Pivot highs/lows: index of a bar whose value is the extreme of `left` bars before and `right` after. */
export function pivots(src: readonly number[], left: number, right: number, high: boolean): number[] {
  const out: number[] = [];
  for (let i = left; i < src.length - right; i++) {
    const v = src[i]!;
    let ok = true;
    for (let k = i - left; k <= i + right && ok; k++) {
      if (k === i) continue;
      if (high ? src[k]! > v || (k > i && src[k]! === v) : src[k]! < v || (k > i && src[k]! === v)) ok = false;
    }
    if (ok) out.push(i);
  }
  return out;
}

/** Spearman rank correlation between time and price over `n` bars, scaled to ±100 (RCI). */
export function rci(src: readonly Num[], n: number): Num[] {
  const out: Num[] = new Array(src.length).fill(null);
  for (let i = n - 1; i < src.length; i++) {
    const win: number[] = [];
    for (let k = 0; k < n; k++) { const v = src[i - k]; if (v == null) break; win.push(v); }
    if (win.length < n) continue;
    // time rank: newest bar = 1; price rank: highest price = 1, ties get the average rank
    const order = win.map((v, k) => ({ v, k })).sort((a, b) => b.v - a.v);
    const pr = new Array<number>(n);
    for (let a = 0; a < n;) {
      let b = a;
      while (b + 1 < n && order[b + 1]!.v === order[a]!.v) b++;
      const r = (a + b) / 2 + 1;
      for (let c = a; c <= b; c++) pr[order[c]!.k] = r;
      a = b + 1;
    }
    let d2 = 0;
    for (let k = 0; k < n; k++) d2 += (k + 1 - pr[k]!) ** 2;
    out[i] = (1 - (6 * d2) / (n * (n * n - 1))) * 100;
  }
  return out;
}

/** Group bars into calendar buckets in UTC ('D' day, 'W' ISO week from Monday, 'M' month); returns a key per bar. */
export function bucketKeys(b: readonly Bar[], unit: 'D' | 'W' | 'M', utcOffsetMin = 0): number[] {
  return b.map((x) => {
    const d = new Date(x.time + utcOffsetMin * 60_000);
    if (unit === 'M') return d.getUTCFullYear() * 12 + d.getUTCMonth();
    const day = Math.floor((x.time + utcOffsetMin * 60_000) / 86_400_000);
    if (unit === 'D') return day;
    return Math.floor((day + 3) / 7); // 1970-01-01 was a Thursday; +3 makes weeks start on Monday
  });
}
