// Chart tools on the single chart: price-alert lines and the long/short position tool to an order.
//
// Alert lines: Alt+A (or right-click > "Add alert here") makes a price alert at the cursor (crossing, once, in the
// app) through the engine's alert routes; each active price-level alert of the chart's account and symbol is drawn
// as a dashed line (plugins/alertLine.ts). Dragging a line saves the alert at the new level (same id: the engine's
// save is an upsert), its × or the Delete key removes the alert. The engine is the truth: lines are rebuilt from
// GET /alerts on load, on a symbol or account change, after an alert fires, and every few seconds, so an alert made,
// paused or deleted in the Alerts panel shows here too. Alerts only notify; nothing here trades.
//
// Position tool: a "Place order from this plan" action on Vela's Long/Short Position drawing (its selection toolbar,
// its right-click menu and its settings) opens PositionOrder.tsx: side, entry, SL and TP from the drawing, the
// engine's risk preview, and nothing is sent before Confirm.
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { registerDrawingAction, registerWidgetAction } from '@luxalgo/vela/plugin';
import { registerIcon } from '@luxalgo/vela/ui';
import { api, onEvent } from './api';
import { getState, toast } from './store';
import {
  ALERT_LINE_TYPE, alertLineLabel, alertLinesFor, alertPriceFrom, lineMayChange, movedAlertBody, newPriceAlert, positionPlan,
  type AlertRow, type PlanLevels,
} from '../panels/chartToolRules';
import { roundToDigits } from '../panels/hotkeyRules';

let ws: VelaWorkspace | null = null;
let rows: AlertRow[] = [];
const lines = new Map<string, { alertId: string; price: number }>(); // drawing id -> its alert
const busy = new Set<string>(); // alert ids with a save or delete in flight: the poll leaves their lines alone
let syncing = false;
let cross: { price: number | null; paneKind?: 'price' | 'study' | null } | null = null;
let lastKey = '';

// ----- digits of the chart's instrument (engine's instrument info; the quote's decimals until it answers) -----
const digitsCache = new Map<string, number>();
const digitsAsked = new Set<string>();
export function instrumentDigits(acc: string, symbol: string): number {
  const key = `${acc}|${symbol}`;
  const known = digitsCache.get(key);
  if (known != null) return known;
  if (acc && symbol && !digitsAsked.has(key)) {
    digitsAsked.add(key);
    api<{ instrument: { digits: number } }>(`/instrument/${encodeURIComponent(acc)}/${encodeURIComponent(symbol)}`)
      .then((i) => { if (Number.isInteger(i.instrument?.digits)) digitsCache.set(key, i.instrument.digits); })
      .catch(() => { digitsAsked.delete(key); });
  }
  const q = getState().quotes[key];
  return Math.max(2, (String(q?.bid ?? '').split('.')[1] || '').length);
}

function chart(): any {
  if (!ws) return null;
  try { return (ws.chart as any) ?? null; } catch { return null; } // destroyed while the account switch rebuilds the chart
}
function where() { const s = getState(); return { acc: s.activeAccount, symbol: s.activeSymbol }; }
const changed = () => window.dispatchEvent(new Event('tt-alerts-changed'));

// ----- alert lines ----------------------------------------------------------------------------------------
export async function refreshAlertLines(): Promise<void> {
  if (!ws) return;
  try { rows = await api<AlertRow[]>('/alerts'); } catch { return; }
  syncAlertLines();
}

