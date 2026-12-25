// Bridges the Vela workspace with the engine: AI chart commands, position lines you can drag to
// move SL/TP, and screenshots for the AI. Only the active cell's chart is driven.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import type {
  DrawingPoint, DrawingStyle, DrawingText, DrawingTypeKey, SerializedDrawing, Vela, VelaEventMap,
} from '@luxalgo/vela';
import { api, contract, onEvent } from './api';
import { getState, setState, toast, type Position } from './store';
import { expandTileCalls } from './pineTileSyntax';
import { isPhantomTradeLine, labelAligns } from './tradeLineLabels';

let ws: VelaWorkspace | null = null;

// Precise local shapes for the seams Vela's published types do not cover.
// The position tool keeps its sizing fields as top-level drawing fields
// (not in SerializedDrawing); older runtimes exposed a legacy indicators
// object that current Vela replaced with indicators()/addNativeIndicator().
type DrawingDoc = SerializedDrawing & { accountBalance?: number; riskPercent?: number };
interface DrawingInit {
  anchors?: DrawingPoint[];
  style?: Partial<DrawingStyle>;
  text?: DrawingText;
  props?: Record<string, unknown>;
}
type PositionInit = DrawingInit & { accountBalance?: number; riskPercent?: number };
type LegacyFn = (this: unknown, ...args: unknown[]) => unknown;
interface LegacyIndicators {
  list?: () => unknown;
  add?: LegacyFn;
  setSettings?: LegacyFn;
  remove?: LegacyFn;
}
interface LegacyChart {
  indicators?: LegacyIndicators;
  studies?: () => unknown;
  addIndicator?: LegacyFn;
  setIndicatorSettings?: LegacyFn;
  removeIndicator?: LegacyFn;
}
const legacyOf = (c: Vela): LegacyChart => c as unknown as LegacyChart;
/** AI ui_request params from the engine (untrusted JSON, fields optional). */
interface UiParams {
  symbol?: string;
  timeframe?: string;
  kind?: string;
  color?: string;
  text?: string;
  points?: Array<{ time_ms?: number; price: number }>;
  source?: string;
  attach?: boolean;
  ids?: string[];
  name?: string;
  settings?: Record<string, unknown>;
  symbols?: unknown;
}
type UiResult = Record<string, unknown>;
const errMessage = (err: unknown): unknown => (err as { message?: unknown } | null)?.message;
const AI_MARK = 'tt-ai';
const ORDER_MARK = 'tt-order';
const PREP_MARK = 'tt-prep';
const SIGNAL_MARK = 'tt-signal';
const aiIds = new Set<string>();
// drawing id -> what it stands for
const orderLines = new Map<string, { account: string; ticket: number; kind: 'entry' | 'sl' | 'tp'; price?: number; label?: string }>();
let linesAccount = '';
// one window answers AI chart requests: the one used last
const WINDOW_ID = Math.random().toString(36).slice(2);
const markFocus = () => localStorage.setItem('tt.focusWindow', WINDOW_ID);
window.addEventListener('focus', markFocus);
window.addEventListener('pointerdown', markFocus);
if (!localStorage.getItem('tt.focusWindow')) markFocus();
let syncing = false;
// Boss 2026-12-24: trade lines must say where they came from and be hideable.
// Toggle persisted; default ON. Hiding removes drawings only, never orders.
const LINES_KEY='tt.showTradeLines.v1';
export function showTradeLines(){ try{return localStorage.getItem(LINES_KEY)!=='0'}catch{return true} }
export function setShowTradeLines(on:boolean){ try{localStorage.setItem(LINES_KEY,on?'1':'0')}catch{} syncOrderLines(); syncPrepLines(); }

export function attachWorkspace(w: VelaWorkspace) {
  ws = w;
  if (import.meta.env.DEV) (window as Window & { __ttWorkspace?: VelaWorkspace }).__ttWorkspace = w; // test hook, dev builds only
  const chart = w.chart;
  // drop lines left over from a previous session (they are rebuilt from live positions)
  try {
    for (const c of allCharts()) {
      const stale = c.drawings.all()
        .filter((d) => d.props?.tt === AI_MARK || d.props?.tt === SIGNAL_MARK || isPhantomTradeLine(d, new Set()))
        .map((d) => d.id);
      if (stale.length) c.drawings.removeMany(stale);
    }
  } catch { /* chart not ready yet */ }
  chart.on('drawing:edited', (e) => onDrawingEdited(e));
  chart.on('drawing:dragging', (e) => onPrepDragging(e));
  chart.on('drawing:removed', (e) => onPrepRemoved(e));
  chart.on('market:changed', (e) => {
    setState({ activeSymbol: stripPrefix(e.symbol), activeTimeframe: e.timeframe });
    syncOrderLines();
    syncPrepLines(); // prep lines belong to one symbol: hide on other charts, restore on return
    syncSignalOverlay(); // same one-symbol rule for the signal HVN/absorption overlay
  });
  syncPrepLines(); // lines set before the chart attached (or symbol already matches)
  syncSignalOverlay();
}

