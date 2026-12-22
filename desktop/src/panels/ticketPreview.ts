// Instant local order-ticket preview (UX-01): lot / risk / margin computed in the renderer
// from the last quote and the instrument specs already fetched, so typing shows numbers on the
// keystroke instead of blanking for a debounced server round-trip.
//
// This is a PREVIEW. It mirrors the engine's maths (sizing.py, planner.py, risk.py). Since
// 2026-12-22 (panel blinking fix) a sane local preview may enable Send without waiting for
// the server preview round-trip — the server risk check on the actual order is the authority
// and can still refuse; a server refusal for the exact inputs blocks stably. Pure module:
// no React, no network, no storage, so it is unit-tested on its own.

export interface PreviewSpecs {
  digits: number;
  tick_size: number;
  /** P/L in account currency per 1 tick per 1 lot */
  tick_value: number;
  contract_size: number;
  min_lot: number;
  lot_step: number;
  max_lot: number;
  pip_size: number;
}

export type PreviewSide = 'buy' | 'sell';
export type PreviewUnit = 'price' | 'pips' | 'money' | 'equity_pct';

/** How long typing settles before the authoritative server preview is asked (was 250 ms). */
export const SERVER_PREVIEW_DEBOUNCE_MS = 60;

const EPS = 1e-9;
const finitePos = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const round = (v: number, dp: number) => Math.round(v * 10 ** dp) / 10 ** dp;

function specsOk(s: PreviewSpecs | null | undefined): s is PreviewSpecs {
  return !!s && finitePos(s.tick_size) && finitePos(s.tick_value) && finitePos(s.contract_size)
    && finitePos(s.min_lot) && finitePos(s.lot_step) && finitePos(s.max_lot) && finitePos(s.pip_size);
}

/** Account-currency change for a 1.0 move in price at this volume (sizing.money_per_price_unit). */
export function moneyPerPriceUnit(specs: PreviewSpecs, volume: number): number {
  return (specs.tick_value / specs.tick_size) * volume;
}

/** Mirror of sizing.round_volume_down: down to the lot step, capped at max_lot, never up. */
export function roundVolumeDown(specs: PreviewSpecs, volume: number): number {
  if (!Number.isFinite(volume) || volume <= 0) return 0;
  const steps = Math.floor(volume / specs.lot_step + EPS);
  const v = steps * specs.lot_step;
  const decimals = specs.lot_step < 1 ? Math.max(0, -Math.floor(Math.log10(specs.lot_step))) : 0;
  return round(Math.min(v, specs.max_lot), decimals + 2);
}

/** Mirror of sizing.volume_for_risk: largest valid volume whose entry->SL loss fits `money`. */
export function volumeForRisk(specs: PreviewSpecs, entry: number, sl: number, money: number): number {
  const dist = Math.abs(entry - sl);
  if (!(dist > 0) || !(money > 0)) return 0;
  const raw = money / (dist * moneyPerPriceUnit(specs, 1));
  const v = roundVolumeDown(specs, raw);
  return v + EPS >= specs.min_lot ? v : 0;
}

/** Mirror of planner.price_from_offset for the preview; null instead of throwing on bad input. */
export function localLevelPrice(p: {
  side: PreviewSide; entry: number; kind: PreviewUnit; value: number;
  volume: number; equity: number; role: 'sl' | 'tp'; specs: PreviewSpecs;
}): number | null {
  const { side, entry, kind, value, volume, equity, role, specs } = p;
  if (!specsOk(specs) || !finitePos(entry) || !finitePos(value)) return null;
  if (kind === 'price') return value;
  const toward = (side === 'buy' ? 1 : -1) * (role === 'tp' ? 1 : -1);
  let dist: number;
  if (kind === 'pips') {
    dist = value * specs.pip_size;
  } else {
    if (!finitePos(volume)) return null;
    if (kind === 'equity_pct' && !finitePos(equity)) return null;
    const money = kind === 'money' ? value : (equity * value) / 100;
    dist = money / moneyPerPriceUnit(specs, volume);
  }
  const price = round(entry + toward * dist, Math.max(0, Math.min(10, specs.digits || 0)));
  return price > 0 && Number.isFinite(price) ? price : null;
}

export interface LocalPreview {
  ok: true;
  volume: number;
  riskMoney: number;
  riskPct: number;
  rewardRisk: number | null;
  /** null when leverage is unknown — shown as unknown, never guessed */
  margin: number | null;
  pipValue: number;
  slPips: number;
  /** typed risk % was above the account's per-trade ceiling and was sized at the ceiling */
  cappedRiskPct: boolean;
}
export type LocalPreviewResult = LocalPreview | { ok: false; problem: string };