/** Make the chart's alert lines match the engine's active price alerts for the chart's account and symbol. */
export function syncAlertLines() {
  const c = chart();
  if (!c) return;
  const { acc, symbol } = where();
  const key = `${acc}|${symbol}`;
  const want = new Map(alertLinesFor(rows, acc, symbol).map((l) => [l.id, l]));
  const digits = instrumentDigits(acc, symbol);
  syncing = true;
  try {
    const all: any[] = c.drawings.all();
    const present = new Set(all.map((d) => d.id));
    const drawnAt = new Map<string, number>(all.map((d) => [d.id, d.anchors?.[0]?.price])); // an undo can move a line back
    for (const [id] of lines) if (!present.has(id)) lines.delete(id); // a symbol switch or an undo took it away
    const byAlert = new Map<string, string>();
    for (const [id, v] of lines) byAlert.set(v.alertId, id);
    // a line of ours the map does not know (a saved layout, an undo that brought one back): drop it
    const strays = all.filter((d) => d.type === ALERT_LINE_TYPE && !lines.has(d.id)).map((d) => d.id);
    if (key !== lastKey) { strays.push(...lines.keys()); lines.clear(); byAlert.clear(); lastKey = key; }
    if (strays.length) c.drawings.removeMany(strays);
    for (const [alertId, id] of byAlert) {
      if (busy.has(alertId)) continue;
      if (!want.has(alertId)) { c.drawings.remove(id); lines.delete(id); }
    }
    for (const [alertId, l] of want) {
      if (busy.has(alertId)) continue;
      const id = byAlert.get(alertId);
      const label = alertLineLabel(l.op);
      if (id) {
        const cur = lines.get(id)!;
        if (cur.price !== l.price || drawnAt.get(id) !== l.price) { c.drawings.update(id, { anchors: [{ time: Date.now(), price: l.price }], props: { label, digits } }); lines.set(id, { alertId, price: l.price }); }
        continue;
      }
      const d = c.drawings.add(ALERT_LINE_TYPE, { anchors: [{ time: Date.now(), price: l.price }], props: { label, digits } });
      if (d) lines.set(d.id, { alertId, price: l.price });
    }
  } catch { /* chart not ready yet: the next pass draws them */ } finally {
    syncing = false;
  }
}

/** Alt+A / right-click / test hook: a price alert at `price` on the chart's symbol. */
export async function createAlertAt(price: number): Promise<string | null> {
  const { acc, symbol } = where();
  if (!acc || !symbol) { toast('Pick an account and a symbol first', 'bad'); return null; }
  const digits = instrumentDigits(acc, symbol);
  const p = roundToDigits(price, digits);
  try {
    const r = await api<AlertRow>('/alerts', { json: newPriceAlert(acc, symbol, p) });
    rows = [{ ...r, active: true } as AlertRow, ...rows.filter((x) => x.id !== r.id)];
    syncAlertLines();
    toast(`Alert set: ${symbol} crossing ${p.toFixed(digits)}`, 'good');
    changed();
    return r.id;
  } catch (e: any) { toast(`Alert not set: ${e.message}`, 'bad'); return null; }
}

/** The price Alt+A uses: the cursor on the price pane, else the market. */
export function alertPriceNow(): number | null {
  const { acc, symbol } = where();
  return alertPriceFrom(cross, getState().quotes[`${acc}|${symbol}`], instrumentDigits(acc, symbol));
}

async function removeAlert(alertId: string, drawingId?: string) {
  const { acc, symbol } = where();
  if (!lineMayChange(rows.find((r) => r.id === alertId), acc, symbol)) { syncAlertLines(); return; } // not this chart's alert
  busy.add(alertId);
  if (drawingId) { lines.delete(drawingId); try { syncing = true; chart()?.drawings.remove(drawingId); } catch { /* gone */ } finally { syncing = false; } }
  try {
    await api(`/alerts/${encodeURIComponent(alertId)}`, { method: 'DELETE' });
    rows = rows.filter((r) => r.id !== alertId);
    toast('Alert removed', 'good');
    changed();
  } catch (e: any) { toast(`Alert not removed: ${e.message}`, 'bad'); } finally {
    busy.delete(alertId);
    syncAlertLines();
  }
}

