// Pure rules for the chart tools (ChartTools.tsx, PositionOrder.tsx): price-alert lines (an alert at a price,
// drawn as a dashed line, dragged to move, removed with its ×) and the long/short position tool turned into an
// order. Unit tested on their own (test/chartTools.test.ts); nothing here talks to the engine or the chart.
import { pendingTypeFor, roundToDigits, stopOnRightSide, type TicketLevels } from './hotkeyRules.ts';

/** The chart drawing type of an alert line (registered in plugins/alertLine.ts, off the drawing toolbar). */
export const ALERT_LINE_TYPE = 'tt.alertline';

export interface AlertRow {
  id: string; account_id: string; symbol: string; condition: any; active?: boolean; name?: string;
  [k: string]: any;
}

const LEVEL_OPS = new Set(['crosses', 'crosses_above', 'crosses_below', '>', '<', '>=', '<=']);
const SERVER_ONLY = ['active', 'last_fired_ms', 'fired_count', 'description'];

const onlyKeys = (o: any, keys: string[]) => o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));

/** The price of a plain price-level alert (close vs a fixed value), or null for any other condition. */
export function alertLevel(cond: any): number | null {
  if (!onlyKeys(cond, ['left', 'op', 'right'])) return null;
  if (!onlyKeys(cond.left, ['src']) || cond.left.src !== 'close') return null;
  if (!LEVEL_OPS.has(cond.op)) return null;
  const v = typeof cond.right === 'number' ? cond.right : onlyKeys(cond.right, ['value']) ? cond.right.value : NaN;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

const isWatchlist = (r: AlertRow) => Array.isArray(r.symbols) && r.symbols.length > 0;

/** May a drag or × on a chart's line change this alert? Only a one-symbol price alert of that chart's account and
 *  symbol (the chart may have switched since the line was drawn). */
export function lineMayChange(r: AlertRow | undefined, account: string, symbol: string): boolean {
  return !!r && !!account && r.account_id === account && r.symbol === symbol && !isWatchlist(r) && alertLevel(r.condition) != null;
}

/** The lines to draw: active price-level alerts of this account and symbol. */
export function alertLinesFor(rows: readonly AlertRow[], account: string, symbol: string): { id: string; price: number; op: string }[] {
  const out: { id: string; price: number; op: string }[] = [];
  if (!account || !symbol) return out;
  for (const r of rows) {
    // a watchlist alert's `symbol` only labels it: it watches many symbols, so it is never a line on one chart
    if (r.active === false || r.account_id !== account || r.symbol !== symbol || isWatchlist(r)) continue;
    const p = alertLevel(r.condition);
    if (p != null) out.push({ id: r.id, price: p, op: r.condition.op });
  }
  return out;
}

/** The body of a new alert at a price: crossing either way, once, in the app, checked as it happens
 *  (wick-safe in the engine), default message (empty: the engine writes "SYMBOL: close crosses X @ price"). */
export function newPriceAlert(account: string, symbol: string, price: number) {
  if (!account || !symbol) throw new Error('no account or symbol');
  if (!(Number.isFinite(price) && price > 0)) throw new Error('not a price');
  return {
    account_id: account, symbol, timeframe: '1', condition: { left: { src: 'close' }, op: 'crosses', right: { value: price } },
    trigger: 'tick', frequency: 'once', delivery: ['app'], name: '', message: '',
  };
}

/** The same rule (same id: the engine's save is an upsert) at a new level. Fields the engine adds to its list
 *  (active, counts, description) are dropped; any other field, known or not, is sent back as it was. */
export function movedAlertBody(r: AlertRow, price: number): Record<string, any> | null {
  if (isWatchlist(r) || alertLevel(r.condition) == null || !(Number.isFinite(price) && price > 0)) return null;
  const b: Record<string, any> = {};
  for (const [k, v] of Object.entries(r)) if (!SERVER_ONLY.includes(k)) b[k] = v;
  b.condition = { ...r.condition, right: { value: price } };
  return b;
}

const OP_WORDS: Record<string, string> = {
  crosses: 'crossing', crosses_above: 'crossing up', crosses_below: 'crossing down', '>': 'above', '<': 'below', '>=': 'at or above', '<=': 'at or below',
};
export function alertLineLabel(op: string): string { return `Alert: ${OP_WORDS[op] ?? op}`; }

/** Alt+A: the price under the cursor when it is on the price pane, else the market (bid), rounded. */
export function alertPriceFrom(cross: { price: number | null; paneKind?: string | null } | null, quote: { bid: number; ask: number } | undefined, digits: number): number | null {
  const onPrice = cross && cross.price != null && cross.price > 0 && (cross.paneKind == null || cross.paneKind === 'price');
  const p = onPrice ? cross!.price! : quote && quote.bid > 0 ? quote.bid : null;
  return p == null ? null : roundToDigits(p, digits);
}

// ----- the long/short position tool -> an order -----------------------------------------------------------
export interface PlanLevels { side: 'buy' | 'sell'; entry: number; sl: number; tp: number }
export type PlanMode = 'pending' | 'market';
export interface PlanOrder { side: 'buy' | 'sell'; type: 'limit' | 'stop' | 'market'; price: number | null; sl: number; tp: number }

/** Vela's position drawing: anchors are entry, stop, target; long when the target is above the entry. */
export function positionPlan(d: { type: string; anchors?: readonly { price: number }[] }): PlanLevels | { error: string } {
  if (d.type !== 'position') return { error: 'Select a Long/Short Position drawing.' };
  const a = d.anchors || [];
  if (a.length < 3) return { error: 'The position drawing is not finished.' };
  const [entry, sl, tp] = [a[0]!.price, a[1]!.price, a[2]!.price];
  if (![entry, sl, tp].every((v) => Number.isFinite(v) && v > 0)) return { error: 'The position drawing has no valid prices.' };
  if (!((tp - entry) * (entry - sl) > 0)) return { error: 'The stop and the target must be on opposite sides of the entry.' };
  return { side: tp > entry ? 'buy' : 'sell', entry, sl, tp };
}

/** Pending when the entry is away from the market, market when it is at the market. */
export function defaultPlanMode(p: PlanLevels, quote: { bid: number; ask: number } | undefined): PlanMode {
  if (!quote) return 'pending';
  return pendingTypeFor(p.side, p.entry, quote) == null ? 'market' : 'pending';
}

/** The order the plan stands for. Pending: limit or stop from the entry against the market (never a stop-limit).
 *  Market: now, with the drawing's SL and TP, which must still be on the right sides of the market price. */
export function planOrder(p: PlanLevels, quote: { bid: number; ask: number } | undefined, digits: number, mode: PlanMode): PlanOrder | { error: string } {
  if (!quote || !(quote.bid > 0) || !(quote.ask > 0)) return { error: 'No price yet for this symbol.' };
  const sl = roundToDigits(p.sl, digits);
  const tp = roundToDigits(p.tp, digits);
  if (mode === 'market') {
    const ref = p.side === 'buy' ? quote.ask : quote.bid;
    if (!stopOnRightSide(p.side, ref, sl)) return { error: `The stop loss ${sl} is on the wrong side of the market (${ref}) for a market ${p.side}.` };
    if (stopOnRightSide(p.side, ref, tp) || tp === ref) return { error: `The take profit ${tp} is on the wrong side of the market (${ref}) for a market ${p.side}.` };
    return { side: p.side, type: 'market', price: null, sl, tp };
  }
  const price = roundToDigits(p.entry, digits);
  const type = pendingTypeFor(p.side, price, quote);
  if (!type) return { error: 'The entry is at the market: choose Market.' };
  return { side: p.side, type, price, sl, tp };
}

/** The plan sizes by risk %: the order ticket's risk % when it is a usable number, else none (the engine then
 *  uses the account's own risk per trade, never above the ceiling). */
export function planRiskPct(t: TicketLevels | null): number | undefined {
  if (!t) return undefined;
  const v = Number(String(t.riskPct).replace(',', '.'));
  return Number.isFinite(v) && v > 0 && v <= 100 && String(t.riskPct).trim() !== '' ? v : undefined;
}
