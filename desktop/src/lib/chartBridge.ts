// Bridges the Vela workspace with the engine: AI chart commands, position lines you can drag to
// move SL/TP, pending-order lines (drag SL/TP; drag the entry to move the order, behind a confirm with the risk
// preview, where the broker can change a pending price), and screenshots for the AI. Only the active cell's chart
// is driven.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { api, onEvent } from './api';
import { getState, setState, toast, type Pending, type Position } from './store';

let ws: VelaWorkspace | null = null;
const AI_MARK = 'tt-ai';
const ORDER_MARK = 'tt-order';
const aiIds = new Set<string>();
// drawing id -> what it stands for
type LineKind = 'entry' | 'sl' | 'tp' | 'pentry' | 'psl' | 'ptp';
const orderLines = new Map<string, { account: string; ticket: number; kind: LineKind; price?: number; label?: string; locked?: boolean }>();
let linesAccount = '';
// per account: can the broker change a pending order's price (GET /accounts/{id}/caps)? unknown = not offered
const moveCaps = new Map<string, boolean>();
const capsAsked = new Set<string>();
function movable(acc: string): boolean { return moveCaps.get(acc) === true; }
function askCaps(acc: string) {
  if (!acc || capsAsked.has(acc)) return;
  capsAsked.add(acc);
  api<{ move_pending: boolean }>(`/accounts/${encodeURIComponent(acc)}/caps`)
    .then((r) => {
      moveCaps.set(acc, !!r.move_pending);
      if (!r.move_pending) setTimeout(() => capsAsked.delete(acc), 30_000); // e.g. not connected yet: ask again later
      queueMicrotask(syncOrderLines);
    })
    .catch(() => { capsAsked.delete(acc); });
}

// ----- moving a pending order's entry: the drag opens a confirm (PendingMove.tsx); nothing moves before it -----
export interface PendingMoveAsk { account: string; ticket: number; from: number; to: number; drawingId: string; order: Pending }
let moveAsk: PendingMoveAsk | null = null;
const moveSubs = new Set<() => void>();
export function getPendingMoveAsk(): PendingMoveAsk | null { return moveAsk; }
export function onPendingMoveAsk(f: () => void): () => void { moveSubs.add(f); return () => { moveSubs.delete(f); }; }
function setMoveAsk(a: PendingMoveAsk | null) { moveAsk = a; moveSubs.forEach((f) => f()); }
/** Close the confirm. cancelled: put the line back at the order's real price. */
export function endPendingMove(cancelled: boolean) {
  const a = moveAsk;
  setMoveAsk(null);
  if (a && cancelled) snapBack(a.drawingId);
}
/** Open the move confirm for a pending order as if its entry line had been dragged to `price` (the chart drag
 *  calls this; also the test hook in dev builds). */
export function requestPendingMove(account: string, ticket: number, price: number, drawingId = ''): boolean {
  const o = (getState().pendings[account] || []).find((x) => x.ticket === ticket);
  if (!o) { toast('That pending order is gone (filled or cancelled)', 'bad'); if (drawingId) snapBack(drawingId); return false; }
  if (!movable(account)) { toast("This broker can't change a pending order's price: cancel it and place a new one", 'bad'); if (drawingId) snapBack(drawingId); return false; }
  const prev = moveAsk;
  moveAsk = null; // a second drag replaces the first confirm: its line goes back first
  if (prev?.drawingId && prev.drawingId !== drawingId) snapBack(prev.drawingId);
  setMoveAsk({ account, ticket, from: o.price, to: price, drawingId, order: o });
  return true;
}
if (import.meta.env.DEV) (window as any).__ttPendingMove = (ticket: number, price: number) => requestPendingMove(getState().activeAccount, ticket, price);
/** Put a dragged line back where the broker has it. */
function snapBack(id: string) {
  const cur = orderLines.get(id);
  if (!cur) return;
  orderLines.set(id, { ...cur, price: Number.NaN }); // forces the redraw at the real price
  syncOrderLines();
}
// one window answers AI chart requests: the one used last
const WINDOW_ID = Math.random().toString(36).slice(2);
const markFocus = () => localStorage.setItem('tt.focusWindow', WINDOW_ID);
window.addEventListener('focus', markFocus);
window.addEventListener('pointerdown', markFocus);
if (!localStorage.getItem('tt.focusWindow')) markFocus();
let syncing = false;