async function moveAlert(drawingId: string, to: number) {
  const line = lines.get(drawingId);
  if (!line) return;
  const { acc, symbol } = where();
  const digits = instrumentDigits(acc, symbol);
  const price = roundToDigits(to, digits);
  const row = rows.find((r) => r.id === line.alertId);
  const body = row && lineMayChange(row, acc, symbol) ? movedAlertBody(row, price) : null;
  const back = () => { syncing = true; try { chart()?.drawings.update(drawingId, { anchors: [{ time: Date.now(), price: line.price }] }); } catch { /* gone */ } finally { syncing = false; } };
  if (!body) { toast('That alert is gone or no longer a price alert', 'bad'); back(); return; }
  busy.add(line.alertId);
  try {
    const r = await api<AlertRow>('/alerts', { json: body });
    rows = rows.map((x) => (x.id === r.id ? { ...x, ...r, active: true } : x));
    lines.set(drawingId, { alertId: line.alertId, price });
    syncing = true; // snap the line to the saved (rounded) level
    try { chart()?.drawings.update(drawingId, { anchors: [{ time: Date.now(), price }] }); } catch { /* gone */ } finally { syncing = false; }
    toast(`Alert moved to ${price.toFixed(digits)}`, 'good');
    changed();
  } catch (e: any) { toast(`Alert not moved: ${e.message}`, 'bad'); back(); } finally {
    busy.delete(line.alertId);
    syncAlertLines();
  }
}

function onEdited(e: any) {
  if (syncing) return;
  const ids: string[] = e?.ids ?? (e?.id ? [e.id] : []);
  for (const id of ids) {
    const line = lines.get(id);
    if (!line) continue;
    const d = (chart()?.drawings.all() as any[] | undefined)?.find((x) => x.id === id);
    const p = d?.anchors?.[0]?.price;
    if (!(p > 0) || p === line.price) continue; // a style change, or dropped where it was
    void moveAlert(id, p);
  }
}
function onRemoved(e: any) {
  if (syncing) return;
  const line = lines.get(e?.id);
  if (line) void removeAlert(line.alertId); // Delete key / the drawing's own menu: the alert goes too
}
function onClick(e: any) {
  if (e?.part !== 'remove') return;
  const line = lines.get(e.id);
  if (line) void removeAlert(line.alertId, e.id);
}

// ----- the position tool -> PositionOrder.tsx ---------------------------------------------------------------
export interface PositionOrderAsk { drawingId: string; plan: PlanLevels; account: string; symbol: string; at: number }
let posAsk: PositionOrderAsk | null = null;
const posSubs = new Set<() => void>();
export function getPositionOrderAsk(): PositionOrderAsk | null { return posAsk; }
export function onPositionOrderAsk(f: () => void): () => void { posSubs.add(f); return () => { posSubs.delete(f); }; }
/** Close the confirm; given an ask, only if it is still the open one (a late answer to an earlier order must not
 *  close the next plan's confirm). */
export function endPositionOrder(which?: PositionOrderAsk) {
  if (which && posAsk !== which) return;
  posAsk = null; posSubs.forEach((f) => f());
}
/** Open the order confirm for a position drawing (the drawing action calls this; the test hook too). */
export function requestPositionOrder(d: { id: string; type: string; anchors?: readonly { price: number }[] }): boolean {
  const c = chart();
  if (!c) { toast('Open a single chart to place an order from a plan', 'bad'); return false; }
  if (!(c.drawings.all() as any[]).some((x) => x.id === d.id)) { toast('Place orders from a plan on the single chart', 'bad'); return false; }
  const plan = positionPlan(d);
  if ('error' in plan) { toast(plan.error, 'bad'); return false; }
  const { acc, symbol } = where();
  if (!acc) { toast('Pick an account first', 'bad'); return false; }
  posAsk = { drawingId: d.id, plan, account: acc, symbol, at: Date.now() };
  posSubs.forEach((f) => f());
  return true;
}

