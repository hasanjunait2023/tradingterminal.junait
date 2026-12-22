// Exness-style trade preparation (Boss, 2026-12-22): selecting Buy/Sell auto-sets SL/TP and
// shows entry/SL/TP lines on the chart with lot + projected-$ chips, draggable both ways.
// Pure rules only — no React, no network. Auto-set FILLS EMPTY levels only; a level Boss
// typed or dragged is never overwritten. Defaults: SL distance = 1.5x ATR(14) when bars are
// available, else a per-symbol-class pip preset (or Boss's saved preset); TP = RR x SL
// distance (default 1:2, Boss's usual). Both defaults are configurable in the panel.
import { moneyPerPriceUnit, type PreviewSpecs } from './ticketPreview.ts';

export type PrepSide = 'buy' | 'sell';
export type SymbolClass = 'gold' | 'silver' | 'oil' | 'crypto' | 'jpy' | 'fx' | 'index' | 'other';

export function symbolClass(symbol: string): SymbolClass {
  const s = symbol.toUpperCase();
  if (s.includes('XAU') || s.includes('GOLD')) return 'gold';
  if (s.includes('XAG') || s.includes('SILVER')) return 'silver';
  if (s.includes('OIL') || s.includes('WTI') || s.includes('BRENT') || s.includes('USOIL') || s.includes('UKOIL')) return 'oil';
  if (/(BTC|ETH|SOL|XRP|DOGE|LTC|ADA)/.test(s)) return 'crypto';
  if (s.includes('JPY')) return 'jpy';
  if (/(US30|US500|NAS|SPX|DAX|GER|UK100|JP225|USTEC|US100)/.test(s)) return 'index';
  if (/^[A-Z]{6}/.test(s)) return 'fx';
  return 'other';
}

/** Fallback SL distance in pips when no ATR is available (pip = instrument pip_size). */
export const PRESET_SL_PIPS: Record<SymbolClass, number> = {
  gold: 300, silver: 200, oil: 150, crypto: 500, jpy: 30, fx: 25, index: 150, other: 50,
};
export const DEFAULT_RR = 2;
export const ATR_MULT = 1.5;

export interface Bar { high: number; low: number; close: number }

/** Wilder ATR(14); null with fewer than 15 usable bars. */
export function atr14(bars: Bar[] | null | undefined): number | null {
  if (!bars || bars.length < 15) return null;
  const trs: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], prev = bars[i - 1].close;
    if (![b.high, b.low, b.close, prev].every((v) => Number.isFinite(v) && v > 0)) return null;
    trs.push(Math.max(b.high - b.low, Math.abs(b.high - prev), Math.abs(b.low - prev)));
  }
  let atr = trs.slice(0, 14).reduce((a, v) => a + v, 0) / 14;
  for (let i = 14; i < trs.length; i++) atr = (atr * 13 + trs[i]) / 14;
  return atr > 0 ? atr : null;
}

const round = (v: number, dp: number) => Math.round(v * 10 ** dp) / 10 ** dp;

export interface AutoLevels { sl: number | null; tp: number | null; slSource: 'atr' | 'preset' | 'kept' | null; tpSource: 'rr' | 'kept' | null }

/**
 * Fill empty SL/TP for preparation. `sl`/`tp` are Boss's current resolved prices (null =
 * empty). A non-null level is returned untouched ('kept') — auto-set never overwrites.
 * TP derives from the SL distance (kept or auto) at `rr`.
 */
export function autoLevels(p: {
  side: PrepSide; entry: number | null; sl: number | null; tp: number | null;
  symbol: string; pipSize: number; digits: number;
  atr?: number | null; slPipsPreset?: number | null; rr?: number | null;
}): AutoLevels {
  const out: AutoLevels = { sl: p.sl, tp: p.tp, slSource: p.sl != null ? 'kept' : null, tpSource: p.tp != null ? 'kept' : null };
  if (p.entry == null || !(p.entry > 0) || !(p.pipSize > 0)) return out;
  const sign = p.side === 'buy' ? 1 : -1;
  if (out.sl == null) {
    let dist: number;
    if (p.slPipsPreset != null && p.slPipsPreset > 0) { dist = p.slPipsPreset * p.pipSize; out.slSource = 'preset'; }
    else if (p.atr != null && p.atr > 0) { dist = ATR_MULT * p.atr; out.slSource = 'atr'; }
    else { dist = PRESET_SL_PIPS[symbolClass(p.symbol)] * p.pipSize; out.slSource = 'preset'; }
    out.sl = round(p.entry - sign * dist, p.digits);
    if (!(out.sl > 0)) { out.sl = null; out.slSource = null; }
  }
  if (out.tp == null && out.sl != null) {
    const rr = p.rr != null && p.rr > 0 ? p.rr : DEFAULT_RR;
    out.tp = round(p.entry + sign * Math.abs(p.entry - out.sl) * rr, p.digits);
    out.tpSource = out.tp > 0 ? 'rr' : null;
    if (!(out.tp > 0)) out.tp = null;
  }
  return out;
}

