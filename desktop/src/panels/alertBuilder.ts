// Pure multi-condition alert builder: rows <-> engine condition language (conditions.py).
// No React, no engine calls, so it runs under node --test. The engine stays the validator;
// this only shapes what the trader picked, and refuses numbers it cannot read.

export type LeftKind = 'close' | 'rsi' | 'ema' | 'sma' | 'atr' | 'session';
export type RightKind = 'value' | 'ema' | 'sma' | 'close';
export type Join = 'and' | 'or';

export interface CondRow {
  join: Join; // how this row joins the rows above it (ignored on the first row)
  left: LeftKind;
  leftLen: string; // indicator length, for rsi/ema/sma/atr
  op: string;
  right: RightKind;
  rightValue: string; // when right === 'value'
  rightLen: string; // when right is ema/sma
  session: string; // when left === 'session'
}

export const OPS = [
  ['crosses_above', 'crosses above'], ['crosses_below', 'crosses below'],
  ['>', 'above'], ['<', 'below'], ['>=', 'at or above'], ['<=', 'at or below'],
] as const;
export const SESSIONS = ['Sydney', 'Tokyo', 'London', 'New York'] as const;

export function emptyRow(join: Join = 'and'): CondRow {
  return { join, left: 'close', leftLen: '14', op: 'crosses_above', right: 'value', rightValue: '', rightLen: '50', session: 'London' };
}

function num(v: string, what: string): number {
  const n = Number(v);
  if (v.trim() === '' || !Number.isFinite(n)) throw new Error(`${what} needs a number`);
  return n;
}
function len(v: string, what: string): number {
  const n = num(v, what);
  if (!Number.isInteger(n) || n < 1 || n > 2000) throw new Error(`${what} length must be 1-2000`);
  return n;
}

function leftSeries(r: CondRow): any {
  switch (r.left) {
    case 'close': return { src: 'close' };
    case 'rsi': return { ind: 'rsi', len: len(r.leftLen, 'RSI') };
    case 'ema': return { ind: 'ema', len: len(r.leftLen, 'EMA') };
    case 'sma': return { ind: 'sma', len: len(r.leftLen, 'SMA') };
    case 'atr': return { ind: 'atr', len: len(r.leftLen, 'ATR') };
  }
}
function rightSeries(r: CondRow): any {
  switch (r.right) {
    case 'value': return { value: num(r.rightValue, 'Value') };
    case 'close': return { src: 'close' };
    case 'ema': return { ind: 'ema', len: len(r.rightLen, 'EMA') };
    case 'sma': return { ind: 'sma', len: len(r.rightLen, 'SMA') };
  }
}
function rowCondition(r: CondRow): any {
  if (r.left === 'session') {
    if (!(SESSIONS as readonly string[]).includes(r.session)) throw new Error(`unknown session ${r.session}`);
    return { session: r.session };
  }
  if (!OPS.some(([v]) => v === r.op)) throw new Error(`unknown operator ${r.op}`);
  return { left: leftSeries(r), op: r.op, right: rightSeries(r) };
}

/** Rows fold left to right: each row's join wraps everything above it (AND binds by position,
 *  not precedence — the UI shows the grouping order top to bottom). */
export function buildCondition(rows: CondRow[]): any {
  if (!rows.length) throw new Error('add at least one condition');
  let acc = rowCondition(rows[0]);
  for (const r of rows.slice(1)) acc = r.join === 'or' ? { any: [acc, rowCondition(r)] } : { all: [acc, rowCondition(r)] };
  return acc;
}

function parseSeries(s: any): { kind: LeftKind | RightKind; len: string } | null {
  if (typeof s === 'number') return { kind: 'value', len: '' };
  if (!s || typeof s !== 'object') return null;
  if ('value' in s) return { kind: 'value', len: '' };
  if (s.src === 'close' && !s.ind) return { kind: 'close', len: '' };
  if (['rsi', 'ema', 'sma', 'atr'].includes(s.ind) && !s.src && !s.out) return { kind: s.ind, len: String(s.len ?? 14) };
  return null;
}
function parseLeaf(c: any, join: Join): CondRow | null {
  const row = emptyRow(join);
  if (c && typeof c === 'object' && 'session' in c && Object.keys(c).length === 1) {
    if (!(SESSIONS as readonly string[]).includes(c.session)) return null;
    return { ...row, left: 'session', session: c.session };
  }
  if (!c || typeof c !== 'object' || !OPS.some(([v]) => v === c.op)) return null;
  const l = parseSeries(c.left);
  const r = parseSeries(c.right ?? { value: 0 });
  if (!l || !r || l.kind === 'value' || r.kind === 'rsi' || r.kind === 'atr') return null;
  row.left = l.kind as LeftKind; row.leftLen = l.len || '14'; row.op = c.op;
  row.right = r.kind as RightKind; row.rightLen = r.len || '50';
  if (r.kind === 'value') row.rightValue = String(typeof c.right === 'number' ? c.right : c.right.value);
  return row;
}

/** Inverse of buildCondition, for edit-in-place. Returns null when the condition uses anything
 *  the builder cannot show (the caller then opens it as advanced JSON instead of mangling it). */
