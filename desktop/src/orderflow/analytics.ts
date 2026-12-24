// Footprint analytics overlay: stacked imbalance zones, naked POCs, unfinished auctions, liquidity
// walls and absorption hints, as computed by the engine (/orderflow/analytics). The pure helpers are
// unit-tested; the draw functions only paint what they are given.
import type { FpBar } from './model.ts';
import { topWalls, wallLabel } from './bookmap.ts';

export interface Zone { t: number; side: 'buy' | 'sell'; lo: number; hi: number; rows: number; ended_t: number | null }
export interface NakedPoc { t: number; price: number; scope: 'bar' | 'day'; volume: number }
export interface Unfinished { t: number; price: number; edge: 'high' | 'low' }
export interface Wall { price: number; side: 'bid' | 'ask'; size: number; ratio: number; since_ms: number; persistent: boolean }
export interface Absorption { t: number; side: 'buy' | 'sell'; price: number; volume: number; delta: number; vol_ratio: number | null; label: string }
export interface Analytics {
  key?: string; step: number | null;
  stacked: Zone[]; naked_pocs: NakedPoc[]; unfinished: Unfinished[]; walls: Wall[]; absorption: Absorption[];
}

export interface FxSettings {
  stacked: boolean; ratio: number; count: number;
  npoc: 'bar' | 'day' | 'both' | 'none';
  unfinished: boolean;
  walls: boolean; wallMult: number; wallPersistS: number;
  absorption: boolean;
  sounds: boolean; soundMin: number; // 0 = the stream's big-trade size
}

export const FX_DEFAULT: FxSettings = {
  stacked: true, ratio: 3, count: 3, npoc: 'both', unfinished: true,
  walls: true, wallMult: 4, wallPersistS: 5, absorption: true, sounds: false, soundMin: 0,
};

const clamp = (x: unknown, lo: number, hi: number, d: number) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d;
};

/** Settings from storage, with every field checked (old or hand-edited values fall back to defaults). */
export function parseFx(raw: string | null): FxSettings {
  let o: any = {};
  try { o = raw ? JSON.parse(raw) : {}; } catch { o = {}; }
  if (!o || typeof o !== 'object') o = {};
  const d = FX_DEFAULT;
  return {
    stacked: typeof o.stacked === 'boolean' ? o.stacked : d.stacked,
    ratio: clamp(o.ratio, 1.5, 20, d.ratio),
    count: Math.round(clamp(o.count, 2, 10, d.count)),
    npoc: ['bar', 'day', 'both', 'none'].includes(o.npoc) ? o.npoc : d.npoc,
    unfinished: typeof o.unfinished === 'boolean' ? o.unfinished : d.unfinished,
    walls: typeof o.walls === 'boolean' ? o.walls : d.walls,
    wallMult: clamp(o.wallMult, 2, 50, d.wallMult),
    wallPersistS: clamp(o.wallPersistS, 0, 600, d.wallPersistS),
    absorption: typeof o.absorption === 'boolean' ? o.absorption : d.absorption,
    sounds: o.sounds === true, // off unless turned on
    soundMin: clamp(o.soundMin, 0, 1e9, d.soundMin),
  };
}

export function analyticsQuery(key: string, fx: FxSettings): string {
  const q = new URLSearchParams({
    key, ratio: String(fx.ratio), count: String(fx.count), npoc: fx.npoc,
    wall_mult: String(fx.wallMult), wall_persist_ms: String(Math.round(fx.wallPersistS * 1000)),
  });
  return `/orderflow/analytics?${q.toString()}`;
}

/** What to do with one analytics answer for the open stream.
 *  'ignore-stale-key': the answer names a different stream — the normal race
 *  after a symbol switch, not an error; drop it silently and let the next
 *  poll for the current stream land. 'unreadable': no usable key, or the
 *  current stream's answer has a malformed shape — only then is the stale
 *  label honest. */
export function analyticsVerdict(a: unknown, streamKey: string): 'apply' | 'ignore-stale-key' | 'unreadable' {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return 'unreadable';
  const rec = a as Record<string, unknown>;
  if (typeof rec.key !== 'string' || !rec.key) return 'unreadable';
  if (rec.key !== streamKey) return 'ignore-stale-key';
  const fields = ['stacked', 'naked_pocs', 'unfinished', 'walls', 'absorption'];
  return fields.every((f) => Array.isArray(rec[f])) ? 'apply' : 'unreadable';
}

export function anyOverlay(fx: FxSettings): boolean {
  return fx.stacked || fx.npoc !== 'none' || fx.unfinished || fx.walls || fx.absorption;
}