export function detachWorkspace() { ws = null; orderLines.clear(); aiIds.clear(); prepIds.clear(); prepState.clear(); prepCurrent = null; signalIds = []; signalDrawnKey = ''; /* signalCurrent kept: re-attach redraws it */ }

function stripPrefix(s: string) { return s.includes(':') ? s.split(':').pop()! : s; }

function chart(): Vela {
  if (!ws) throw new Error('no chart window');
  return ws.chart;
}

function allCharts(): Vela[] {
  if (!ws) return [];
  const out: Vela[] = [];
  try { for (const c of ws.cells() ?? []) if (c?.chart) out.push(c.chart); } catch { /* single cell */ }
  try { if (ws.chart && !out.includes(ws.chart)) out.push(ws.chart); } catch { /* gone */ }
  return out;
}

/** Remove trade-line drawings not owned by the live sync maps. Persisted /
 *  tab-restored prep+position lines are phantom when no real position or
 *  active preparation backs them (Boss 2026-12-24, empty account). */
export function purgePhantomTradeLines() {
  const owned = new Set<string>([...orderLines.keys(), ...prepIds.values()]);
  for (const c of allCharts()) {
    try {
      const stale = c.drawings.all().filter((d) => isPhantomTradeLine(d, owned)).map((d) => d.id);
      if (stale.length) c.drawings.removeMany(stale);
    } catch { /* chart not ready; next sync retries */ }
  }
}

export function syncTradeLines() { purgePhantomTradeLines(); syncOrderLines(); syncPrepLines(); purgePhantomTradeLines(); }

function lastTime(): number {
  const r = chart().getVisibleRange?.();
  return r?.to ?? Date.now();
}

// ----- position lines -----------------------------------------------------------------
export function syncOrderLines() {
  if (!ws) return;
  purgePhantomTradeLines();
  const { activeAccount, positions, activeSymbol } = getState();
  const list: Position[] = showTradeLines() ? (positions[activeAccount] || []).filter((p) => p.symbol === activeSymbol) : [];
  const c = chart();
  syncing = true;
  try {
    if (linesAccount !== activeAccount) { // account switched: drop every line of the previous account
      c.drawings.removeMany([...orderLines.keys()]);
      orderLines.clear();
      linesAccount = activeAccount;
    }
    const want = new Map<string, { ticket: number; kind: 'entry' | 'sl' | 'tp'; price: number; label: string; color: string }>();
    for (const p of list) {
      const side = p.side === 'buy' ? 'Buy' : 'Sell';
      want.set(`${p.ticket}:entry`, { ticket: p.ticket, kind: 'entry', price: p.open_price, label: `Open position · ${side} ${p.volume} · P/L ${p.profit >= 0 ? '+' : ''}${p.profit.toFixed(2)} USD`, color: p.side === 'buy' ? '#3d8bfd' : '#f0a020' });
      if (p.sl != null) want.set(`${p.ticket}:sl`, { ticket: p.ticket, kind: 'sl', price: p.sl, label: 'Open SL · drag to move', color: '#ef5350' });
      if (p.tp != null) want.set(`${p.ticket}:tp`, { ticket: p.ticket, kind: 'tp', price: p.tp, label: 'Open TP · drag to move', color: '#26a69a' });
    }
    const have = new Map<string, string>(); // key -> drawing id
    for (const [id, v] of orderLines) have.set(`${v.ticket}:${v.kind}`, id);
    for (const [key, id] of have) {
      if (!want.has(key)) { c.drawings.remove(id); orderLines.delete(id); }
    }
    const aligns = labelAligns([...want.values()].map((w) => w.price));
    let ai = 0;
    for (const [key, w] of want) {
      const id = have.get(key);
      const text: DrawingText = { value: w.label, size: 'small', hAlign: 'right', vAlign: aligns[ai++] as DrawingText['vAlign'], color: w.color };
      if (id) {
        const cur = orderLines.get(id)!;
        if (cur.price !== w.price || cur.label !== w.label) { // update only on a real change: no undo-history churn
          c.drawings.update(id, { anchors: [{ time: lastTime(), price: w.price }], text });
          orderLines.set(id, { ...cur, price: w.price, label: w.label });
        }
      } else {
        const d = c.drawings.add('hline', {
          anchors: [{ time: lastTime(), price: w.price }],
          style: { lineColor: w.color, lineWidth: 1, lineStyle: w.kind === 'entry' ? 'solid' : 'dashed' },
          text, props: { tt: ORDER_MARK },
        });
        if (d) {
          orderLines.set(d.id, { account: activeAccount, ticket: w.ticket, kind: w.kind, price: w.price, label: w.label });
          if (w.kind === 'entry') c.drawings.lock(d.id, true);
        }
      }
    }
  } finally {
    syncing = false;
  }
}