// ----- registration (once, before any chart is built) -------------------------------------------------------
const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
let registered = false;
export function registerChartTools() {
  if (registered) return;
  registered = true;
  // Lucide (ISC): bell, send
  registerIcon('tt-bell', svg('<path d="M10.268 21a2 2 0 0 0 3.464 0"/><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"/>'));
  registerIcon('tt-order', svg('<path d="M14.536 21.686a.5.5 0 0 0 .937-.024l6.5-19a.496.496 0 0 0-.635-.635l-19 6.5a.5.5 0 0 0-.024.937l7.93 3.18a2 2 0 0 1 1.112 1.11z"/><path d="m21.854 2.147-10.94 10.939"/>'));
  registerWidgetAction({
    id: 'tt.alert-here', target: 'context:body', label: 'Add alert here (Alt+A)', icon: 'tt-bell', order: -100,
    when: (ctx: any) => { const c = chart(); return !!c && ctx.chart === c && ctx.pointer?.paneKind === 'price' && ctx.pointer?.price > 0; },
    run: (ctx: any) => { void createAlertAt(ctx.pointer.price); },
  } as any);
  registerDrawingAction({
    id: 'tt.position-order', icon: 'tt-order', label: 'Place order from this plan', order: -10, surfaces: ['toolbar', 'menu', 'settings'],
    when: (d: any) => d.type === 'position' && !!ws,
    run: (_ctx: any, d: any) => { requestPositionOrder(d); },
  } as any);
}
registerChartTools();

// ----- attach to the single chart ---------------------------------------------------------------------------
export function attachChartTools(w: VelaWorkspace): () => void {
  ws = w;
  lastKey = '';
  lines.clear();
  let c: any = null;
  try { c = w.chart as any; } catch { return () => { if (ws === w) ws = null; }; }
  const offs: Array<() => void> = [];
  const on = (ev: string, f: (e: any) => void) => { try { const off = c.on(ev, f); if (typeof off === 'function') offs.push(off); } catch { /* older Vela */ } };
  on('drawing:edited', onEdited);
  on('drawing:removed', onRemoved);
  on('drawing:click', onClick);
  on('drawing:replaced', () => queueMicrotask(syncAlertLines));
  on('drawing:history', () => queueMicrotask(syncAlertLines));
  on('market:changed', () => queueMicrotask(syncAlertLines));
  try { const off = c.renderer?.onCrosshairMove?.((e: any) => { cross = e; }); if (typeof off === 'function') offs.push(off); } catch { /* no renderer yet */ }
  try {
    const off = (w as any).keymap?.register({
      id: 'tt.alert-at-cursor', keys: 'alt+a', label: 'Add price alert at the cursor', category: 'Chart',
      run: (ev: KeyboardEvent) => { if (ev.repeat) return; const p = alertPriceNow(); if (p == null) toast('No price yet for this symbol', 'bad'); else void createAlertAt(p); },
    });
    if (typeof off === 'function') offs.push(off);
  } catch { /* no keymap */ }
  const offEv = onEvent((e) => { if (e.type === 'alert' || e.type === 'alerts_changed') void refreshAlertLines(); });
  const onLocal = () => void refreshAlertLines();
  window.addEventListener('tt-alerts-changed', onLocal); // the Alerts panel (or another chart tool) changed one
  const t = setInterval(() => { if (document.visibilityState !== 'hidden') void refreshAlertLines(); }, 4000);
  void refreshAlertLines();
  if (import.meta.env.DEV) {
    (window as any).__ttAlertAt = (p: number) => createAlertAt(p);
    (window as any).__ttAlertLines = () => [...lines.entries()].map(([id, v]) => ({ drawingId: id, ...v }));
    (window as any).__ttPositionOrder = (id?: string) => {
      const all: any[] = chart()?.drawings.all() ?? [];
      const d = id ? all.find((x) => x.id === id) : [...all].reverse().find((x) => x.type === 'position');
      return d ? requestPositionOrder(d) : false;
    };
  }
  return () => {
    offs.forEach((f) => { try { f(); } catch { /* chart gone */ } });
    offEv();
    window.removeEventListener('tt-alerts-changed', onLocal);
    clearInterval(t);
    if (ws === w) { ws = null; lines.clear(); cross = null; endPositionOrder(); }
  };
}