/** Index of the bar that opened at t (bars sorted by time), or -1. */
export function barIndexAt(bars: { t: number }[], t: number): number {
  let lo = 0, hi = bars.length - 1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].t === t) return m;
    if (bars[m].t < t) lo = m + 1; else hi = m - 1;
  }
  return -1;
}

/** Index of the last bar that opened at or before t, or -1 (for zones that started before the loaded bars). */
export function barIndexFloor(bars: { t: number }[], t: number): number {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (bars[m].t <= t) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans;
}

/** Horizontal span [x0, x1] of something that starts at bar `t` and runs to bar `endT` (or the right edge). */
export function spanX(bars: { t: number }[], t: number, endT: number | null, xOfIndex: (i: number) => number,
  barW: number, rightEdge: number): [number, number] | null {
  const i = barIndexFloor(bars, t);
  if (i < 0) return null;
  const x0 = xOfIndex(i);
  let x1 = rightEdge;
  if (endT != null) {
    const j = barIndexFloor(bars, endT);
    if (j >= 0) x1 = xOfIndex(j) + barW;
  }
  return x1 > x0 ? [x0, x1] : null;
}

export interface FpGeom {
  mainW: number; mainH: number; rowH: number; barW: number;
  xOfIndex: (i: number) => number; // left edge of bar i
  rowY: (p: number) => number;     // top edge of the row whose low edge is p
}

const COL = { buy: '#26a69a', sell: '#ef5350', poc: '#f0c040', dpoc: '#ff9f40', ua: '#b388ff', bidWall: '#3d8bfd', askWall: '#ff6b6b' };

/** Open zones first (newest 15), then the newest 10 that price has already traded through. */
export function visibleZones(zones: Zone[]): Zone[] {
  const open = zones.filter((z) => z.ended_t == null).sort((a, b) => b.t - a.t).slice(0, 15);
  const done = zones.filter((z) => z.ended_t != null).sort((a, b) => b.t - a.t).slice(0, 10);
  return [...done, ...open];
}