async function onDrawingEdited(e: VelaEventMap['drawing:edited'] & { ids?: string[] }) {
  if (syncing) return;
  // Long/Short position tool sizing (Boss 2026-12-24 Size 42 / Loss 100 bug):
  // Vela defaults are not Boss's account — stamp real equity + 1% risk.
  try {
    for (const d of chart().drawings.all() as DrawingDoc[]) {
      if (d.type === 'position' && !d.props?.tt && !((d.accountBalance ?? 0) > 0)) {
        const st = getState();
        const equity = st.accounts[st.activeAccount]?.equity;
        if (equity && equity > 0) chart().drawings.update(d.id, { accountBalance: equity, riskPercent: 1 } as Partial<DrawingDoc>);
      }
    }
  } catch { /* chart not ready */ }
  const ids: string[] = e?.ids ?? (e?.id ? [e.id] : []);
  for (const id of ids) {
    const prepKind = prepKindOf(id);
    if (prepKind) { // drag released: final price to the ticket
      if (prepSyncing) continue;
      const d = chart().drawings.all().find((x) => x.id === id);
      const price = d?.anchors?.[0]?.price;
      // echo of our own sync (ticket typing moved the line): not a drag — it must
      // not write back and convert a pips/R level into a price level
      if (typeof price === 'number' && price > 0 && price !== prepState.get(prepKind)?.price) {
        prepState.set(prepKind, { price, label: prepState.get(prepKind)?.label ?? '' });
        prepOnEdit?.(prepKind, price);
      }
      continue;
    }
    const line = orderLines.get(id);
    if (!line || line.kind === 'entry') continue;
    const d = chart().drawings.all().find((x) => x.id === id);
    if (!d) continue;
    const price = d.anchors[0].price;
    const { positions } = getState();
    const activeAccount = line.account;
    const p = (positions[activeAccount] || []).find((x) => x.ticket === line.ticket);
    if (!p) continue;
    // Safety: SL/TP must stay on the correct side of entry (server re-checks).
    const wrongSide = line.kind === 'sl'
      ? (p.side === 'buy' ? price >= p.open_price : price <= p.open_price)
      : (p.side === 'buy' ? price <= p.open_price : price >= p.open_price);
    if (!(price > 0) || wrongSide) {
      toast(`${line.kind.toUpperCase()} must stay ${line.kind === 'sl' ? 'beyond' : 'past'} entry on the correct side — line snapped back`, 'bad');
      syncOrderLines(); continue;
    }
    const sl = price;
    const tp = price;
    try {
      const r = await contract.modifyPosition(activeAccount, p.ticket, line.kind === 'sl' ? { sl } : { tp });
      if (r.ok === false) throw new Error(r.message || 'refused');
      toast(`${line.kind.toUpperCase()} moved to ${price.toFixed(5).replace(/0+$/, '')}`, 'good');
    } catch (err) {
      toast(`Could not move ${line.kind.toUpperCase()}: ${errMessage(err)}`, 'bad');
      syncOrderLines(); // snap back to the broker's truth
    }
  }
}

