// Extra price styles: Hollow candles, Volume candles, HLC area, High-low, Renko, Line break, Kagi,
// Point & figure and Range bars. Each is a chart type that hides the base candles and paints its
// own layer. Non-time types draw each brick/column on the time bar where it completed; several on
// one bar share that bar's slot.
import { registerChartType, registerRendererLayer } from '@luxalgo/vela/plugin';
import type { Bar } from '../indicators/math.ts';
import { atrBox, kagi, lineBreak, pointFigure, rangeBars, renko, type Block } from './build.ts';

const UP = '#089981', DN = '#f23645';
type Ctx2 = CanvasRenderingContext2D;
interface Frame { ctx: Ctx2; bars: readonly Bar[]; X: (i: number) => number; Y: (p: number) => number; w: number; from: number; to: number; dpr: number }

function frame(canvas: HTMLCanvasElement, a: any): Frame | null {
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const dpr = a.coords.dpr || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const vr = a.coords.visibleLogicalRange();
  return {
    ctx, bars: a.bars as Bar[], dpr,
    X: (i) => a.coords.logicalToX(i), Y: (p) => a.coords.priceToY(p, a.scale, a.bounds),
    w: Math.max(1, a.coords.pxPerBar()), from: Math.max(0, Math.floor(vr.from) - 1), to: Math.min(a.bars.length - 1, Math.ceil(vr.to) + 1),
  };
}

/** Cache a builder's output until the bars change. */
function cached<T>(build: (b: readonly Bar[]) => T) {
  let key = '', val: T;
  return (b: readonly Bar[]) => {
    const last = b[b.length - 1];
    const k = `${b.length}|${b[0]?.time}|${last?.time}|${last?.close}|${last?.high}|${last?.low}`;
    if (k !== key) { key = k; val = build(b); }
    return val!;
  };
}

/** Group elements by bar so several on one bar split its slot. */
function slots<T extends { index: number }>(items: readonly T[], from: number, to: number) {
  const out: Array<{ item: T; j: number; n: number }> = [];
  let a = 0;
  while (a < items.length) {
    let z = a;
    while (z + 1 < items.length && items[z + 1]!.index === items[a]!.index) z++;
    if (items[a]!.index >= from && items[a]!.index <= to) for (let j = a; j <= z; j++) out.push({ item: items[j]!, j: j - a, n: z - a + 1 });
    a = z + 1;
  }
  return out;
}

function drawBlocks(f: Frame, blocks: readonly Block[], hollowDown = false) {
  const { ctx } = f;
  for (const { item, j, n } of slots(blocks, f.from, f.to)) {
    const slot = (f.w * 0.9) / n;
    const x = f.X(item.index) - (f.w * 0.9) / 2 + j * slot;
    const y1 = f.Y(Math.max(item.open, item.close)), y2 = f.Y(Math.min(item.open, item.close));
    const up = item.close >= item.open;
    ctx.fillStyle = up ? UP : DN;
    ctx.strokeStyle = up ? UP : DN;
    if (item.high != null && item.low != null) {
      ctx.beginPath(); ctx.moveTo(x + slot / 2, f.Y(item.high)); ctx.lineTo(x + slot / 2, f.Y(item.low)); ctx.stroke();
    }
    if (hollowDown && !up) ctx.strokeRect(x + 0.5, y1, Math.max(1, slot - 1.5), Math.max(1, y2 - y1));
    else ctx.fillRect(x + 0.5, y1, Math.max(1, slot - 1), Math.max(1, y2 - y1));
  }
}

interface Style { id: string; label: string; paint: (f: Frame) => void }

const renkoC = cached((b) => renko(b, atrBox(b)));
const lineBreakC = cached((b) => lineBreak(b, 3));
const kagiC = cached((b) => kagi(b, atrBox(b)));
const pnfC = cached((b) => { const box = atrBox(b); return { box, cols: pointFigure(b, box, 3) }; });
const rangeC = cached((b) => rangeBars(b, atrBox(b)));

