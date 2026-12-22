// Execution quality helpers (pure, unit-tested): formats for round trip, slippage and rejects, the
// period picker and the slippage-by-hour bars. The engine does the arithmetic (tt_engine/exec_quality.py);
// slippage is signed so that negative is worse for the trader.

export interface XqStats {
  count: number; filled: number; rejected: number;
  rt_p50: number | null; rt_p95: number | null; rt_n: number;
  ui_p50: number | null; ui_p95: number | null; broker_p50: number | null; broker_p95: number | null;
  slip_n: number; slip_avg_pips: number | null; slip_p50_pips: number | null; slip_worst_pips: number | null;
  slip_money: number | null; slip_worse_n: number; slip_better_n: number;
}
export interface XqGroup extends XqStats { key: string | number }
export interface XqReject { retcode: number | null; reason: string; count: number; last_ms: number; symbols: string[] }
export interface XqRecent {
  client_order_id: string; account_id: string; symbol: string; side: string; type: string; status: string;
  retcode: number | null; message: string; t: number; price: number | null; fill: number | null; volume: number | null;
  rt_ms: number | null; slip_pips: number | null; slip_money: number | null;
}
export interface XqSummary extends XqStats {
  by_account: XqGroup[]; by_symbol: XqGroup[]; by_session: XqGroup[]; by_hour: XqGroup[]; by_type: XqGroup[];
  rejects: XqReject[]; recent: XqRecent[];
}
export interface XqReport { real: XqSummary; sim: XqSummary; sessions: string; currency?: string | null; since_ms: number }

const fin = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

export const XQ_PERIODS: [string, string, number][] = [['7', 'Last 7 days', 7], ['30', 'Last 30 days', 30], ['90', 'Last 90 days', 90], ['all', 'All time', 0]];

/** Start of the period in ms (0 = everything). */
export function xqSince(period: string, now = Date.now()): number {
  const days = XQ_PERIODS.find((p) => p[0] === period)?.[2] ?? 30;
  return days ? Math.max(0, now - days * 86_400_000) : 0;
}

export function fmtMs(v: number | null | undefined): string {
  if (!fin(v)) return '—';
  return v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(2)} s`;
}

export function fmtPips(v: number | null | undefined): string {
  if (!fin(v)) return '—';
  const r = Math.round(v * 10) / 10;
  return `${r > 0 ? '+' : ''}${(r === 0 ? 0 : r).toFixed(1)}`;
}

export function fmtMoney(v: number | null | undefined): string {
  if (!fin(v)) return '—';
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v > 0 ? `+${s}` : v < 0 ? `-${s}` : s;
}

/** Negative slippage costs money (red), positive saved some (green); what shows as 0.0 stays neutral. */
export function slipTone(v: number | null | undefined, step = 0.1): '' | 'good' | 'bad' {
  if (!fin(v) || Math.round(v / step) === 0) return '';
  return v > 0 ? 'good' : 'bad';
}

/** A p95 over a second is worth a look (Exness Pro market orders usually ack well under that). */
export function rtTone(p95: number | null | undefined): '' | 'warn' {
  return fin(p95) && p95 > 1000 ? 'warn' : '';
}

const RETCODES: Record<number, string> = {
  10004: 'Requote', 10006: 'Rejected', 10007: 'Cancelled', 10010: 'Partly filled', 10011: 'Processing error',
  10012: 'Timed out', 10013: 'Invalid request', 10014: 'Invalid volume', 10015: 'Invalid price', 10016: 'Invalid stops',
  10017: 'Trading disabled', 10018: 'Market closed', 10019: 'Not enough money', 10020: 'Prices changed',
  10021: 'No quotes', 10024: 'Too many requests', 10026: 'Server autotrading off', 10027: 'Terminal autotrading off',
  10029: 'Order frozen', 10030: 'Fill type not supported', 10031: 'No connection', 10033: 'Too many pending orders',
  10034: 'Volume limit reached',
};

/** "10004 Requote" for a known MT5 code, the code alone otherwise; no code: "No answer". */
export function retcodeLabel(code: number | null | undefined): string {
  if (!fin(code)) return 'No answer';
  return RETCODES[code] ? `${code} ${RETCODES[code]}` : String(code);
}

export interface HourBar { hour: number; value: number | null; count: number; height: number; side: 'up' | 'down' | 'none' }

/** 24 bars (one per hour of the local day) of average slippage in pips, scaled to the largest. */
export function slipHours(byHour: XqGroup[]): HourBar[] {
  const by = new Map(byHour.map((g) => [Number(g.key), g]));
  const vals = Array.from({ length: 24 }, (_, h) => by.get(h));
  const max = Math.max(1e-9, ...vals.map((g) => (g && fin(g.slip_avg_pips) ? Math.abs(g.slip_avg_pips) : 0)));
  return vals.map((g, hour) => {
    const v = g && fin(g.slip_avg_pips) ? g.slip_avg_pips : null;
    return { hour, value: v, count: g?.count ?? 0, height: v == null ? 0 : Math.round((Math.abs(v) / max) * 100),
      side: v == null || v === 0 ? 'none' : v > 0 ? 'up' : 'down' };
  });
}

/** Which view to open: real fills when there are any, the simulator otherwise. */
export function defaultView(r: Pick<XqReport, 'real' | 'sim'>): 'real' | 'sim' {
  return r.real.count === 0 && r.sim.count > 0 ? 'sim' : 'real';
}

/** Decimals per symbol: the longest seen among its decided and fill prices (at most 5), so a column reads evenly. */
export function priceDecimals(rows: { symbol: string; price: number | null; fill: number | null }[]): Record<string, number> {
  const dec = (v: number | null | undefined) => (fin(v) ? Math.min(5, (String(v).split('.')[1] || '').length) : 0);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.symbol] = Math.max(out[r.symbol] ?? 0, dec(r.price), dec(r.fill));
  return out;
}

export function fmtPrice(v: number | null | undefined, decimals: number): string {
  return fin(v) ? v.toFixed(decimals) : '—';
}