// ----- trade-preparation lines (Exness-style, Boss 2026-12-22) --------------------------------
// While Boss prepares a trade the chart shows entry / SL / TP lines with lot + projected-$
// chips. SL/TP (and a pending entry) drag live: drawing:dragging streams prices to the
// ticket fields; typing in the ticket moves the lines via setPrepLines. A market entry
// line follows ticks by updating the DRAWING only — no React state per tick, so the panel
// never re-renders or blinks. Deleting a line on the chart (select + Delete) clears that
// level in the ticket, same as the panel's x button.
export type PrepKind = 'entry' | 'sl' | 'tp';
export interface PrepLine { price: number; label: string }
export interface PrepLines {
  account: string; symbol: string; side: 'buy' | 'sell';
  entry: PrepLine | null; sl: PrepLine | null; tp: PrepLine | null;
  /** market entry: line follows the tick (locked); pending entry: draggable */
  entryFollowsTick: boolean;
}
type PrepEdit = (kind: PrepKind, price: number | null) => void;
const prepIds = new Map<PrepKind, string>();
const prepState = new Map<string, { price: number; label: string }>();
let prepCurrent: PrepLines | null = null;
let prepOnEdit: PrepEdit | null = null;
let prepSyncing = false;
const PREP_COLORS: Record<PrepKind, string> = { entry: '#3d8bfd', sl: '#ef5350', tp: '#26a69a' };

export function setPrepLines(lines: PrepLines | null, onEdit?: PrepEdit) {
  prepCurrent = lines;
  if (onEdit) prepOnEdit = onEdit;
  syncPrepLines();
}

/** Draw prep lines only on their own symbol's chart (like syncOrderLines): on any other
 *  symbol the drawings are removed but prepCurrent is kept, so market:changed back to
 *  the prep symbol restores them. */
function syncPrepLines() {
  if (!ws) return;
  purgePhantomTradeLines();
  const lines = showTradeLines() && prepCurrent && prepCurrent.symbol === getState().activeSymbol ? prepCurrent : null;
  const c = chart();
  prepSyncing = true;
  try {
    for (const kind of ['entry', 'sl', 'tp'] as PrepKind[]) {
      const want = lines?.[kind] ?? null;
      const id = prepIds.get(kind);
      if (!want) {
        if (id) { c.drawings.remove(id); prepIds.delete(kind); prepState.delete(kind); }
        continue;
      }
      const color = kind === 'entry' && lines!.side === 'sell' ? '#f0a020' : PREP_COLORS[kind];
      const src = kind === 'entry' ? 'Preparing (not sent) · ' : kind === 'sl' ? 'Preparing SL if hit · ' : 'Preparing TP if hit · ';
      const kinds = (['entry','sl','tp'] as PrepKind[]).filter((k) => lines![k]);
      const vAlign = labelAligns(kinds.map((k) => lines![k]!.price))[kinds.indexOf(kind)];
      const text: DrawingText = { value: src + want.label, size: 'small', hAlign: 'right', vAlign: vAlign as DrawingText['vAlign'], color };
      if (id) {
        const cur = prepState.get(kind);
        if (!cur || cur.price !== want.price || cur.label !== text.value) {
          c.drawings.update(id, { anchors: [{ time: lastTime(), price: want.price }], text });
          prepState.set(kind, { price: want.price, label: text.value });
        }
        if (kind === 'entry') c.drawings.lock(id, !!lines!.entryFollowsTick);
      } else {
        const d = c.drawings.add('hline', {
          anchors: [{ time: lastTime(), price: want.price }],
          style: { lineColor: color, lineWidth: 1, lineStyle: kind === 'entry' ? 'solid' : 'dashed' },
          text, props: { tt: PREP_MARK },
        });
        if (d) {
          prepIds.set(kind, d.id);
          prepState.set(kind, { price: want.price, label: text.value });
          if (kind === 'entry' && lines!.entryFollowsTick) c.drawings.lock(d.id, true);
        }
      }
    }
  } catch { /* chart not ready; next input change re-syncs */ } finally {
    prepSyncing = false;
  }
}

function prepKindOf(id: string): PrepKind | null {
  for (const [kind, pid] of prepIds) if (pid === id) return kind;
  return null;
}

function onPrepDragging(e: VelaEventMap['drawing:dragging']) {
  if (prepSyncing || !prepOnEdit || !e?.docs) return;
  for (const doc of e.docs) {
    const kind = prepKindOf(doc.id);
    const price = doc.anchors?.[0]?.price;
    if (kind && typeof price === 'number' && price > 0 && price !== prepState.get(kind)?.price) {
      prepState.set(kind, { price, label: prepState.get(kind)?.label ?? '' });
      prepOnEdit(kind, price);
    }
  }
}