/** Draws the overlay on the footprint: zones under the cells' text would hide it, so zones are light tints and edges. */
export function drawFootprintOverlay(ctx: CanvasRenderingContext2D, g: FpGeom, bars: FpBar[], a: Analytics | null, fx: FxSettings) {
  if (!a || !bars.length) return;
  const right = g.mainW;
  ctx.save();
  ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  if (fx.stacked) {
    // the zone's own bar gets a clear marker; the extension to the right (until price trades through it)
    // is a faint band, so a dozen zones never bury the footprint numbers
    for (const z of visibleZones(a.stacked ?? [])) {
      const sp = spanX(bars, z.t, z.ended_t, g.xOfIndex, g.barW, right);
      if (!sp) continue;
      const y0 = g.rowY(z.hi - (a.step || 0)), y1 = g.rowY(z.lo) + g.rowH;
      if (y1 < 0 || y0 > g.mainH) continue;
      const c = z.side === 'buy' ? COL.buy : COL.sell, open = z.ended_t == null;
      const i = barIndexAt(bars, z.t);
      const bx = i >= 0 ? g.xOfIndex(i) : sp[0];
      ctx.fillStyle = c + (open ? '12' : '08');
      ctx.fillRect(bx + g.barW, y0, Math.max(0, sp[1] - bx - g.barW), y1 - y0);
      ctx.strokeStyle = c + (open ? '70' : '30'); ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(bx + g.barW, Math.round(y0) + 0.5); ctx.lineTo(sp[1], Math.round(y0) + 0.5);
      ctx.moveTo(bx + g.barW, Math.round(y1) - 0.5); ctx.lineTo(sp[1], Math.round(y1) - 0.5);
      ctx.stroke();
      if (i >= 0) { // the stack itself: a solid bar on the imbalance side of the cells
        ctx.fillStyle = c;
        ctx.fillRect(z.side === 'buy' ? bx + g.barW - 6 : bx + 10, y0 + 1, 3, Math.max(2, y1 - y0 - 2));
      }
      if (open && g.rowH >= 6) {
        ctx.fillStyle = c; ctx.textAlign = 'right';
        ctx.fillText(`SI${z.rows}`, right - 4, (y0 + y1) / 2);
      }
    }
  }
  if (fx.npoc !== 'none') {
    for (const p of a.naked_pocs ?? []) {
      if (fx.npoc !== 'both' && p.scope !== fx.npoc) continue;
      const day = p.scope === 'day';
      const i = day ? 0 : barIndexAt(bars, p.t);
      if (!day && i < 0) continue;
      const x0 = day ? 0 : g.xOfIndex(i) + g.barW / 2;
      const y = Math.round(g.rowY(p.price) + g.rowH / 2) + 0.5;
      if (y < 0 || y > g.mainH || x0 > right) continue;
      ctx.strokeStyle = day ? COL.dpoc : COL.poc; ctx.lineWidth = day ? 1.5 : 1;
      ctx.setLineDash(day ? [6, 3] : [2, 3]);
      ctx.beginPath(); ctx.moveTo(Math.max(0, x0), y); ctx.lineTo(right, y); ctx.stroke();
      ctx.setLineDash([]);
      if (day) { ctx.fillStyle = COL.dpoc; ctx.textAlign = 'left'; ctx.fillText(`nPOC ${new Date(p.t).toISOString().slice(5, 10)}`, 4, y - 7); }
    }
  }
  if (fx.unfinished) {
    for (const u of a.unfinished ?? []) {
      const i = barIndexAt(bars, u.t);
      if (i < 0) continue;
      const x = g.xOfIndex(i), y = u.edge === 'high' ? g.rowY(u.price) : g.rowY(u.price) + g.rowH;
      if (y < -4 || y > g.mainH + 4) continue;
      ctx.strokeStyle = COL.ua; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x + 10, Math.round(y) + 0.5); ctx.lineTo(Math.min(right, x + g.barW * 2.5), Math.round(y) + 0.5); ctx.stroke();
      if (g.rowH >= 8) { ctx.fillStyle = COL.ua; ctx.textAlign = 'left'; ctx.fillText('UA', x + 12, y + (u.edge === 'high' ? -7 : 7)); }
    }
  }
  if (fx.absorption) {
    for (const h of a.absorption ?? []) {
      const i = barIndexAt(bars, h.t);
      if (i < 0) continue;
      const x = g.xOfIndex(i) + 5, y = g.rowY(h.price) + g.rowH / 2;
      if (y < 0 || y > g.mainH) continue;
      // ATAS-style absorption circle: ring sized by how heavy the absorbed
      // volume was, side colour inside, white ring so it reads at a glance
      const r = Math.max(5, Math.min(16, 4 + 5 * Math.sqrt(Math.max(0, h.vol_ratio ?? 1))));
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = h.side === 'buy' ? '#26a69a55' : '#ef535055'; ctx.fill();
      ctx.strokeStyle = h.side === 'buy' ? '#4dd0c0' : '#ff6b6b'; ctx.lineWidth = 2; ctx.stroke();
      ctx.beginPath(); ctx.arc(x, y, 2, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff'; ctx.fill(); ctx.lineWidth = 1;
      if (g.rowH >= 9) { ctx.fillStyle = '#ffffffd0'; ctx.textAlign = 'left'; ctx.fillText('abs?', x + r + 2, y); }
    }
  }
  ctx.restore();
}

/** Walls as bars along the right edge of the price area, on the footprint and the heatmap alike. */
export function drawWalls(ctx: CanvasRenderingContext2D, mainW: number, mainH: number, rowY: (p: number) => number, rowH: number,
  wallsIn: Wall[], fmt: (q: number) => string, width = 70, nowMs = Date.now(), dec = 2) {
  const walls = topWalls(wallsIn, 8);
  if (!walls.length) return;
  const max = Math.max(...walls.map((w) => w.size));
  ctx.save();
  ctx.font = '10px "JetBrains Mono", Consolas, monospace';
  ctx.textBaseline = 'middle'; ctx.textAlign = 'right';
  for (const w of walls) {
    const y = rowY(w.price), h = Math.max(2, rowH - 1);
    if (y + h < 0 || y > mainH) continue;
    const len = Math.max(6, (w.size / max) * width);
    const c = w.side === 'bid' ? COL.bidWall : COL.askWall;
    ctx.fillStyle = c + '50'; ctx.fillRect(mainW - len, y + 0.5, len, h);
    ctx.fillStyle = c; ctx.fillRect(mainW - 2, y + 0.5, 2, h);
    ctx.strokeStyle = c + 'a0'; ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(0, Math.round(y + h / 2) + 0.5); ctx.lineTo(mainW - len, Math.round(y + h / 2) + 0.5); ctx.stroke();
    ctx.setLineDash([]);
    if (rowH >= 8) {
      const txt = wallLabel(w, nowMs, fmt, dec);
      const tw = ctx.measureText(txt).width;
      ctx.fillStyle = '#000000a8'; ctx.fillRect(mainW - tw - 10, y + h / 2 - 8, tw + 8, 16);
      ctx.fillStyle = w.persistent ? '#ffffffe0' : '#ffffff90'; // flash walls read fainter than held ones
      ctx.fillText(txt, mainW - 6, y + h / 2);
    }
  }
  ctx.restore();
}