export function attachWorkspace(w: VelaWorkspace) {
  ws = w;
  if (import.meta.env.DEV) (window as any).__ttWorkspace = w; // test hook, dev builds only
  const chart = w.chart as any;
  // drop lines left over from a previous session (they are rebuilt from live positions)
  try {
    const stale = (chart.drawings.all() as any[]).filter((d) => d.props?.tt === AI_MARK || d.props?.tt === ORDER_MARK).map((d) => d.id);
    if (stale.length) chart.drawings.removeMany(stale);
  } catch { /* chart not ready yet */ }
  chart.on('drawing:edited', (e: any) => onDrawingEdited(e));
  chart.on('market:changed', (e: any) => {
    setState({ activeSymbol: stripPrefix(e.symbol), activeTimeframe: e.timeframe });
    syncOrderLines();
  });
}

export function detachWorkspace() { ws = null; orderLines.clear(); aiIds.clear(); }

function stripPrefix(s: string) { return s.includes(':') ? s.split(':').pop()! : s; }

function chart(): any {
  if (!ws) throw new Error('no chart window');
  return ws.chart as any;
}

function lastTime(): number {
  const r = chart().getVisibleRange?.();
  return r?.to ?? Date.now();
}

// ----- position lines -----------------------------------------------------------------
export function syncOrderLines() {
  if (!ws) return;
  const { activeAccount, positions, pendings, activeSymbol } = getState();
  const list: Position[] = (positions[activeAccount] || []).filter((p) => p.symbol === activeSymbol);
  const plist: Pending[] = (pendings[activeAccount] || []).filter((o) => o.symbol === activeSymbol);
  askCaps(activeAccount);
  const canMove = movable(activeAccount);
  const c = chart();
  syncing = true;
  try {
    if (linesAccount !== activeAccount) { // account switched: drop every line of the previous account
      c.drawings.removeMany([...orderLines.keys()]);
      orderLines.clear();
      linesAccount = activeAccount;
    }
    const want = new Map<string, { ticket: number; kind: LineKind; price: number; label: string; color: string; locked: boolean }>();
    for (const p of list) {
      const side = p.side === 'buy' ? 'Buy' : 'Sell';
      want.set(`${p.ticket}:entry`, { ticket: p.ticket, kind: 'entry', price: p.open_price, label: `${side} ${p.volume}`, color: p.side === 'buy' ? '#3d8bfd' : '#f0a020', locked: true });
      if (p.sl != null) want.set(`${p.ticket}:sl`, { ticket: p.ticket, kind: 'sl', price: p.sl, label: 'SL (drag)', color: '#ef5350', locked: false });
      if (p.tp != null) want.set(`${p.ticket}:tp`, { ticket: p.ticket, kind: 'tp', price: p.tp, label: 'TP (drag)', color: '#26a69a', locked: false });
    }
    for (const o of plist) {
      const what = `${o.side === 'buy' ? 'Buy' : 'Sell'} ${o.type.replace('_', ' ')} ${o.volume}`;
      want.set(`${o.ticket}:pentry`, { ticket: o.ticket, kind: 'pentry', price: o.price, label: canMove ? `${what} (drag to move)` : what,
        color: o.side === 'buy' ? '#3d8bfd' : '#f0a020', locked: !canMove || o.type === 'stop_limit' });
      if (o.sl != null) want.set(`${o.ticket}:psl`, { ticket: o.ticket, kind: 'psl', price: o.sl, label: 'SL (drag)', color: '#ef5350', locked: false });
      if (o.tp != null) want.set(`${o.ticket}:ptp`, { ticket: o.ticket, kind: 'ptp', price: o.tp, label: 'TP (drag)', color: '#26a69a', locked: false });
    }
    const have = new Map<string, string>(); // key -> drawing id
    for (const [id, v] of orderLines) have.set(`${v.ticket}:${v.kind}`, id);
    for (const [key, id] of have) {
      if (!want.has(key)) { c.drawings.remove(id); orderLines.delete(id); }
    }
    for (const [key, w] of want) {
      const id = have.get(key);
      const text = { value: w.label, size: 'small', hAlign: 'right', vAlign: 'center', color: w.color };
      if (id) {
        const cur = orderLines.get(id)!;
        if (moveAsk && moveAsk.drawingId === id) continue; // the confirm is open: the line stays where it was dropped
        if (cur.price !== w.price || cur.label !== w.label) { // update only on a real change: no undo-history churn
          c.drawings.update(id, { anchors: [{ time: lastTime(), price: w.price }], text });
          orderLines.set(id, { ...cur, price: w.price, label: w.label });
        }
        if (cur.locked !== w.locked) { c.drawings.lock(id, w.locked); orderLines.set(id, { ...orderLines.get(id)!, locked: w.locked }); }
      } else {
        const d = c.drawings.add('hline', {
          anchors: [{ time: lastTime(), price: w.price }],
          style: { lineColor: w.color, lineWidth: 1, lineStyle: w.kind === 'entry' ? 'solid' : w.kind === 'pentry' ? 'dotted' : 'dashed' },
          text, props: { tt: ORDER_MARK },
        });
        if (d) {
          orderLines.set(d.id, { account: activeAccount, ticket: w.ticket, kind: w.kind, price: w.price, label: w.label, locked: w.locked });
          if (w.locked) c.drawings.lock(d.id, true);
        }
      }
    }
  } finally {
    syncing = false;
  }
}