export function parseCondition(cond: any): CondRow[] | null {
  if (!cond || typeof cond !== 'object') return null;
  if ('all' in cond || 'any' in cond) {
    if ('all' in cond && 'any' in cond) return null;
    const join: Join = 'any' in cond ? 'or' : 'and';
    const parts = cond.all ?? cond.any;
    if (!Array.isArray(parts) || parts.length < 2) return null;
    // Rows fold left, so only left-deep nesting is representable: a different-join group
    // anywhere but first (A AND (B OR C)) would rebuild as (A AND B) OR C — refuse it
    // (advanced JSON) rather than silently change when the alert fires.
    for (let i = 1; i < parts.length; i++) {
      const p = parts[i];
      if (p && typeof p === 'object' && (join === 'and' ? 'any' in p : 'all' in p)) return null;
    }
    // our own shape is binary left-fold; a flat all/any list also reads fine row by row
    const rows: CondRow[] = [];
    for (let i = 0; i < parts.length; i++) {
      const sub = parseCondition(parts[i]);
      if (!sub) return null;
      sub.forEach((r, j) => rows.push(i === 0 && j === 0 ? r : { ...r, join: j === 0 ? join : r.join }));
    }
    return rows;
  }
  const leaf = parseLeaf(cond, 'and');
  return leaf ? [leaf] : null;
}

/** datetime-local value -> expires_ms, or null for "never". A past expiry is refused here so the
 *  trader is not surprised by an alert that switches itself off at the first engine pass. */
export function expiryMs(value: string, now = Date.now()): number | null {
  if (!value) return null;
  const t = new Date(value).getTime();
  if (!Number.isFinite(t)) throw new Error('expiry is not a date');
  if (t <= now) throw new Error('expiry is in the past');
  return t;
}
export function expiryInput(ms: number | null | undefined): string {
  if (!ms) return '';
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Shortcut editors (price / RSI / EMA cross / drawing / advanced JSON) share the
 *  builder's refusal to guess numbers: an empty price used to become an alert at 0. */
export type AlertKind = 'builder' | 'price' | 'rsi' | 'ema-cross' | 'drawing' | 'channel' | 'move' | 'volume' | 'session-event' | 'time' | 'event' | 'custom';
export function shortcutCondition(kind: Exclude<AlertKind, 'builder'>, f: Record<string, any>): any {
  switch (kind) {
    case 'price': return { left: { src: 'close' }, op: f.op, right: { value: num(String(f.price ?? ''), 'Price') } };
    case 'rsi': return { left: { ind: 'rsi', len: len(String(f.len ?? ''), 'RSI') }, op: f.op, right: { value: num(String(f.level ?? ''), 'RSI level') } };
    case 'ema-cross': {
      const fast = len(String(f.fast ?? ''), 'Fast EMA'), slow = len(String(f.slow ?? ''), 'Slow EMA');
      if (fast >= slow) throw new Error('fast EMA length must be below the slow EMA length');
      return { left: { ind: 'ema', len: fast }, op: f.op, right: { ind: 'ema', len: slow } };
    }
    case 'channel': {
      const up = num(String(f.upper ?? ''), 'Upper'), lo = num(String(f.lower ?? ''), 'Lower');
      if (up <= lo) throw new Error('channel upper must be above lower');
      return { channel: { upper: { value: up }, lower: { value: lo } }, mode: f.mode || 'enter' };
    }
    case 'move': return { move: { pct: num(String(f.pct ?? ''), 'Move %'), bars: len(String(f.bars ?? ''), 'Bars'), dir: f.dir || 'either' } };
    case 'volume': return { volume_spike: { mult: num(String(f.mult ?? ''), 'Volume multiple'), len: len(String(f.len ?? 20), 'Volume length') } };
    case 'session-event': return { session_event: { session: f.session || 'London', edge: f.edge || 'open' } };
    case 'time': {
      const t = String(f.utc ?? ''); if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) throw new Error('time must be HH:MM UTC');
      return { time_alert: { utc: t } };
    }
    case 'event': {
      const kind = String(f.eventKind || 'signals_go');
      if (kind === 'spread') return { event: { kind, min_pips: num(String(f.value ?? ''), 'Spread pips') } };
      if (kind === 'news') return { event: { kind, within_min: num(String(f.value ?? 30), 'News minutes') } };
      if (kind === 'position_near') return { event: { kind, level: f.level || 'sl', within_pct: num(String(f.value ?? ''), 'Within %') } };
      if (kind === 'orderflow') return { event: { kind, metric: f.metric || 'absorption', min: num(String(f.value ?? ''), 'Metric minimum') } };
      return { event: { kind: 'signals_go', symbol: String(f.symbol ?? '') } };
    }
    case 'drawing':
      if (!Array.isArray(f.line) || f.line.length !== 4 || !f.line.every((v: unknown) => typeof v === 'number' && Number.isFinite(v)))
        throw new Error('draw or select a trend line / horizontal line on the chart first');
      return f.touch ? { touch: { line: f.line, tol_pct: num(String(f.tol ?? 0.05), 'Touch tolerance %') } } : { left: { src: 'close' }, op: f.op, right: { line: f.line } };
    default: {
      const parsed = JSON.parse(f.json || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.keys(parsed).length)
        throw new Error('advanced JSON needs a condition object');
      return parsed;
    }
  }
}

/** Delivery must reach somewhere, and a ticked channel needs its address. */
export function validateDelivery(f: { app?: boolean; telegram?: boolean; webhook?: boolean; chat?: string; url?: string }): string[] {
  const delivery = [f.app && 'app', f.telegram && 'telegram', f.webhook && 'webhook'].filter(Boolean) as string[];
  if (!delivery.length) throw new Error('pick at least one delivery: app toast, Telegram or webhook');
  if (f.telegram && !String(f.chat ?? '').trim()) throw new Error('Telegram delivery needs a chat id');
  if (f.webhook) {
    const url = String(f.url ?? '').trim();
    if (!url) throw new Error('webhook delivery needs a URL');
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error('webhook URL is not a valid URL'); }
    if (parsed.protocol !== 'https:') throw new Error('webhook URL must start with https://');
  }
  return delivery;
}
