// Drawing tools TradingView has and Vela's built-in set lacks. Each is a defineDrawing tool: its
// shapes are plain geometry over the anchors, so placing, handles, undo, saving and settings come
// from Vela.
import {
  defineDrawing, LINE_FIELDS, TEXT_FIELDS, FILL_FIELDS,
  type ComputeContext, type DrawingDefinition, type DrawingShape, type DrawingStyle,
  type DrawingText, type PathShape, type ShapeBar, type ShapeContext, type TextShape,
} from '@luxalgo/vela/plugin';

type P = readonly [number, number];
const lbl = (at: P, text: string, extra: Partial<TextShape> = {}): TextShape =>
  ({ kind: 'text', at, text, size: 'small', color: 'auto', plate: true, ...extra });
const mid = (a: P, b: P): P => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const path = (pts: readonly P[], closed = false, extra: Partial<PathShape> = {}): PathShape =>
  ({ kind: 'path', points: pts, closed, ...extra });

// Legacy seam (Q1 slice 3, 2026-12-25): these tools were written against
// style {fill,color,width} + text {content}; Vela's DrawingStyle/DrawingText
// name them fillColor/lineColor/lineWidth + value. The runtime spreads the
// legacy keys through untouched and shapes() reads text.content/style.fill
// back, so renaming them here would change visuals/defaults -- that is a
// separate slice needing a screenshot check. Until then the legacy keys are
// typed explicitly below and crossed into defineDrawing at this one cast;
// every shape, context field and compute result is checked against Vela's
// real types.
type LegacyStyle = Partial<DrawingStyle> & { fill?: string; color?: string; width?: number };
type LegacyText = Partial<DrawingText> & { content?: string };
type Ctx<S> = Omit<ShapeContext<Record<string, unknown>, S>, 'style' | 'text'> & {
  style: DrawingStyle & { fill?: string };
  text: (DrawingText & { content?: string }) | undefined;
};
type LegacyDefinition<S> = Omit<DrawingDefinition<Record<string, unknown>, S>, 'style' | 'text' | 'shapes' | 'compute'> & {
  style?: LegacyStyle;
  text?: LegacyText;
  shapes(ctx: Ctx<S>): DrawingShape[];
  compute?(ctx: ComputeContext<Record<string, unknown>>, prev: S | undefined): S | Promise<S>;
};
function define<S = unknown>(def: LegacyDefinition<S>) {
  defineDrawing(def as DrawingDefinition<Record<string, unknown>, S>);
}

/** A multi-point labelled wave (Elliott, patterns): a polyline with a label at each point. */
function wave(type: string, label: string, labels: string[], group = 'patterns', closedFill = false) {
  define({
    type, label, group, anchors: labels.length,
    style: closedFill ? { fill: 'rgba(41,98,255,0.12)' } : undefined,
    settings: closedFill ? [...LINE_FIELDS, ...FILL_FIELDS] : [...LINE_FIELDS],
    shapes: (c) => {
      const pts = c.points.slice(0, labels.length); // extra anchors must not make undefined labels
      if (pts.length < 2) return [];
      const out: DrawingShape[] = [path(pts, false)];
      if (closedFill && pts.length >= 4) out.unshift(path(pts, true, { stroke: null, fill: true, hit: false }));
      pts.forEach((p, i) => {
        const prev = pts[i - 1], next = pts[i + 1];
        const above = (prev ? p[1] <= prev[1] : true) && (next ? p[1] <= next[1] : true);
        out.push(lbl([p[0], p[1] + (above ? -12 : 12)], labels[i]!, { align: 'center', baseline: above ? 'bottom' : 'top' }));
      });
      return out;
    },
  });
}

const ARROW_PATH = (at: P, dir: 'up' | 'down' | 'left' | 'right', s = 10): P[] => {
  const [x, y] = at;
  switch (dir) {
    case 'up': return [[x, y], [x - s, y + s], [x - s / 2.5, y + s], [x - s / 2.5, y + 2.4 * s], [x + s / 2.5, y + 2.4 * s], [x + s / 2.5, y + s], [x + s, y + s]];
    case 'down': return [[x, y], [x - s, y - s], [x - s / 2.5, y - s], [x - s / 2.5, y - 2.4 * s], [x + s / 2.5, y - 2.4 * s], [x + s / 2.5, y - s], [x + s, y - s]];
    case 'left': return [[x, y], [x + s, y - s], [x + s, y - s / 2.5], [x + 2.4 * s, y - s / 2.5], [x + 2.4 * s, y + s / 2.5], [x + s, y + s / 2.5], [x + s, y + s]];
    default: return [[x, y], [x - s, y - s], [x - s, y - s / 2.5], [x - 2.4 * s, y - s / 2.5], [x - 2.4 * s, y + s / 2.5], [x - s, y + s / 2.5], [x - s, y + s]];
  }
};