/**
 * Local lot/risk/margin for the inputs on screen. Risk sizing mirrors risk.check_order: sized on
 * equity, and the typed risk % is capped at the account's per-trade ceiling — the preview never
 * shows a bigger lot than the server would allow on that rule. Other server rules (daily/DD,
 * exposure, news, prop guard, stale tick) are NOT evaluated here; that is what the server
 * decision is for, and Send stays disabled until it arrives for these exact inputs.
 */
export function localPreview(p: {
  side: PreviewSide; entry: number | null; sl: number | null; tp: number | null;
  sizeBy: 'risk' | 'lots'; lots: number; riskPct: number; maxRiskPct: number | null;
  equity: number | null; leverage: number | null; specs: PreviewSpecs | null;
}): LocalPreviewResult {
  const { side, entry, sl, tp, sizeBy, specs } = p;
  if (!specsOk(specs)) return { ok: false, problem: 'instrument specs not loaded yet' };
  if (!finitePos(entry)) return { ok: false, problem: 'no price yet' };
  if (!finitePos(sl)) return { ok: false, problem: 'enter a stop loss to see size and risk' };
  if (!finitePos(p.equity)) return { ok: false, problem: 'equity is zero or unknown' };
  const sign = side === 'buy' ? 1 : -1;
  if ((entry - sl) * sign <= 0) return { ok: false, problem: 'stop loss is on the wrong side of the entry' };
  const dist = Math.abs(entry - sl);

  let volume: number;
  let cappedRiskPct = false;
  if (sizeBy === 'lots') {
    if (!finitePos(p.lots)) return { ok: false, problem: 'enter the lots' };
    volume = p.lots;
  } else {
    if (!finitePos(p.riskPct)) return { ok: false, problem: 'enter the risk %' };
    const ceiling = finitePos(p.maxRiskPct) ? p.maxRiskPct : p.riskPct;
    const wantPct = Math.min(p.riskPct, ceiling);
    cappedRiskPct = p.riskPct > ceiling + EPS;
    volume = volumeForRisk(specs, entry, sl, (p.equity * wantPct) / 100);
    if (volume <= 0) return { ok: false, problem: 'even the minimum lot risks more than allowed with this stop' };
  }

  const riskMoney = dist * moneyPerPriceUnit(specs, volume);
  // planner.plan margin: notional converted with the tick value, over leverage
  const conv = specs.tick_value / (specs.tick_size * specs.contract_size);
  const margin = finitePos(p.leverage)
    ? round((volume * specs.contract_size * entry * conv) / p.leverage, 2)
    : null;
  return {
    ok: true,
    volume,
    riskMoney: round(riskMoney, 2),
    riskPct: round((riskMoney / p.equity) * 100, 4),
    rewardRisk: finitePos(tp) && (tp - entry) * sign > 0 ? round(Math.abs(tp - entry) / dist, 2) : null,
    margin,
    pipValue: round(specs.pip_size * moneyPerPriceUnit(specs, volume), 4),
    slPips: round(dist / specs.pip_size, 1),
    cappedRiskPct,
  };
}

// Engine tick-age guards (risk.py): warn past 5 s, refuse past 30 s. A local preview built on an
// old quote must say so instead of looking live.
export const QUOTE_WARN_MS = 5_000;
export const QUOTE_STALE_MS = 30_000;

export function quoteStaleness(quoteTimeMs: number | null | undefined, nowMs: number): { ageMs: number; warn: boolean; stale: boolean } {
  if (!finitePos(quoteTimeMs)) return { ageMs: Number.POSITIVE_INFINITY, warn: true, stale: true };
  // a future timestamp is clock skew, not staleness (the engine treats it the same way)
  const ageMs = Math.max(0, nowMs - quoteTimeMs);
  return { ageMs, warn: ageMs > QUOTE_WARN_MS, stale: ageMs > QUOTE_STALE_MS };
}

/**
 * Reconciliation when the authoritative server decision lands: 'match' when it agrees with the
 * instant estimate, 'differs' when the trader should know the server numbers replaced different
 * local ones (price moved, a cap bound, a rule blocked). Either way the server numbers are shown.
 */
export function localVsServer(local: LocalPreview, server: { volume: number; risk_money: number }): 'match' | 'differs' {
  const volDiff = Math.abs(local.volume - server.volume);
  const riskDiff = Math.abs(local.riskMoney - server.risk_money);
  return volDiff <= EPS && riskDiff <= 0.01 ? 'match' : 'differs';
}
