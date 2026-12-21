// Pure builders for the non-time chart types. Each element remembers the index of the time bar
// where it completed, so the layer can draw it on the chart's time axis.
import { atr, type Bar } from '../indicators/math.ts';

export interface Block { index: number; open: number; close: number; high?: number; low?: number }

/** Box size from ATR of the last bar (TradingView's default "ATR" method), rounded to 3 significant digits. */
export function atrBox(b: readonly Bar[], n = 14): number {
  const a = atr(b, n);
  for (let k = a.length - 1; k >= 0; k--) {
    const v = a[k];
    if (v != null && v > 0) { const p = 10 ** (Math.floor(Math.log10(v)) - 2); return Math.round(v / p) * p; }
  }
  return 0;
}

/** Traditional close-based renko: a new brick each `box` move, a reversal needs two boxes. */
export function renko(b: readonly Bar[], box: number): Block[] {
  if (!b.length || !(box > 0)) return [];
  const out: Block[] = [];
  let base = Math.floor(b[0]!.close / box) * box; // top of last brick in the current direction
  let dir = 0;
  for (let k = 1; k < b.length; k++) {
    const c = b[k]!.close;
    for (;;) {
      if (dir >= 0 && c >= base + box) { out.push({ index: k, open: base, close: base + box }); base += box; dir = 1; continue; }
      if (dir <= 0 && c <= base - box) { out.push({ index: k, open: base, close: base - box }); base -= box; dir = -1; continue; }
      if (dir > 0 && c <= base - 2 * box) { base -= box; out.push({ index: k, open: base, close: base - box }); base -= box; dir = -1; continue; }
      if (dir < 0 && c >= base + 2 * box) { base += box; out.push({ index: k, open: base, close: base + box }); base += box; dir = 1; continue; }
      break;
    }
  }
  return out;
}

/** N-line break: a new line when the close beats the extreme of the last N lines (or of the last line, same direction). */
export function lineBreak(b: readonly Bar[], n = 3): Block[] {
  if (b.length < 2) return [];
  const out: Block[] = [{ index: 0, open: b[0]!.open, close: b[0]!.close }];
  for (let k = 1; k < b.length; k++) {
    const c = b[k]!.close;
    const last = out[out.length - 1]!;
    const up = last.close >= last.open;
    const hiLast = Math.max(last.open, last.close), loLast = Math.min(last.open, last.close);
    if (up ? c > hiLast : c < loLast) { out.push({ index: k, open: last.close, close: c }); continue; }
    const recent = out.slice(-n);
    const hi = Math.max(...recent.map((x) => Math.max(x.open, x.close))), lo = Math.min(...recent.map((x) => Math.min(x.open, x.close)));
    if (up ? c < lo : c > hi) out.push({ index: k, open: up ? loLast : hiLast, close: c });
  }
  return out;
}

export interface KagiPoint { index: number; price: number; thick: boolean }
/** Kagi: the line follows the close and turns when price reverses by `rev`; it turns thick above a prior shoulder. */
export function kagi(b: readonly Bar[], rev: number): KagiPoint[] {
  if (!b.length || !(rev > 0)) return [];
  const pts: KagiPoint[] = [{ index: 0, price: b[0]!.close, thick: false }];
  let dir = 0, ext = b[0]!.close, extIdx = 0, thick = false;
  let lastShoulder = Infinity, lastWaist = -Infinity;
  for (let k = 1; k < b.length; k++) {
    const c = b[k]!.close;
    if (dir === 0) {
      if (Math.abs(c - ext) >= rev) { dir = c > ext ? 1 : -1; ext = c; extIdx = k; }
      continue;
    }
    if (dir > 0 ? c > ext : c < ext) {
      ext = c; extIdx = k;
      if (dir > 0 && ext > lastShoulder) thick = true; // yang: broke above the last shoulder
      if (dir < 0 && ext < lastWaist) thick = false; // yin: broke below the last waist
      continue;
    }
    if (dir > 0 ? ext - c >= rev : c - ext >= rev) {
      pts.push({ index: extIdx, price: ext, thick });
      if (dir > 0) lastShoulder = ext; else lastWaist = ext;
      dir = -dir; ext = c; extIdx = k;
      if (dir > 0 && ext > lastShoulder) thick = true;
      if (dir < 0 && ext < lastWaist) thick = false;
    }
  }
  if (dir !== 0) pts.push({ index: extIdx, price: ext, thick });
  return pts;
}

export interface PnfColumn { index: number; x: boolean; from: number; to: number }
/**
 * Point & figure on closes. A column covers the boxes whose bottom edges run from `from` to `to`.
 * X columns rise box by box, O columns fall; a new column needs the close `reversal` boxes away.
 */
export function pointFigure(b: readonly Bar[], box: number, reversal = 3): PnfColumn[] {
  if (!b.length || !(box > 0)) return [];
  const q = (p: number) => Math.floor(p / box + 1e-9) * box;
  const out: PnfColumn[] = [];
  let cur: PnfColumn | null = null;
  const first = q(b[0]!.close);
  for (let k = 1; k < b.length; k++) {
    const qc = q(b[k]!.close);
    if (!cur) {
      if (qc >= first + box) cur = { index: k, x: true, from: first + box, to: qc };
      else if (qc <= first - box) cur = { index: k, x: false, from: first - box, to: qc };
      if (cur) out.push(cur);
      continue;
    }
    if (cur.x) {
      if (qc > cur.to) { cur.to = qc; cur.index = k; }
      else if (qc <= cur.to - reversal * box) { cur = { index: k, x: false, from: cur.to - box, to: qc }; out.push(cur); }
    } else if (qc < cur.to) { cur.to = qc; cur.index = k; }
    else if (qc >= cur.to + reversal * box) { cur = { index: k, x: true, from: cur.to + box, to: qc }; out.push(cur); }
  }
  return out;
}

/** Range bars: each bar spans exactly `range` from low to high; walks each time bar O->H->L->C or O->L->H->C. */
export function rangeBars(b: readonly Bar[], range: number): Required<Block>[] {
  if (!b.length || !(range > 0)) return [];
  const out: Required<Block>[] = [];
  let o = b[0]!.open, h = o, l = o;
  const walk = (k: number, p: number) => {
    for (;;) {
      if (p > h) h = p;
      if (p < l) l = p;
      if (h - l < range) return;
      // close the bar at its range limit in the direction of travel
      const up = p >= o;
      const close = up ? l + range : h - range;
      out.push({ index: k, open: o, high: up ? close : h, low: up ? l : close, close });
      o = close; h = close; l = close;
      if (up ? p <= close : p >= close) return;
    }
  };
  for (let k = 0; k < b.length; k++) {
    const x = b[k]!;
    const path = x.close >= x.open ? [x.open, x.low, x.high, x.close] : [x.open, x.high, x.low, x.close];
    for (const p of path) walk(k, p);
  }
  return out;
}