function onPrepRemoved(e: VelaEventMap['drawing:removed']) {
  if (prepSyncing || !e?.id) return;
  const kind = prepKindOf(e.id);
  if (!kind) return;
  prepIds.delete(kind);
  prepState.delete(kind);
  if (kind !== 'entry') prepOnEdit?.(kind, null); // chart-side x/delete clears the level
}

/** Market entry line follows the tick (drawing update only, throttled by price change). */
function followPrepTick(account: string, symbol: string, bid: number, ask: number) {
  const p = prepCurrent;
  if (!p || !p.entryFollowsTick || !p.entry || p.account !== account || p.symbol !== symbol || p.symbol !== getState().activeSymbol || !ws) return;
  const price = p.side === 'buy' ? ask : bid;
  const id = prepIds.get('entry');
  const prev = prepState.get('entry')?.price;
  if (!id || prev === price) return;
  prepSyncing = true;
  try {
    chart().drawings.update(id, { anchors: [{ time: lastTime(), price }] });
    prepState.set('entry', { price, label: p.entry.label });
    // Exness-style float (Boss 2026-12-24): SL/TP move with price keeping
    // distance/RR (1:1 SL, 1:2 TP) — drawing only, no React state/blinking.
    if (prev != null) {
      const delta = price - prev;
      for (const kind of ['sl', 'tp'] as const) {
        const lid = prepIds.get(kind); const cur = prepState.get(kind);
        if (!lid || !cur) continue;
        const next = cur.price + delta;
        chart().drawings.update(lid, { anchors: [{ time: lastTime(), price: next }] });
        prepState.set(kind, { price: next, label: cur.label });
        prepOnEdit?.(kind, next);
      }
    }
  } catch { /* chart gone */ } finally { prepSyncing = false; }
}

// ----- desk-signal overlay (Signals workspace, Boss 2026-12-24) -------------------------------
// Clicking a signal draws its HVN zone (filled band + POC line) and absorption
// marker (dashed line + label) on that symbol's chart. Drawings are locked,
// tracked by id, removed on clear / symbol change (restored on return), and
// redrawn only when the spec actually changes — no per-tick or per-second
// churn, so the chart never blinks. An expired signal draws grey.
export interface SignalOverlay {
  symbol: string;
  expired: boolean;
  zone: { low: number; high: number; poc: number | null; label: string } | null;
  absorption: { price: number; timeMs: number | null; label: string } | null;
}
let signalCurrent: SignalOverlay | null = null;
let signalIds: string[] = [];
let signalDrawnKey = '';

export function setSignalOverlay(spec: SignalOverlay | null) {
  signalCurrent = spec;
  syncSignalOverlay();
}

function syncSignalOverlay() {
  if (!ws) return;
  const spec = signalCurrent && signalCurrent.symbol === getState().activeSymbol ? signalCurrent : null;
  const key = spec ? JSON.stringify(spec) : '';
  if (key === signalDrawnKey) return; // unchanged: leave the drawings exactly as they are
  const c = chart();
  try {
    if (signalIds.length) c.drawings.removeMany(signalIds);
    signalIds = [];
    signalDrawnKey = key;
    if (!spec) return;
    const zoneColor = spec.expired ? '#8b9099' : '#e2a03a'; // HVN amber, grey once expired
    const absColor = spec.expired ? '#8b9099' : '#6e9fff';
    const range = c.getVisibleRange?.();
    const from = range?.from ?? Date.now() - 3_600_000;
    const to = range?.to ?? Date.now();
    const add = (type: DrawingTypeKey, drawing: DrawingInit) => {
      try {
        const d = c.drawings.add(type, { ...drawing, props: { tt: SIGNAL_MARK } });
        if (d) { signalIds.push(d.id); c.drawings.lock?.(d.id, true); }
      } catch { /* chart refused this drawing type; the rest still draw */ }
    };
    if (spec.zone) {
      if (spec.zone.high > spec.zone.low) {
        // full-width band: the HVN is a price zone, readable at any pan/zoom
        add('box', {
          anchors: [{ time: from, price: spec.zone.high }, { time: to, price: spec.zone.low }],
          style: { lineColor: zoneColor, lineWidth: 1, lineStyle: 'dashed', fillColor: zoneColor, fillOpacity: spec.expired ? 0.05 : 0.12 },
          text: { value: spec.zone.label, size: 'small', hAlign: 'left', vAlign: 'top', color: zoneColor },
        });
      }
      if (spec.zone.poc) {
        add('hline', {
          anchors: [{ time: to, price: spec.zone.poc }],
          style: { lineColor: zoneColor, lineWidth: 1, lineStyle: 'solid' },
          text: { value: spec.zone.high > spec.zone.low ? 'POC' : spec.zone.label, size: 'small', hAlign: 'right', vAlign: 'center', color: zoneColor },
        });
      }
    }
    if (spec.absorption) {
      add('hline', {
        anchors: [{ time: to, price: spec.absorption.price }],
        style: { lineColor: absColor, lineWidth: 1, lineStyle: 'dashed' },
      });
      // marker label at the absorption moment, clamped into the visible range
      // so it is always on screen even when the event has scrolled away
      const span = Math.max(1, to - from);
      const at = Math.min(to - span * 0.02, Math.max(from + span * 0.02, spec.absorption.timeMs ?? to - span * 0.1));
      add('text', {
        anchors: [{ time: at, price: spec.absorption.price }],
        text: { value: `◆ ${spec.absorption.label}`, size: 'small', hAlign: 'left', vAlign: 'bottom', color: absColor },
      });
    }
  } catch { /* chart not ready; next select / market change re-syncs */ }
}

