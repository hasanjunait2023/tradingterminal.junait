// Replay of an own trade on the chart: switch to its symbol at a timeframe that fits it, frame the
// time range, and draw the entry, exit, first stop loss and take profit. "Step through" also starts
// Vela's bar replay a little before the entry, so the trade can be re-lived bar by bar.
import { api } from './api';
import { getWorkspace, setChartSymbol } from './chartBridge';
import { toast } from './store';
import { replayFrame } from '../panels/journalMetrics';

const MARK = 'tt-replay';
let drawn: string[] = []; // Vela keeps no custom props on most drawing types, so track the ids
if (import.meta.env.DEV) (window as Window & { __ttReplayIds?: () => string[] }).__ttReplayIds = () => [...drawn]; // test hook, dev builds only

export interface ReplayData {
  trade: { account_id: string; position_id: number; symbol: string; side: string; open_ms: number; close_ms: number | null; avg_entry: number; avg_exit: number | null; net: number };
  sl: number | null; tp: number | null;
  deals: { entry: string; price: number; time_ms: number; volume: number }[];
}

export function clearReplay() {
  const c = getWorkspace()?.chart;
  if (!c || !drawn.length) return;
  try { c.drawings.removeMany(drawn); } catch { /* chart rebuilt */ }
  drawn = [];
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Open the trade on the chart. Returns false when no chart is open in this window. */
export async function openReplay(account: string, positionId: number, stepThrough = false): Promise<boolean> {
  const ws = getWorkspace();
  if (!ws?.chart) { toast('Open a chart to replay the trade', 'bad'); return false; }
  const d = await api<ReplayData>(`/journal/replay/${encodeURIComponent(account)}/${positionId}`);
  const t = d.trade;
  const f = replayFrame(t);
  clearReplay();
  setChartSymbol(t.symbol, f.timeframe);
  const c = ws.chart;
  try { await c.setMarket({ symbol: t.symbol, timeframe: f.timeframe }); } catch { /* setChartSymbol already asked */ }
  await wait(600);
  const end = t.close_ms ?? Date.now();
  const boxEnd = Math.max(end, t.open_ms + f.barMs * 12); // a scalp still gets a readable box
  const buy = t.side === 'buy';
  type Drawings = typeof c.drawings;
  const add = (type: Parameters<Drawings['add']>[0], spec: NonNullable<Parameters<Drawings['add']>[1]>) => {
    try { const x = c.drawings.add(type, { ...spec, props: { tt: MARK } }); if (x) { drawn.push(x.id); c.drawings.lock?.(x.id, true); } } catch { /* refused */ }
  };
  if (d.sl != null) {
    // Long/Short Position box: entry, stop and target from the entry bar to the exit bar
    const target = d.tp ?? t.avg_entry + (t.avg_entry - d.sl) * 2;
    add('position', { anchors: [{ time: t.open_ms, price: t.avg_entry }, { time: boxEnd, price: d.sl }, { time: boxEnd, price: target }] });
  }
  const col = t.net >= 0 ? '#26a69a' : '#ef5350';
  if (t.avg_exit != null) {
    add('trendline', { anchors: [{ time: t.open_ms, price: t.avg_entry }, { time: end, price: t.avg_exit }],
      style: { lineColor: col, lineWidth: 2, lineStyle: 'dashed' } });
  }
  add('text', { anchors: [{ time: t.open_ms, price: t.avg_entry }], text: { value: `${buy ? 'Buy' : 'Sell'} ${t.avg_entry}`, size: 'small', hAlign: 'right', vAlign: buy ? 'top' : 'bottom', color: buy ? '#3d8bfd' : '#f0a020' } });
  if (t.avg_exit != null) {
    add('text', { anchors: [{ time: end, price: t.avg_exit }], text: { value: `Exit ${t.avg_exit} (${t.net >= 0 ? '+' : ''}${t.net.toFixed(2)})`, size: 'small', hAlign: 'left', vAlign: buy ? 'bottom' : 'top', color: col } });
  }
  try { c.setVisibleRange({ from: f.from, to: f.to }); } catch { /* older Vela */ }
  if (stepThrough && c.replay?.start) {
    try { await c.replay.start({ from: t.open_ms - f.barMs * 10 }); toast('Bar replay from just before the entry: use the replay controls to step', 'info'); } catch { /* no replay */ }
  }
  return true;
}
