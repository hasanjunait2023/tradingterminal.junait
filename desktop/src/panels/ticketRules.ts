// Pure order-ticket rules (no React, no network, no storage): stop-limit / expiry / deviation
// validation and order presets, so the scalper controls (UX-11) are unit tested on their own.
// A preset is form preferences only: it never carries an armed switch, a price or an account.

export type TicketSide = 'buy' | 'sell';
export type TicketType = 'market' | 'limit' | 'stop' | 'stop_limit';
export type TicketExpiry = 'gtc' | 'day';
export type TicketUnit = 'price' | 'pips' | 'money' | 'equity_pct' | 'r';

/** Max slippage the ticket may ask for, in MT5 points (the engine enforces the same bound). */
export const MAX_DEVIATION_POINTS = 1000;
export const DEFAULT_DEVIATION_POINTS = 20;

export interface TicketExtras {
  side: TicketSide; type: TicketType; price: string; stopLimitPrice: string;
  expiry: TicketExpiry; deviation: string;
}

const posNum = (s: string) => { const v = Number(String(s ?? '').trim().replace(',', '.')); return Number.isFinite(v) && v > 0 ? v : null; };

/** Why these ticket extras cannot be sent, or null when they can. */
export function validateTicketExtras(x: TicketExtras): string | null {
  const dev = String(x.deviation ?? '').trim();
  if (!/^\d+$/.test(dev) || Number(dev) > MAX_DEVIATION_POINTS) {
    return `max deviation must be a whole number of points, 0 to ${MAX_DEVIATION_POINTS}`;
  }
  if (x.type === 'market') {
    if (x.expiry !== 'gtc') return 'expiry (GTC / day) applies to pending orders only';
    if (String(x.stopLimitPrice ?? '').trim() !== '') return 'a limit price belongs to a stop-limit order';
    return null;
  }
  if (posNum(x.price) == null) return x.type === 'stop_limit' ? 'enter the stop price' : 'enter the pending price';
  if (x.type !== 'stop_limit') {
    if (String(x.stopLimitPrice ?? '').trim() !== '') return 'a limit price belongs to a stop-limit order';
    return null;
  }
  const stop = posNum(x.price)!;
  const limit = posNum(x.stopLimitPrice);
  if (limit == null) return 'enter the limit price for the stop-limit order';
  // the limit must be fillable once the stop triggers: at or better than the trigger
  if (x.side === 'buy' && limit > stop) return 'buy stop-limit: the limit price must be at or below the stop price';
  if (x.side === 'sell' && limit < stop) return 'sell stop-limit: the limit price must be at or above the stop price';
  return null;
}

// ----- SL / TP preset chips -----------------------------------------------------------------------

export interface SlTpPreset { label: string; slPips: number; tpPips: number }
export const SL_TP_PRESETS: SlTpPreset[] = [
  { label: '10 / 20', slPips: 10, tpPips: 20 },
  { label: '20 / 40', slPips: 20, tpPips: 40 },
  { label: '30 / 60', slPips: 30, tpPips: 60 },
  { label: '50 / 100', slPips: 50, tpPips: 100 },
  { label: '100 / 200', slPips: 100, tpPips: 200 },
];
export function applySlTpPreset(p: SlTpPreset): { sl: string; slUnit: 'pips'; tp: string; tpUnit: 'pips' } {
  return { sl: String(p.slPips), slUnit: 'pips', tp: String(p.tpPips), tpUnit: 'pips' };
}

// ----- saved order presets (per symbol, preferences only) -----------------------------------------

export interface OrderPreset {
  name: string; side: TicketSide; type: TicketType; sizeBy: 'risk' | 'lots';
  lots: string; riskPct: string; sl: string; slUnit: TicketUnit; tp: string; tpUnit: TicketUnit;
  expiry: TicketExpiry; deviation: string;
}

const SIDES = ['buy', 'sell'], TYPES = ['market', 'limit', 'stop', 'stop_limit'];
const UNITS = ['price', 'pips', 'money', 'equity_pct', 'r'], EXPIRIES = ['gtc', 'day'];
const numStr = (v: unknown) => (typeof v === 'string' && /^\d*\.?\d*$/.test(v.trim()) ? v.trim() : null);

function cleanPreset(j: any): OrderPreset | null {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
  const name = typeof j.name === 'string' ? j.name.trim().slice(0, 40) : '';
  if (!name || !SIDES.includes(j.side) || !TYPES.includes(j.type) || !EXPIRIES.includes(j.expiry)) return null;
  if (j.sizeBy !== 'risk' && j.sizeBy !== 'lots') return null;
  if (!UNITS.includes(j.slUnit) || !UNITS.includes(j.tpUnit)) return null;
  const lots = numStr(j.lots), riskPct = numStr(j.riskPct), sl = numStr(j.sl), tp = numStr(j.tp), deviation = numStr(j.deviation);
  if (lots == null || riskPct == null || sl == null || tp == null || deviation == null) return null;
  // a preset must itself be sendable-shaped: valid deviation, no day expiry on a market preset
  if (validateTicketExtras({ side: j.side, type: j.type, price: '1', stopLimitPrice: j.type === 'stop_limit' ? '1' : '', expiry: j.expiry, deviation })) return null;
  return { name, side: j.side, type: j.type, sizeBy: j.sizeBy, lots, riskPct, sl, slUnit: j.slUnit, tp, tpUnit: j.tpUnit, expiry: j.expiry, deviation };
}

/** Read stored presets: only well-formed preference records survive (no arming, no prices). */
export function parsePresets(raw: string | null | undefined): OrderPreset[] {
  let j: any = [];
  try { j = raw ? JSON.parse(raw) : []; } catch { j = []; }
  if (!Array.isArray(j)) return [];
  const out: OrderPreset[] = [];
  for (const item of j) { const p = cleanPreset(item); if (p && !out.some((x) => x.name === p.name)) out.push(p); }
  return out.slice(0, 20);
}
export function serializePresets(list: readonly OrderPreset[]): string {
  return JSON.stringify(list.map((p) => cleanPreset(p)).filter(Boolean));
}
export function upsertPreset(list: readonly OrderPreset[], p: OrderPreset): OrderPreset[] {
  const clean = cleanPreset(p);
  if (!clean) return [...list];
  return [...list.filter((x) => x.name !== clean.name), clean].slice(0, 20);
}
export function removePreset(list: readonly OrderPreset[], name: string): OrderPreset[] {
  return list.filter((x) => x.name !== name);
}