/** Prices the auto-setter itself filled (null = Boss typed/dragged it, or empty). */
export interface AutoFilled { sl: number | null; tp: number | null }

/**
 * Re-run auto-set for a (possibly new) side/symbol: a level still holding the exact
 * auto-filled price is treated as empty and recomputed for the new side — Buy auto
 * SL below / TP above must flip to Sell SL above / TP below. A typed/dragged level
 * (auto tracking cleared by the panel on any manual edit) is kept untouched, even
 * on the "wrong" side: that is Boss's explicit choice.
 */
export function refreshAutoLevels(p: {
  side: PrepSide; entry: number | null; sl: number | null; tp: number | null;
  symbol: string; pipSize: number; digits: number;
  atr?: number | null; slPipsPreset?: number | null; rr?: number | null;
  auto: AutoFilled;
}): { levels: AutoLevels; auto: AutoFilled; slWasAuto: boolean; tpWasAuto: boolean } {
  const tol = 10 ** -p.digits / 2;
  const slWasAuto = p.auto.sl != null && p.sl != null && Math.abs(p.sl - p.auto.sl) <= tol;
  const tpWasAuto = p.auto.tp != null && p.tp != null && Math.abs(p.tp - p.auto.tp) <= tol;
  if (p.entry == null || !(p.entry > 0)) { // cannot recompute yet: keep levels + tracking
    return {
      levels: { sl: p.sl, tp: p.tp, slSource: p.sl != null ? 'kept' : null, tpSource: p.tp != null ? 'kept' : null },
      auto: p.auto, slWasAuto, tpWasAuto,
    };
  }
  const levels = autoLevels({ ...p, sl: slWasAuto ? null : p.sl, tp: tpWasAuto ? null : p.tp });
  return {
    levels, slWasAuto, tpWasAuto,
    auto: {
      sl: levels.slSource === 'atr' || levels.slSource === 'preset' ? levels.sl : null,
      tp: levels.tpSource === 'rr' ? levels.tp : null,
    },
  };
}

/** Pips between entry and a level (absolute). */
export function pipsBetween(entry: number, level: number, pipSize: number): number {
  return pipSize > 0 ? round(Math.abs(level - entry) / pipSize, 1) : 0;
}

/** Level price from a pip distance on the correct side. */
export function priceFromPips(side: PrepSide, entry: number, pips: number, pipSize: number, role: 'sl' | 'tp', digits: number): number {
  const toward = (side === 'buy' ? 1 : -1) * (role === 'tp' ? 1 : -1);
  return round(entry + toward * Math.abs(pips) * pipSize, digits);
}

/** Projected account-currency P/L if price reaches `level` (negative for SL side). */
export function projectedMoney(side: PrepSide, entry: number, level: number, volume: number, specs: PreviewSpecs | null): number | null {
  if (!specs || !(volume > 0) || !(entry > 0) || !(level > 0)) return null;
  const sign = side === 'buy' ? 1 : -1;
  return round((level - entry) * sign * moneyPerPriceUnit(specs, volume), 2);
}

/** Exness chip text, e.g. "0.01  +30.50 USD ×" (× = clear this level from the panel). */
export function chipLabel(volume: number | null, money: number | null, currency = 'USD'): string {
  const lot = volume != null && volume > 0 ? String(volume) : '—';
  const m = money == null ? '—' : `${money >= 0 ? '+' : '-'}${Math.abs(money).toFixed(2)} ${currency}`;
  return `${lot}  ${m}  ×`;
}

/** Field values after a chart drag: price text + pips text for the dragged level. */
export function fieldFromDrag(entry: number, draggedPrice: number, pipSize: number, digits: number): { price: string; pips: string } {
  const price = round(draggedPrice, digits);
  return { price: price.toFixed(digits), pips: String(pipsBetween(entry, price, pipSize)) };
}
