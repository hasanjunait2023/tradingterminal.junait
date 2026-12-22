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
