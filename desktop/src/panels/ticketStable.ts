// Order-panel stability rules (Boss, 2026-12-22: "no blinking of any kind; price changes
// as price does, separately; my inputs stay as I set them").
//
// The panel used to re-render whole on every tick, re-anchor SL/TP conversions whenever
// gold moved a pip, blank the preview decision, and disable Send ("Converting SL / TP…")
// until a server round-trip landed — so the form flashed and orders could not be sent.
// These pure rules are the contract that prevents that:
//   * SL/TP typed as a PRICE are anchored at exactly that price, whatever the tick does.
//   * SL/TP typed as pips/money/%/R are distances: resolved locally and instantly, and
//     re-resolved from the fresh quote at the moment Boss presses Buy/Sell — never by
//     chasing ticks while he is typing.
//   * The Send gate depends only on his inputs (+ a server decision for those inputs),
//     never on the quote, so it cannot flicker per tick. The server risk check on the
//     actual order stays the authority.
import { localLevelPrice, type PreviewSpecs } from './ticketPreview.ts';

export type StableSide = 'buy' | 'sell';
export type StableUnit = 'price' | 'pips' | 'money' | 'equity_pct' | 'r';

export interface TicketInputs {
  accountId: string; symbol: string; side: StableSide;
  type: 'market' | 'limit' | 'stop' | 'stop_limit'; price: string;
  sizeBy: 'risk' | 'lots'; lots: string; riskPct: string;
  sl: string; slUnit: StableUnit; tp: string; tpUnit: StableUnit;
}

/** Identity of what Boss typed. Deliberately contains NO quote/tick field: a price move
 *  must never invalidate his inputs, the preview, or the Send button. */
export function ticketInputKey(i: TicketInputs): string {
  return [i.accountId, i.symbol, i.side, i.type, i.price, i.sizeBy, i.lots, i.riskPct,
    i.sl, i.slUnit, i.tp, i.tpUnit].join('|');
}

export interface ResolvedLevels { sl: number | null; tp: number | null; err: string | null }

/** Resolve SL/TP to prices at `entry`. Price-unit levels pass through untouched (anchored);
 *  distance units convert locally — no server round-trip, no blanking. */
export function resolveLevels(p: {
  side: StableSide; entry: number | null;
  sl: string; slUnit: StableUnit; tp: string; tpUnit: StableUnit;
  lots: number; equity: number; specs: PreviewSpecs | null; digits: number;
}): ResolvedLevels {
  const one = (val: string, unit: StableUnit, role: 'sl' | 'tp', slPrice: number | null): number | null => {
    const v = Number(val);
    if (val.trim() === '' || !(v > 0)) return null;
    if (unit === 'price') return v; // anchored: Boss's price, tick or no tick
    if (p.entry == null || !(p.entry > 0)) return null;
    if (unit === 'r') {
      if (slPrice == null) return null;
      const r = p.entry + (p.side === 'buy' ? 1 : -1) * Math.abs(p.entry - slPrice) * v;
      return Number(r.toFixed(p.digits));
    }
    if (!p.specs) return null;
    return localLevelPrice({ side: p.side, entry: p.entry, kind: unit, value: v, volume: p.lots, equity: p.equity, role, specs: p.specs });
  };
  const sl = one(p.sl, p.slUnit, 'sl', null);
  const tp = one(p.tp, p.tpUnit, 'tp', sl);
  let err: string | null = null;
  if (p.sl.trim() !== '' && Number(p.sl) > 0 && sl == null) err = 'stop loss could not be converted yet';
  else if (p.tpUnit === 'r' && p.tp.trim() !== '' && sl == null) err = 'TP in R needs a stop loss';
  else if (p.tp.trim() !== '' && Number(p.tp) > 0 && tp == null) err = 'take profit could not be converted yet';
  return { sl, tp, err };
}

export interface SendGate { canSend: boolean; reason: string | null }

/** Whether Buy/Sell is clickable. Inputs + server decision for THOSE inputs only —
 *  the quote is not an input, so ticks can never toggle this. A server refusal for the
 *  current inputs blocks stably (with its reason); a still-pending server preview does
 *  NOT block when the local preview is sane, because the server risk check runs again
 *  on the actual order and remains the authority. */
export function sendGate(p: {
  busy: boolean;
  localOk: boolean;
  localProblem: string | null;
  serverForInputs: { allowed: boolean; reasons: string[] } | null;
}): SendGate {
  if (p.busy) return { canSend: false, reason: 'sending' };
  if (p.serverForInputs && !p.serverForInputs.allowed) {
    return { canSend: false, reason: p.serverForInputs.reasons[0] || 'blocked by risk check' };
  }
  if (!p.localOk && !p.serverForInputs?.allowed) {
    return { canSend: false, reason: p.localProblem || 'enter a stop loss to see size and risk' };
  }
  return { canSend: true, reason: null };
}

/** Lot cap sent with a risk-sized order: never above what Boss saw (local estimate or the
 *  server decision for his inputs, whichever is smaller). The server may only size down. */
export function volumeCap(localVolume: number | null, serverVolume: number | null): number | undefined {
  const caps = [localVolume, serverVolume].filter((v): v is number => v != null && v > 0);
  return caps.length ? Math.min(...caps) : undefined;
}

/** One compact line for a long server refusal in the ticket (Boss 2026-12-22 10:39 PM:
 *  the MCP lock text repeated and overlapped Confirm). Full text stays in the banner
 *  and in the line's tooltip; the ticket shows each distinct reason once, short. */
export function compactReason(r: string): string {
  if (/MCP\/AI|internal MCP/i.test(r)) return '⚠ MT5 MCP/AI ON — warning only, orders allowed';
  return r.length > 110 ? r.slice(0, 107).trimEnd() + '…' : r;
}

export function dedupeReasons(reasons: string[]): string[] {
  return [...new Set(reasons.map((r) => r.trim()).filter(Boolean))];
}
