// Turns each Spec into a Vela native indicator. Heavy compute stays small (O(n·len) at worst on
// the chart's loaded bars); every output id comes from stableSeriesId so a recompute patches in place.
import { registerNativeIndicator, stableSeriesId } from '@luxalgo/vela/plugin';
import type { Bar } from './math.ts';
import { defaults, type ComputeEnv, type InputVal, type Output, type Spec } from './spec.ts';
import { OSCILLATOR_SPECS } from './oscillators.ts';
import { AUTO_SPECS } from './auto.ts';
import { SESSION_SPECS } from './sessions.ts';
import { STAT_SPECS } from './stats.ts';
import { TRADER_SPECS } from './trader.ts';
import { PRAVEX_SPECS } from './pravex.ts';
import { DIVERGENCE_SPECS } from './divergence.ts';

export const ALL_SPECS: Spec[] = [...OSCILLATOR_SPECS, ...AUTO_SPECS, ...SESSION_SPECS, ...STAT_SPECS, ...TRADER_SPECS, ...PRAVEX_SPECS, ...DIVERGENCE_SPECS];

const DASH = (s?: string) => (s === 'dashed' || s === 'dotted' ? s : 'solid') as 'solid' | 'dashed' | 'dotted';

/** Bar index -> time, extrapolating past the last bar by the median bar spacing. */
function timeOf(bars: readonly Bar[]) {
  const n = bars.length;
  const step = n > 1 ? Math.max(1, (bars[n - 1]!.time - bars[Math.max(0, n - 21)]!.time) / Math.min(20, n - 1)) : 60_000;
  return (k: number) => (k < 0 ? bars[0]!.time : k < n ? bars[Math.round(k)]!.time : bars[n - 1]!.time + (k - (n - 1)) * step);
}

export function toVela(type: string, bars: readonly Bar[], out: Output): Record<string, unknown> {
  const id = (kind: Parameters<typeof stableSeriesId>[0]['kind'], title: string, ordinal: number) => stableSeriesId({ instanceId: type, kind, title, ordinal });
  const T = timeOf(bars);
  const series: unknown[] = (out.plots ?? []).map((p, j) => ({
    id: id('line', p.title, j), title: p.title, paneId: '', kind: p.kind ?? 'line',
    points: p.values.map((v, k) => ({ time: bars[k]?.time ?? T(k), value: v == null || !Number.isFinite(v) ? null : v, ...(p.colors?.[k] ? { color: p.colors[k] } : {}) })),
    style: { color: p.color, width: p.width ?? (p.kind === 'columns' || p.kind === 'histogram' ? 1 : 1.5), lineStyle: p.dashed ? 'dashed' : 'solid', ...(p.kind === 'histogram' || p.kind === 'columns' || p.kind === 'area' ? { base: 0 } : {}) },
  }));
  if (out.candles) {
    series.push({
      id: id('candle', 'candles', 0), title: 'Bars', paneId: '', kind: 'candle',
      bars: bars.map((b) => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close })),
      barColors: out.candles.colors.map((c) => (c ? { color: c, wickColor: c, borderColor: c } : null)),
    });
  }
  if (out.markers?.length) {
    series.push({
      id: id('markers', 'markers', 0), title: 'Signals', paneId: '', kind: 'markers',
      display: { legend: false, dataWindow: false, priceScale: false },
      markers: out.markers.filter((m) => bars[m.index]).map((m) => ({ time: bars[m.index]!.time, position: m.position, shape: m.shape, color: m.color, text: m.text, size: 'small' })),
    });
  }
  const fills = (out.fills ?? []).map((f, j) => ({ id: id('fill', `fill${j}`, j), paneId: '', fromSeriesId: (series[f.a] as { id: string })?.id, toSeriesId: (series[f.b] as { id: string })?.id, color: f.color })).filter((f) => f.fromSeriesId && f.toSeriesId);
  const priceLines = (out.levels ?? []).map((l, j) => ({ id: id('hline', l.title ?? `level${j}`, j), paneId: '', price: l.price, color: l.color ?? 'rgba(120,123,134,0.6)', lineStyle: DASH(l.style ?? 'dashed'), width: 1, title: l.title }));
  const lines = (out.segs ?? []).map((s, j) => ({
    id: id('line', `seg${j}`, j), paneId: '', xloc: 'bar_time', x1: T(s.x1), y1: s.y1, x2: T(s.x2), y2: s.y2, extend: s.extend ?? 'none',
    color: s.color, invisible: false, width: s.width ?? 1, style: DASH(s.style), arrowLeft: false, arrowRight: false,
  }));
  const boxes = (out.boxes ?? []).map((b, j) => ({
    id: id('box', `box${j}`, j), paneId: '', xloc: 'bar_time', left: T(b.left), right: T(b.right), top: b.top, bottom: b.bottom, extend: 'none',
    bgColor: b.bg, borderColor: b.border ?? 'rgba(0,0,0,0)', borderWidth: b.border ? 1 : 0, borderStyle: 'solid', text: b.text, textColor: '#b2b5be',
    textSize: 'tiny', hAlign: 'left', vAlign: 'top', wrap: false, fontFamily: 'default', bold: false, italic: false,
  }));
  const labels = (out.labels ?? []).map((l, j) => ({
    id: id('label', `label${j}`, j), paneId: '', xloc: 'bar_time', x: T(l.index), y: l.price, yloc: 'price', text: l.text, style: l.style ?? 'label_left',
    color: l.color, textColor: l.textColor ?? '#ffffff', size: 'small', textAlign: 'left', fontFamily: 'default',
  }));
  const allTables = [...(out.table ? [out.table] : []), ...(out.tables ?? [])];
  const tables = allTables.map((t, ti) => ({
    id: id('table', `table${ti}`, ti), paneId: '', position: t.position, columns: Math.max(...t.rows.map((r) => r.length)), rows: t.rows.length,
    bgColor: 'rgba(19,23,34,0.85)', frameColor: '#2a2e39', frameWidth: 1, borderColor: '#2a2e39', borderWidth: 1, merges: [],
    cells: t.rows.map((r, ri) => r.map((text, ci) => ({ text, textColor: '#d1d4dc', bgColor: t.colors?.[ri]?.[ci] ?? undefined, hAlign: 'center', vAlign: 'center', textSize: 'small', fontFamily: 'default', bold: ri === 0, italic: false }))),
  }));
  const backgrounds = (out.backgrounds ?? []).map((g, j) => ({ id: id('background', `bg${j}`, j), paneId: '', from: g.from, to: g.to, color: g.color }));
  return { series, fills, priceLines, lines, boxes, labels, tables, backgrounds };
}