const STYLES: Style[] = [
  {
    id: 'tt.hollow', label: 'Hollow candles',
    paint: (f) => {
      const { ctx, bars } = f;
      const bw = Math.max(1, f.w * 0.7);
      for (let i = f.from; i <= f.to; i++) {
        const b = bars[i]!;
        const col = i > 0 && b.close < bars[i - 1]!.close ? DN : UP;
        const x = f.X(i);
        ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
        const top = f.Y(Math.max(b.open, b.close)), bot = f.Y(Math.min(b.open, b.close));
        ctx.beginPath(); ctx.moveTo(x, f.Y(b.high)); ctx.lineTo(x, top); ctx.moveTo(x, bot); ctx.lineTo(x, f.Y(b.low)); ctx.stroke();
        if (b.close >= b.open) ctx.strokeRect(x - bw / 2 + 0.5, top + 0.5, bw - 1, Math.max(1, bot - top - 1));
        else ctx.fillRect(x - bw / 2, top, bw, Math.max(1, bot - top));
      }
    },
  },
  {
    id: 'tt.volume-candles', label: 'Volume candles',
    paint: (f) => {
      const { ctx, bars } = f;
      let max = 0;
      for (let i = f.from; i <= f.to; i++) max = Math.max(max, bars[i]!.volume ?? 0);
      for (let i = f.from; i <= f.to; i++) {
        const b = bars[i]!;
        const bw = Math.max(1, f.w * (0.15 + 0.8 * (max ? (b.volume ?? 0) / max : 0.5)));
        const col = b.close >= b.open ? UP : DN;
        const x = f.X(i);
        ctx.strokeStyle = col; ctx.fillStyle = col;
        ctx.beginPath(); ctx.moveTo(x, f.Y(b.high)); ctx.lineTo(x, f.Y(b.low)); ctx.stroke();
        const top = f.Y(Math.max(b.open, b.close)), bot = f.Y(Math.min(b.open, b.close));
        ctx.fillRect(x - bw / 2, top, bw, Math.max(1, bot - top));
      }
    },
  },
  {
    id: 'tt.hlc-area', label: 'HLC area',
    paint: (f) => {
      const { ctx, bars } = f;
      if (f.to <= f.from) return;
      const band = (key: 'high' | 'low', col: string) => {
        ctx.beginPath();
        for (let i = f.from; i <= f.to; i++) { const y = f.Y(bars[i]![key]); if (i === f.from) ctx.moveTo(f.X(i), y); else ctx.lineTo(f.X(i), y); }
        for (let i = f.to; i >= f.from; i--) ctx.lineTo(f.X(i), f.Y(bars[i]!.close));
        ctx.closePath(); ctx.fillStyle = col; ctx.fill();
      };
      band('high', 'rgba(8,153,129,0.25)');
      band('low', 'rgba(242,54,69,0.25)');
      ctx.lineWidth = 1.5; ctx.strokeStyle = '#b2b5be'; ctx.beginPath();
      for (let i = f.from; i <= f.to; i++) { const y = f.Y(bars[i]!.close); if (i === f.from) ctx.moveTo(f.X(i), y); else ctx.lineTo(f.X(i), y); }
      ctx.stroke();
    },
  },
  {
    id: 'tt.high-low', label: 'High-low',
    paint: (f) => {
      const { ctx, bars } = f;
      const bw = Math.max(1, f.w * 0.6);
      for (let i = f.from; i <= f.to; i++) {
        const b = bars[i]!;
        ctx.fillStyle = b.close >= b.open ? UP : DN;
        const top = f.Y(b.high);
        ctx.fillRect(f.X(i) - bw / 2, top, bw, Math.max(1, f.Y(b.low) - top));
      }
    },
  },
  { id: 'tt.renko', label: 'Renko (ATR box)', paint: (f) => drawBlocks(f, renkoC(f.bars)) },
  { id: 'tt.line-break', label: 'Line break (3)', paint: (f) => drawBlocks(f, lineBreakC(f.bars)) },
  { id: 'tt.range', label: 'Range bars (ATR)', paint: (f) => drawBlocks(f, rangeC(f.bars)) },
  {
    id: 'tt.kagi', label: 'Kagi (ATR reversal)',
    paint: (f) => {
      const pts = kagiC(f.bars);
      const { ctx } = f;
      for (let k = 1; k < pts.length; k++) {
        const a = pts[k - 1]!, z = pts[k]!;
        if (z.index < f.from || a.index > f.to) continue;
        ctx.strokeStyle = z.thick ? UP : DN;
        ctx.lineWidth = z.thick ? 3 : 1.25;
        ctx.beginPath();
        ctx.moveTo(f.X(a.index), f.Y(a.price)); ctx.lineTo(f.X(a.index), f.Y(z.price)); ctx.lineTo(f.X(z.index), f.Y(z.price));
        ctx.stroke();
      }
    },
  },
  {
    id: 'tt.pnf', label: 'Point & figure (ATR box, 3)',
    paint: (f) => {
      const { box, cols } = pnfC(f.bars);
      const { ctx } = f;
      ctx.lineWidth = 1.25;
      for (const { item, j, n } of slots(cols, f.from, f.to)) {
        const slot = (f.w * 0.9) / n;
        const cx = f.X(item.index) - (f.w * 0.9) / 2 + (j + 0.5) * slot;
        const lo = Math.min(item.from, item.to), hi = Math.max(item.from, item.to);
        ctx.strokeStyle = item.x ? UP : DN;
        for (let p = lo; p <= hi + 1e-9; p += box) {
          const y1 = f.Y(p + box), y2 = f.Y(p);
          const r = Math.max(1, Math.min(slot, Math.abs(y2 - y1)) / 2 - 1);
          const cy = (y1 + y2) / 2;
          ctx.beginPath();
          if (item.x) { ctx.moveTo(cx - r, cy - r); ctx.lineTo(cx + r, cy + r); ctx.moveTo(cx + r, cy - r); ctx.lineTo(cx - r, cy + r); }
          else ctx.arc(cx, cy, r, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    },
  },
];

let done = false;
export function registerChartTypes() {
  if (done) return;
  done = true;
  for (const s of STYLES) {
    registerChartType({ id: s.id, label: s.label, basePainting: 'none' } as any);
    registerRendererLayer({
      id: s.id,
      placement: 'above-data',
      create: () => {
        let canvas: HTMLCanvasElement | null = null;
        return {
          mount: (c: HTMLCanvasElement) => { canvas = c; },
          render: (a: any) => {
            if (!canvas) return;
            const ctx = canvas.getContext('2d');
            if (a.priceStyle !== s.id) { ctx?.clearRect(0, 0, canvas.width, canvas.height); return; }
            const f = frame(canvas, a);
            if (!f || !f.bars.length) return;
            try { s.paint(f); } catch (e) { console.warn(`[${s.id}]`, e); }
          },
        } as any;
      },
    } as any);
  }
}