let done = false;
export function registerDrawings() {
  if (done) return;
  done = true;

  // ----- arrows / notes -------------------------------------------------------------------
  // arrow mark up/down are built in (arrowmarkup, arrowmarkdown); left and right are not
  for (const [type, label, dir] of [['tt.arrow-mark-left', 'Arrow mark left', 'left'], ['tt.arrow-mark-right', 'Arrow mark right', 'right']] as const) {
    define({
      type, label, group: 'annotations', anchors: 1,
      style: { fill: dir === 'left' ? '#f23645' : '#089981', color: 'transparent' },
      settings: [...FILL_FIELDS, ...TEXT_FIELDS],
      shapes: (c) => {
        const p = c.points[0];
        if (!p) return [];
        const out: DrawingShape[] = [path(ARROW_PATH(p, dir), true, { fill: true, stroke: null })];
        if (c.text?.content) out.push(lbl([p[0] + (dir === 'left' ? 30 : -30), p[1] - 16], c.text.content, { align: 'center' }));
        return out;
      },
    });
  }
  define({
    type: 'tt.arrow-marker', label: 'Arrow marker', group: 'annotations', anchors: 2,
    style: { color: '#2962ff', width: 3 },
    settings: [...LINE_FIELDS, ...TEXT_FIELDS],
    shapes: (c) => {
      const [a, b] = c.points;
      if (!a || !b) return [];
      return [{ kind: 'line', from: a, to: b, arrows: 'end' }, ...(c.text?.content ? [lbl(a, c.text.content, { align: 'center', baseline: 'top' })] : [])];
    },
  });
  define({
    type: 'tt.anchored-note', label: 'Anchored note', group: 'annotations', anchors: 2,
    text: { content: 'Note' },
    style: { fill: 'rgba(41,98,255,0.85)' },
    settings: [...TEXT_FIELDS, ...FILL_FIELDS],
    shapes: (c) => {
      const [a, b] = c.points;
      if (!a) return [];
      const at = b ?? [a[0] + 60, a[1] - 40];
      return [{ kind: 'line', from: a, to: at, stroke: { width: 1 } }, { kind: 'marker', at: a, shape: 'circle', size: 6 }, lbl(at, c.text?.content || 'Note', { plate: { fill: c.style?.fill || 'rgba(41,98,255,0.85)', radius: 4, padding: 6 }, maxWidth: 220 })];
    },
  });

  // ----- lines / geometry ------------------------------------------------------------------
  define({
    type: 'tt.double-curve', label: 'Double curve', group: 'shapes', anchors: 3,
    shapes: (c) => {
      const [a, b, m] = c.points;
      if (!a || !b) return [];
      const ctrl = m ?? mid(a, b);
      const mirror: P = [2 * mid(a, b)[0] - ctrl[0], 2 * mid(a, b)[1] - ctrl[1]];
      return [
        { kind: 'curve', d: [['M', a[0], a[1]], ['Q', ctrl[0], ctrl[1], b[0], b[1]]] as const },
        { kind: 'curve', d: [['M', a[0], a[1]], ['Q', mirror[0], mirror[1], b[0], b[1]]] as const },
      ];
    },
  });
  define({
    type: 'tt.sine-line', label: 'Sine line', group: 'geometry', anchors: 2,
    timeExtent: 'all',
    shapes: (c) => {
      const [a, b] = c.points;
      if (!a || !b) return [];
      const half = Math.abs(b[0] - a[0]) || 1; // a = crest, b = trough: half a period apart
      const amp = (a[1] - b[1]) / 2, y0 = (a[1] + b[1]) / 2;
      const pts: P[] = [];
      for (let x = 0; x <= c.width; x += 3) pts.push([x, y0 + amp * Math.cos((Math.PI * (x - a[0])) / half)]);
      return [path(pts, false, { smooth: true })];
    },
  });
  define({
    type: 'tt.cyclic-lines', label: 'Cyclic lines', group: 'geometry', anchors: 2,
    timeExtent: 'all',
    shapes: (c) => {
      const [a, b] = c.points;
      if (!a || !b) return [];
      const step = Math.abs(b[0] - a[0]);
      if (step < 3) return [{ kind: 'line', from: [a[0], 0], to: [a[0], c.height] }];
      const out: DrawingShape[] = [];
      for (let x = a[0]; x <= c.width; x += step) out.push({ kind: 'line', from: [x, 0], to: [x, c.height] });
      return out;
    },
  });
  define({
    type: 'tt.time-cycles', label: 'Time cycles', group: 'geometry', anchors: 2,
    timeExtent: 'all',
    style: { fill: 'rgba(156,39,176,0.08)' },
    settings: [...LINE_FIELDS, ...FILL_FIELDS],
    shapes: (c) => {
      const [a, b] = c.points;
      if (!a || !b) return [];
      const d = Math.abs(b[0] - a[0]);
      if (d < 3) return [];
      const out: DrawingShape[] = [];
      for (let x = Math.min(a[0], b[0]); x <= c.width + d; x += d) out.push({ kind: 'ellipse', center: [x + d / 2, a[1]], rx: d / 2, ry: d / 2, from: Math.PI, to: 2 * Math.PI, fill: true });
      return out;
    },
  });
  define({
    type: 'tt.sector', label: 'Sector', group: 'shapes', anchors: 3,
    style: { fill: 'rgba(41,98,255,0.15)' },
    settings: [...LINE_FIELDS, ...FILL_FIELDS],
    shapes: (c) => {
      const [o, a, b] = c.points;
      if (!o || !a) return [];
      const r = Math.hypot(a[0] - o[0], a[1] - o[1]);
      const t1 = Math.atan2(a[1] - o[1], a[0] - o[0]);
      const t2 = b ? Math.atan2(b[1] - o[1], b[0] - o[0]) : t1 + 0.6;
      const pts: P[] = [o];
      const span = ((t2 - t1 + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      for (let k = 0; k <= 32; k++) { const t = t1 + (span * k) / 32; pts.push([o[0] + r * Math.cos(t), o[1] + r * Math.sin(t)]); }
      return [path(pts, true, { fill: true })];
    },
  });

  // ----- gann / pitchfan ------------------------------------------------------------------
  define({
    type: 'tt.gann-square-fixed', label: 'Gann square fixed', group: 'geometry', anchors: 2,
    style: { color: '#2962ff' },
    shapes: (c) => {
      const [a, b] = c.points;
      if (!a || !b) return [];
      const side = Math.max(Math.abs(b[0] - a[0]), 4);
      const sx = Math.sign(b[0] - a[0]) || 1, sy = Math.sign(b[1] - a[1]) || -1;
      const corner = (fx: number, fy: number): P => [a[0] + sx * side * fx, a[1] + sy * side * fy];
      const out: DrawingShape[] = [{ kind: 'rect', from: a, to: corner(1, 1), fill: 'rgba(41,98,255,0.05)' }];
      for (const f of [0.25, 0.5, 0.75]) {
        out.push({ kind: 'line', from: corner(f, 0), to: corner(f, 1), stroke: { dash: 'dotted', width: 1 } });
        out.push({ kind: 'line', from: corner(0, f), to: corner(1, f), stroke: { dash: 'dotted', width: 1 } });
      }
      for (const [fx, fy] of [[1, 1], [1, 0.5], [0.5, 1], [1, 0.25], [0.25, 1]] as const) out.push({ kind: 'line', from: a, to: corner(fx, fy), stroke: { width: 1 } });
      out.push({ kind: 'line', from: corner(0, 1), to: corner(1, 0), stroke: { width: 1 } });
      return out;
    },
  });
  define({
    type: 'tt.pitchfan', label: 'Pitchfan', group: 'pitchforks', anchors: 3,
    shapes: (c) => {
      const [o, a, b] = c.points;
      if (!o || !a) return [];
      if (!b) return [{ kind: 'line', from: o, to: a }];
      const m = mid(a, b);
      const out: DrawingShape[] = [{ kind: 'line', from: a, to: b, stroke: { dash: 'dashed', width: 1 } }];
      for (const f of [0, 0.25, 0.382, 0.5, 0.618, 0.75, 1]) {
        const t: P = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
        out.push({ kind: 'line', from: o, to: t, extend: 'right', stroke: f === 0.5 ? { width: 2 } : { width: 1 } });
      }
      out.push({ kind: 'marker', at: m, shape: 'diamond', size: 6 });
      return out;
    },
  });

  // ----- patterns ---------------------------------------------------------------------------
  wave('tt.triangle-pattern', 'Triangle pattern', ['A', 'B', 'C', 'D'], 'patterns', true);
  wave('tt.three-drives', 'Three drives pattern', ['0', '1', 'A', '2', 'B', '3', ''], 'patterns');
  wave('tt.elliott-triangle', 'Elliott triangle wave (ABCDE)', ['0', 'A', 'B', 'C', 'D', 'E'], 'patterns');
  wave('tt.elliott-triple-combo', 'Elliott triple combo (WXYXZ)', ['0', 'W', 'X', 'Y', 'X', 'Z'], 'patterns');
  wave('tt.elliott-double-combo', 'Elliott double combo (WXY)', ['0', 'W', 'X', 'Y'], 'patterns');

  // ----- forecasting ----------------------------------------------------------------------
  define({
    type: 'tt.position-forecast', label: 'Position forecast', group: 'measure', anchors: 2,
    style: { color: '#2962ff' },
    shapes: (c) => {
      const [a, b] = c.points;
      if (!a || !b) return [];
      const [ta, tb] = c.anchors;
      const ch = tb.price - ta.price;
      const pct = (ch / ta.price) * 100;
      const up = ch >= 0;
      return [
        { kind: 'line', from: a, to: b, arrows: 'end', stroke: { color: up ? '#089981' : '#f23645', width: 2 } },
        { kind: 'marker', at: a, shape: 'circle', size: 6 },
        lbl([b[0] + 6, b[1]], `${up ? '+' : ''}${c.price(ch)} (${pct.toFixed(2)}%)`, { color: up ? '#089981' : '#f23645', baseline: 'middle' }),
      ];
    },
  });
  define<ReadonlyArray<ShapeBar>>({
    type: 'tt.bars-pattern', label: 'Bars pattern', group: 'measure', anchors: 3,
    placementHint: 'Click the first and last bar to copy, then where to place the copy',
    compute: (c) => {
      const [a, b] = c.anchors;
      return a && b ? c.bars(Math.min(a.time, b.time), Math.max(a.time, b.time)) : [];
    },
    shapes: (c) => {
      const [a, b, t] = c.points;
      const src = c.state ?? [];
      if (!a || !b || !t || src.length < 2) return a && b ? [{ kind: 'rect', from: a, to: b, fill: 'rgba(41,98,255,0.06)', stroke: { dash: 'dashed', width: 1 } }] : [];
      const w = Math.abs(b[0] - a[0]) / src.length;
      const shift = c.anchors[2].price - src[0]!.open;
      const out: DrawingShape[] = [];
      src.forEach((k, i) => {
        const x = t[0] + i * w;
        const col = k.close >= k.open ? 'rgba(8,153,129,0.55)' : 'rgba(242,54,69,0.55)';
        out.push({ kind: 'line', from: [x, c.y(k.high + shift)], to: [x, c.y(k.low + shift)], stroke: { color: col, width: 1 } });
        out.push({ kind: 'rect', from: [x - w * 0.35, c.y(Math.max(k.open, k.close) + shift)], to: [x + w * 0.35, c.y(Math.min(k.open, k.close) + shift)], fill: col, stroke: null });
      });
      return out;
    },
  });
  define({
    type: 'tt.ghost-feed', label: 'Ghost feed', group: 'measure', anchors: { min: 2, max: 40 },
    placementHint: 'Click points of the future path; Enter or double-click to finish',
    shapes: (c) => {
      const pts = c.points;
      if (pts.length < 2) return [];
      const out: DrawingShape[] = [];
      for (let i = 1; i < pts.length; i++) {
        const o = pts[i - 1]!, z = pts[i]!;
        const n = Math.max(1, Math.round(Math.abs(z[0] - o[0]) / 8));
        for (let k = 0; k < n; k++) {
          const f0 = k / n, f1 = (k + 1) / n;
          const y0 = o[1] + (z[1] - o[1]) * f0, y1 = o[1] + (z[1] - o[1]) * f1;
          const x = o[0] + (z[0] - o[0]) * (f0 + f1) / 2;
          const wick = Math.abs(y1 - y0) * 0.6 + 2;
          out.push({ kind: 'line', from: [x, Math.min(y0, y1) - wick], to: [x, Math.max(y0, y1) + wick], stroke: { color: 'rgba(178,181,190,0.5)', width: 1 }, hit: false });
          out.push({ kind: 'rect', from: [x - 2.5, y0], to: [x + 2.5, y1 === y0 ? y0 + 1 : y1], fill: y1 <= y0 ? 'rgba(8,153,129,0.45)' : 'rgba(242,54,69,0.45)', stroke: null, hit: false });
        }
      }
      out.push(path(pts, false, { stroke: { dash: 'dotted', width: 1 } }));
      return out;
    },
  });
}