function register(spec: Spec) {
  registerNativeIndicator({
    type: spec.type,
    title: spec.title,
    shortTitle: spec.short,
    paneHint: spec.overlay ? 'price' : 'new',
    overlay: spec.overlay,
    multiInstance: spec.multi ?? false,
    reactsToViewport: spec.viewport ?? false,
    waitsForHistory: true,
    inputsSchema: () => spec.inputs.map((i) => ({ key: i.key, title: i.title, type: i.type === 'symbol' ? 'string' : i.type, defval: i.defval, min: i.min, max: i.max, step: i.step, options: i.options })),
    defaultInputs: () => defaults(spec),
    create: () => {
      let ctx: any = null;
      let inputs: Record<string, InputVal> = defaults(spec);
      let extra: Record<string, Bar[]> = {};
      let visible: ComputeEnv['visible'];
      let fetchToken = 0;
      let queued = false;
      let timer: ReturnType<typeof setInterval> | null = null;
      const run = () => {
        if (!ctx) return;
        try {
          const bars = ctx.bars() as Bar[];
          const out = spec.compute(bars, inputs, { series: extra, visible, timeframe: ctx.timeframe, symbol: ctx.symbol });
          ctx.emit(toVela(spec.type, bars, out));
        } catch (e) {
          console.warn(`[${spec.type}]`, e);
        }
      };
      // coalesce bursts of ticks into one compute per animation frame
      const schedule = () => { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; run(); }); };
      const fetchExtra = async () => {
        if (!spec.series || !ctx?.fetchSeries) { run(); return; }
        const my = ++fetchToken;
        const want = spec.series(inputs, { symbol: ctx.symbol, timeframe: ctx.timeframe });
        ctx.setStatus?.('loading');
        const bars = ctx.bars() as Bar[];
        const range = { from: (bars[0]?.time ?? Date.now()) - 400 * 86_400_000, to: Date.now() };
        const failed: string[] = [];
        const got = await Promise.all(want.map(async (w) => [`${w.symbol}|${w.timeframe}`,
          await ctx.fetchSeries(w.symbol, w.timeframe, range).catch(() => { failed.push(`${w.symbol} ${w.timeframe}`); return []; })] as const));
        if (my !== fetchToken || !ctx) return;
        extra = Object.fromEntries(got);
        // missing series are labelled, not silently computed as empty
        ctx.setStatus?.(failed.length ? `missing data: ${failed.join(', ')}` : 'idle');
        run();
      };
      return {
        start: (c: any, i: Record<string, InputVal>) => {
          if (timer) clearInterval(timer); // a second start() without stop() must not leak the first interval
          timer = null;
          ctx = c; inputs = { ...defaults(spec), ...i }; void fetchExtra();
          if (spec.refreshMs && spec.series) timer = setInterval(() => { if (ctx) void fetchExtra(); }, spec.refreshMs);
        },
        onBars: schedule,
        onViewport: (r: any) => {
          if (!spec.viewport || !ctx) return;
          const bars = ctx.bars() as Bar[];
          const from = bars.findIndex((b) => b.time >= r.from);
          let to = bars.length - 1;
          while (to > 0 && bars[to]!.time > r.to) to--;
          visible = { from: Math.max(0, from), to };
          schedule();
        },
        setInputs: (i: Record<string, InputVal>) => { inputs = { ...defaults(spec), ...i }; void fetchExtra(); },
        suspend: () => {},
        resume: run,
        stop: () => { ctx = null; fetchToken++; if (timer) clearInterval(timer); timer = null; },
      };
    },
  } as any);
}

let done = false;
export function registerIndicators() {
  if (done) return;
  done = true;
  for (const s of ALL_SPECS) register(s);
}