// ----- AI requests from the engine -------------------------------------------------------------
async function handleUiRequest(method: string, params: UiParams): Promise<UiResult> {
  const c = chart();
  switch (method) {
    case 'chart_set': {
      await c.setMarket({ symbol: params.symbol ?? undefined, timeframe: params.timeframe ?? undefined });
      return { ok: true, symbol: c.market.symbol, timeframe: c.market.timeframe };
    }
    case 'chart_draw': {
      const pts = (params.points || []).map((p) => ({ time: p.time_ms ?? lastTime(), price: p.price }));
      const type = ({ hline: 'hline', trendline: 'trendline', rect: 'box', label: 'text' } as Record<string, DrawingTypeKey>)[params.kind ?? ''];
      if (!type || !pts.length) return { error: 'bad drawing' };
      const color = params.color || '#b388ff';
      const d = c.drawings.add(type, {
        anchors: type === 'hline' || type === 'text' ? [pts[0]] : pts.slice(0, 2),
        style: { lineColor: color, lineWidth: 1, lineStyle: 'dashed', fillColor: color, fillOpacity: type === 'box' ? 0.12 : undefined },
        text: params.text ? { value: `AI: ${params.text}`, size: 'small', hAlign: 'right', vAlign: 'top', color } : undefined,
        props: { tt: AI_MARK },
      });
      if (!d) return { error: 'the chart refused this drawing' };
      aiIds.add(d.id);
      return { ok: true, id: d.id };
    }
    case 'chart_clear_ai_layer': {
      c.drawings.removeMany([...aiIds]);
      const n = aiIds.size;
      aiIds.clear();
      return { ok: true, removed: n };
    }
    case 'chart_screenshot': {
      const url: string | null = c.renderer?.screenshot?.() ?? null;
      if (!url) return { error: 'screenshot not supported by this renderer' };
      return { png_base64: url.split(',')[1] };
    }
    case 'run_indicator': {
      let source: string;
      try { source = expandTileCalls(String(params.source ?? '')).source; }
      catch (e) { return { ok: false, error: (e as Error).message }; }
      const res = await c.runScript(source);
      if (!res.ok) return { ok: false, error: String(res.error?.message ?? res.error) };
      const run = res.run;
      const plots = run?.plots ? Object.fromEntries(Object.entries(run.plots).slice(0, 12)) : undefined;
      if (!params.attach) res.remove?.();
      return { ok: true, attached: !!params.attach, title: run?.title, plots, warnings: run?.warnings };
    }
    case 'chart_read': {
      return { ok: true, symbol: c.market.symbol, timeframe: c.market.timeframe,
        visible: c.getVisibleRange?.() ?? null,
        drawings: c.drawings.all().map((d) => ({ id: d.id, type: d.type, anchors: d.anchors, text: d.text?.value })),
        indicators: (legacyOf(c).indicators?.list?.() ?? legacyOf(c).studies?.() ?? []) };
    }
    case 'drawings_list':
      return { drawings: c.drawings.all().map((d) => ({ id: d.id, type: d.type, anchors: d.anchors })) };
    case 'drawings_remove':
      c.drawings.removeMany(params.ids || []); return { ok: true, removed: (params.ids || []).length };
    case 'indicator_add': {
      if (params.source) {
        let source: string;
        try { source = expandTileCalls(String(params.source)).source; }
        catch (e) { return { ok: false, attached: false, error: (e as Error).message }; }
        const r = await c.runScript(source); return { ok: !!r.ok, attached: true, error: r.ok ? undefined : String(r.error?.message ?? r.error) };
      }
      const legacy = legacyOf(c);
      const add = legacy.indicators?.add ?? legacy.addIndicator;
      if (!add) return { error: 'built-in indicator add not exposed; pass Pine source' };
      return { ok: true, result: await add.call(legacy.indicators ?? c, params.name, params.settings || {}) };
    }
    case 'indicator_settings': {
      const legacy = legacyOf(c);
      const set = legacy.indicators?.setSettings ?? legacy.setIndicatorSettings;
      if (!set) return { error: 'indicator settings not exposed by chart runtime' };
      return { ok: true, result: await set.call(legacy.indicators ?? c, params.name, params.settings) };
    }
    case 'indicator_remove': {
      const legacy = legacyOf(c);
      const rm = legacy.indicators?.remove ?? legacy.removeIndicator;
      if (!rm) return { error: 'indicator remove not exposed by chart runtime' };
      return { ok: true, result: await rm.call(legacy.indicators ?? c, params.name) };
    }
    case 'layout_open': {
      if (!ws?.setLayout) return { error: 'layout not available' };
      await ws.setLayout(params.name as string); return { ok: true, layout: params.name };
    }
    case 'watchlist_apply': {
      localStorage.setItem('tt.mcpWatchlist', JSON.stringify(params));
      window.dispatchEvent(new CustomEvent('tt-mcp-watchlist', { detail: params }));
      return { ok: true, applied: params.name, symbols: params.symbols };
    }
  }
  return { error: `unknown method ${method}` };
}