async function onDrawingEdited(e: any) {
  if (syncing) return;
  const ids: string[] = e?.ids ?? (e?.id ? [e.id] : []);
  for (const id of ids) {
    const line = orderLines.get(id);
    if (!line || line.kind === 'entry') continue;
    const d = (chart().drawings.all() as any[]).find((x) => x.id === id);
    if (!d) continue;
    const price = d.anchors[0].price;
    if (!(price > 0) || price === line.price) continue; // a style edit, or dropped where it was
    const activeAccount = line.account;
    if (line.kind === 'pentry') { requestPendingMove(activeAccount, line.ticket, price, id); continue; }
    const { positions, pendings } = getState();
    const exists = line.kind === 'psl' || line.kind === 'ptp'
      ? (pendings[activeAccount] || []).some((x) => x.ticket === line.ticket)
      : (positions[activeAccount] || []).some((x) => x.ticket === line.ticket);
    if (!exists) { snapBack(id); continue; }
    const which = line.kind === 'sl' || line.kind === 'psl' ? 'sl' : 'tp';
    try {
      // SL / TP of a position or a pending order: the engine re-checks any change that adds risk
      const r = await api(`/positions/${encodeURIComponent(activeAccount)}/${line.ticket}/modify`, { json: which === 'sl' ? { sl: price } : { tp: price } });
      if (r.ok === false) throw new Error(r.message || 'refused');
      toast(`${which.toUpperCase()} moved to ${price.toFixed(5).replace(/0+$/, '')}`, 'good');
    } catch (err: any) {
      toast(`Could not move ${which.toUpperCase()}: ${err.message}`, 'bad');
      snapBack(id); // back to the broker's truth
    }
  }
}

// ----- AI requests from the engine -------------------------------------------------------------
async function handleUiRequest(method: string, params: any): Promise<any> {
  const c = chart();
  switch (method) {
    case 'chart_set': {
      await c.setMarket({ symbol: params.symbol ?? undefined, timeframe: params.timeframe ?? undefined });
      return { ok: true, symbol: c.market.symbol, timeframe: c.market.timeframe };
    }
    case 'chart_draw': {
      const pts = (params.points || []).map((p: any) => ({ time: p.time_ms ?? lastTime(), price: p.price }));
      const type = ({ hline: 'hline', trendline: 'trendline', rect: 'box', label: 'text' } as Record<string, string>)[params.kind];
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
      const res = await c.runScript(params.source);
      if (!res.ok) return { ok: false, error: String(res.error?.message ?? res.error) };
      const run = res.run;
      const plots = run?.plots ? Object.fromEntries(Object.entries(run.plots).slice(0, 12)) : undefined;
      if (!params.attach) res.remove?.();
      return { ok: true, attached: !!params.attach, title: run?.title, plots, warnings: run?.warnings };
    }
  }
  return { error: `unknown method ${method}` };
}

onEvent(async (e) => {
  if (e.type === 'account') queueMicrotask(syncOrderLines);
  if (e.type !== 'ui_request') return;
  if (!ws || localStorage.getItem('tt.focusWindow') !== WINDOW_ID) return;
  let result: any;
  try { result = await handleUiRequest(e.method, e.params || {}); } catch (err: any) { result = { error: String(err?.message || err) }; }
  try { await api(`/ui/response/${e.id}`, { json: result }); } catch { /* engine gone */ }
});

export function setChartSymbol(symbol: string, timeframe?: string) {
  setState({ activeSymbol: symbol, ...(timeframe ? { activeTimeframe: timeframe } : {}) });
  if (ws) (ws.chart as any).setMarket({ symbol, ...(timeframe ? { timeframe } : {}) }).catch(() => {});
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
  const d = c.drawings.add('position', {
    anchors: [{ time: t0, price: entry }, { time: t0 + span, price: sl }, { time: t0 + span, price: target }],
    props: { tt: 'tt-plan' }, accountBalance: balance, riskPercent: riskPct,
  });
  return !!d;
}
