// Bridges the Vela workspace with the engine: AI chart commands, position lines you can drag to
// move SL/TP, and screenshots for the AI. Only the active cell's chart is driven.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { api, onEvent } from './api';
import { getState, setState, toast, type Position } from './store';

let ws: VelaWorkspace | null = null;
const AI_MARK = 'tt-ai';
const ORDER_MARK = 'tt-order';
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
  const { activeAccount, positions, activeSymbol } = getState();
  const list: Position[] = (positions[activeAccount] || []).filter((p) => p.symbol === activeSymbol);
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
      want.set(`${p.ticket}:entry`, { ticket: p.ticket, kind: 'entry', price: p.open_price, label: `${side} ${p.volume}`, color: p.side === 'buy' ? '#3d8bfd' : '#f0a020' });
      if (p.sl != null) want.set(`${p.ticket}:sl`, { ticket: p.ticket, kind: 'sl', price: p.sl, label: 'SL (drag)', color: '#ef5350' });
      if (p.tp != null) want.set(`${p.ticket}:tp`, { ticket: p.ticket, kind: 'tp', price: p.tp, label: 'TP (drag)', color: '#26a69a' });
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

async function onDrawingEdited(e: any) {
  if (syncing) return;
  const ids: string[] = e?.ids ?? (e?.id ? [e.id] : []);
  for (const id of ids) {
    const line = orderLines.get(id);
    if (!line || line.kind === 'entry') continue;
    const d = (chart().drawings.all() as any[]).find((x) => x.id === id);
    if (!d) continue;
    const price = d.anchors[0].price;
    const { positions } = getState();
    const activeAccount = line.account;
    const p = (positions[activeAccount] || []).find((x) => x.ticket === line.ticket);
    if (!p) continue;
    const sl = price;
    const tp = price;
    try {
      const r = await api(`/positions/${encodeURIComponent(activeAccount)}/${p.ticket}/modify`, { json: line.kind === 'sl' ? { sl } : { tp } });
      if (r.ok === false) throw new Error(r.message || 'refused');
      toast(`${line.kind.toUpperCase()} moved to ${price.toFixed(5).replace(/0+$/, '')}`, 'good');
    } catch (err: any) {
      toast(`Could not move ${line.kind.toUpperCase()}: ${err.message}`, 'bad');
      syncOrderLines(); // snap back to the broker's truth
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