onEvent(async (e) => {
  if (e.type === 'tick') followPrepTick(e.account_id, e.symbol, e.bid, e.ask);
  if (e.type === 'account') queueMicrotask(syncOrderLines);
  if (e.type !== 'ui_request') return;
  if (!ws || localStorage.getItem('tt.focusWindow') !== WINDOW_ID) return;
  let result: UiResult;
  try { result = await handleUiRequest(e.method as string, (e.params || {}) as UiParams); }
  catch (err) { result = { error: String(errMessage(err) || err) }; }
  try { await api(`/ui/response/${e.id}`, { json: result }); } catch { /* engine gone */ }
});

export function setChartSymbol(symbol: string, timeframe?: string) {
  setState({ activeSymbol: symbol, ...(timeframe ? { activeTimeframe: timeframe } : {}) });
  if (ws) ws.chart.setMarket({ symbol, ...(timeframe ? { timeframe } : {}) })
    .catch((e: unknown) => toast(
      `Chart could not switch to ${symbol}${timeframe ? ` ${timeframe}` : ''} (${e instanceof Error ? e.message : 'unknown error'}) — the chart may still show the previous market. Check the symbol on the chart before trading.`, 'bad'));
}

/** The active chart workspace of this window (null when no chart panel is open). */
export function getWorkspace(): VelaWorkspace | null { return ws; }

/** True in the one window that answers chart requests (the one used last): journal screenshots too. */
export function isAnswerWindow(): boolean { return localStorage.getItem('tt.focusWindow') === WINDOW_ID; }

/** Draw a planned trade (entry, stop, first target) as a Long/Short Position box on the chart. */
export function drawPlan(entry: number, sl: number, tp: number | null, balance?: number, riskPct?: number): boolean {
  if (!ws) return false;
  const c = chart();
  const r = c.getVisibleRange?.();
  const t0 = lastTime();
  const span = r ? Math.max(60_000, (r.to - r.from) * 0.15) : 3_600_000;
  const target = tp ?? entry + (entry - sl) * 2;
  const init: PositionInit = {
    anchors: [{ time: t0, price: entry }, { time: t0 + span, price: sl }, { time: t0 + span, price: target }],
    props: { tt: 'tt-plan' }, accountBalance: balance, riskPercent: riskPct,
  };
  const d = c.drawings.add('position', init);
  return !!d;
}
