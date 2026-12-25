// Journal auto screenshots: a chart picture of the trade's symbol when a position opens (a market
// fill, a pending order that filled, or a trade opened in MT5) and when it closes, uploaded to the
// engine and listed on the trade's journal entry. One window takes them (the one used last).
// When the chart on screen shows another symbol, a hidden chart of the trade's symbol is drawn for
// the picture; if that fails, a short note says why the picture is missing. Off with
// localStorage tt.journal.autoShots = "off". Phone/browser access through the remote gateway takes none.
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { api, isRemote, onEvent } from './api';
import { getWorkspace, isAnswerWindow } from './chartBridge';
import { createEngineProvider } from './engineProvider';
import { getState, type Position } from './store';
import { sameSymbol } from '../panels/journalMetrics';

export type ShotKind = 'entry' | 'exit' | 'manual';
const known = new Map<string, Set<number>>(); // account -> open position tickets seen
const done = new Set<string>();                // account|ticket|kind already taken this session
const ENTRY_DELAY_MS = 1200;                   // let the chart draw the new position lines first

export const autoShotsOn = () => localStorage.getItem('tt.journal.autoShots') !== 'off';
export function setAutoShots(on: boolean) { localStorage.setItem('tt.journal.autoShots', on ? 'on' : 'off'); }

/** The chart canvas as a compact data URL (WebP when the browser encodes it, PNG otherwise).
 *  ``minCssHeight``: refuse a chart squeezed smaller than this (a docked panel pushed it flat). */
type Chart = VelaWorkspace['chart'];

function grab(chart: Chart | null | undefined, minCssHeight = 0): string | null {
  const canvas: HTMLCanvasElement | null = chart?.renderer?.screenshotCanvas?.() ?? null;
  if (canvas && minCssHeight && canvas.height / (window.devicePixelRatio || 1) < minCssHeight) return null;
  if (canvas) {
    try {
      const webp = canvas.toDataURL('image/webp', 0.85);
      if (webp.startsWith('data:image/webp')) return webp;
      return canvas.toDataURL('image/png');
    } catch { /* tainted or lost context: fall through */ }
  }
  return chart?.renderer?.screenshot?.() ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Draw the symbol on a hidden chart, take the picture, throw the chart away. */
async function offscreen(symbol: string, timeframe: string, lines: { price: number; color: string; label: string }[]): Promise<string | null> {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:fixed;left:-20000px;top:0;width:1280px;height:720px;pointer-events:none;';
  document.body.appendChild(host);
  let ws: VelaWorkspace | null = null;
  try {
    ws = new VelaWorkspace(host, {
      layout: false, symbol, timeframe, live: false, theme: getState().theme, persist: false,
      providers: { mt5: () => createEngineProvider(() => getState().activeAccount) },
    });
    const chart = ws.chart;
    await Promise.race([chart?.ready?.(), sleep(8000)]);
    // data.bars is not on Vela's typed DataControl surface; the optional chain
    // keeps this a no-op wait if the runtime does not expose it either.
    const barsOf = () => (chart?.data as { bars?: () => unknown[] } | undefined)?.bars?.();
    for (let i = 0; i < 20 && !(barsOf()?.length ?? 1); i++) await sleep(150);
    for (const l of lines) {
      try {
        chart.drawings.add('hline', { anchors: [{ time: Date.now(), price: l.price }], style: { lineColor: l.color, lineWidth: 1, lineStyle: 'dashed' },
          text: { value: l.label, size: 'small', hAlign: 'right', vAlign: 'center', color: l.color } });
      } catch { /* drawing refused: picture without it */ }
    }
    await sleep(400);
    return grab(chart);
  } catch {
    return null;
  } finally {
    try { ws?.destroy(); } catch { /* already gone */ }
    host.remove();
  }
}

function levelLines(p: Partial<Position> | undefined) {
  if (!p) return [];
  const out: { price: number; color: string; label: string }[] = [];
  if (p.open_price) out.push({ price: p.open_price, color: p.side === 'sell' ? '#f0a020' : '#3d8bfd', label: `${p.side === 'sell' ? 'Sell' : 'Buy'} ${p.volume ?? ''}` });
  if (p.sl) out.push({ price: p.sl, color: '#ef5350', label: 'SL' });
  if (p.tp) out.push({ price: p.tp, color: '#26a69a', label: 'TP' });
  return out;
}

/** Take one picture of ``symbol`` and attach it to the trade. Returns what the engine stored. */
export async function captureFor(account: string, positionId: number, symbol: string, kind: ShotKind, note = '', pos?: Partial<Position>): Promise<unknown> {
  const ws = getWorkspace();
  const chart = ws?.chart;
  const tf = getState().activeTimeframe;
  let data: string | null = null, why = '';
  if (chart && sameSymbol(String(chart.market?.symbol ?? getState().activeSymbol), symbol)) {
    data = grab(chart, 220); // too flat to read: draw a hidden full-size chart instead
    if (!data) why = 'the chart on screen was too small or could not take a picture';
  }
  if (!data) {
    data = await offscreen(symbol, tf, levelLines(pos));
    if (!data) why = why || `no ${symbol} chart was open and a hidden one could not be drawn`;
  }
  const body = data ? { kind, image_b64: data, symbol, timeframe: tf, note } : { kind, symbol, timeframe: tf, note, skipped_reason: why };
  const r = await api<unknown>(`/journal/media/${encodeURIComponent(account)}/${positionId}`, { json: body });
  window.dispatchEvent(new CustomEvent('tt-journal-shot', { detail: { account, positionId, kind } }));
  return r;
}

function auto(account: string, ticket: number, symbol: string, kind: 'entry' | 'exit', pos?: Partial<Position>, delay = 0) {
  const key = `${account}|${ticket}|${kind}`;
  if (done.has(key) || !autoShotsOn() || isRemote()) return; // the PC takes them, not a phone
  done.add(key);
  setTimeout(() => {
    if (!isAnswerWindow()) return; // another window of the app takes it
    captureFor(account, ticket, symbol, kind, '', pos).catch(() => { done.delete(key); });
  }, delay);
}

onEvent((e) => {
  if (e.type === 'account' && e.account?.id) {
    const acc: string = e.account.id;
    const list: Position[] = Array.isArray(e.positions) ? e.positions : [];
    const now = new Set(list.map((p) => p.ticket));
    const before = known.get(acc);
    known.set(acc, now);
    if (!before) return; // first snapshot after start: these were open before, nothing new
    for (const p of list) {
      // opened within the last few minutes (not a reconnect that shows an old position again)
      if (!before.has(p.ticket) && (!p.open_time_ms || Date.now() - p.open_time_ms < 5 * 60_000)) auto(acc, p.ticket, p.symbol, 'entry', p, ENTRY_DELAY_MS);
    }
  } else if (e.type === 'order' && e.status === 'filled' && e.result?.position_ticket) {
    // the symbol comes from the position list; if the fill is not in it yet, the account
    // snapshot that follows brings it (and the new-ticket check above takes the picture)
    const acc = e.account_id as string, t = Number(e.result.position_ticket);
    const p = (getState().positions[acc] || []).find((x) => x.ticket === t);
    if (p) auto(acc, t, p.symbol, 'entry', p, ENTRY_DELAY_MS);
  } else if (e.type === 'trade_closed' && e.position_id != null) {
    const t = e.trade || {};
    if (t.close_ms && Date.now() - t.close_ms > 15 * 60_000) return; // a history re-sync, not a close just now
    auto(e.account_id, Number(e.position_id), t.symbol || getState().activeSymbol, 'exit', undefined, 0);
  }
});
