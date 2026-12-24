// Desk signals (HVN / absorption) for the Signals workspace — pure model only.
//
// Engine contract (coordinated with the engine side, 2026-12-24):
//   GET /trade-signals?status=all -> { signals: [view], counts, server_time_ms }
//   POST /trade-signals/{id}/prepare -> { prefill } | 410 when expired
//   view: { id, source, symbol, chart_symbol, side, price (reference only),
//           hvn: {lo,hi,poc}|null, absorption: {time_ms,strength}|null,
//           score, timeframe, note, meta, created_ms, expires_ms, status }
// A bare array / {items} / {data} envelope and field aliases are also
// accepted, so an engine-side spelling change never blanks the UI. The
// assumed GET /signals list remains a fallback in SignalsDesk.
// Each item is read defensively: several field spellings are accepted, unknown
// fields are ignored, and a malformed row is dropped rather than crashing the
// list. Nothing here fetches, orders, or touches React — SignalsDesk.tsx owns
// fetching, chartBridge owns the chart overlay, OrderTicket owns confirming.
import { normalizeChartSymbol } from './signals.ts';

export type DeskSide = 'buy' | 'sell';

export interface HvnZone { low: number; high: number; poc: number | null }
export interface Absorption {
  price: number | null;
  timeMs: number | null;
  /** e.g. "bid absorption", "ask absorption" — engine wording kept verbatim */
  label: string;
  strength: number | null; // volume multiple, e.g. 3.2 = 3.2x normal
}

export interface DeskSignal {
  id: string;
  symbol: string;        // chart symbol, normalized (USD/JPY -> USDJPY)
  side: DeskSide | null; // null = watch-only row, cannot prepare an order
  score: number | null;
  timeframe: string | null; // Vela form: '5', '15', '60', '240', 'D'
  source: string;           // strategy / engine label, '' when unnamed
  createdMs: number;        // 0 when the engine sent no usable time
  expiresMs: number | null; // null = no expiry stated (never auto-expires here)
  entry: number | null;    // explicit entry only; engine `price` is reference, never a limit
  refPrice: number | null; // engine reference price at signal time
  engineId: number | null; // numeric id for POST /trade-signals/{id}/prepare
  sl: number | null;
  tp: number | null;
  /** WHERE the setup sits: zone / level / session wording for the card. */
  where: string;
  /** HOW it triggered: mechanism wording (absorption at HVN, reclaim, …). */
  how: string;
  hvn: HvnZone | null;
  absorption: Absorption | null;
  status: string; // engine status verbatim, lower-cased ('' when absent)
  basis: string;  // meta.basis e.g. 'binance-futures' — zone is NOT an Exness level
}

const num = (v: any): number | null => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
};
const str = (v: any): string => (typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim());

/** Epoch ms from ms / seconds / ISO string; 0 when unusable. */
export function timeMs(v: any): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0)
    return v < 1e11 ? Math.round(v * 1000) : Math.round(v); // seconds vs ms
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return timeMs(n);
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : 0;
  }
  return 0;
}

function sideOf(v: any): DeskSide | null {
  const s = str(v).toLowerCase();
  if (['buy', 'long', 'bid', 'bullish'].includes(s)) return 'buy';
  if (['sell', 'short', 'ask', 'bearish'].includes(s)) return 'sell';
  return null;
}

/** 'M15' / '15m' / 'H1' / '1h' / 15 -> Vela '15' / '60'; null when unknown. */
export function velaTimeframe(v: any): string | null {
  if (typeof v === 'number' && v > 0) return String(Math.round(v));
  const s = str(v).toUpperCase().replace(/\s/g, '');
  if (!s) return null;
  if (['D', '1D', 'DAY', 'DAILY'].includes(s)) return 'D';
  if (['W', '1W', 'WEEK', 'WEEKLY'].includes(s)) return 'W';
  let m = /^M?(\d+)(?:M|MIN)?$/.exec(s);
  if (m) return String(Number(m[1]));
  m = /^H(\d+)$/.exec(s) || /^(\d+)H$/.exec(s);
  if (m) return String(Number(m[1]) * 60);
  return null;
}

function hvnOf(x: any): HvnZone | null {
  const h = x.hvn && typeof x.hvn === 'object' ? x.hvn : x;
  const low = num(h.hvn_low ?? h.hvn_lo ?? h.lo ?? h.low ?? h.zone_low ?? h.bottom);
  const high = num(h.hvn_high ?? h.hvn_hi ?? h.hi ?? h.high ?? h.zone_high ?? h.top);
  const poc = num(h.hvn_poc ?? h.poc ?? h.hvn_price ?? h.value_area_poc);
  if (low == null || high == null) {
    // a lone POC still draws as a labelled line, via a zero-height zone
    return poc == null ? null : { low: poc, high: poc, poc };
  }
  return { low: Math.min(low, high), high: Math.max(low, high), poc };
}

function absorptionOf(x: any): Absorption | null {
  const a = x.absorption && typeof x.absorption === 'object' ? x.absorption : null;
  const price = num(a?.price ?? x.absorption_price);
  const label = str(a?.label ?? a?.kind ?? a?.side ?? x.absorption_label);
  const strengthRaw = a?.strength ?? a?.score ?? x.absorption_strength;
  const strength = typeof strengthRaw === 'number' && Number.isFinite(strengthRaw) && strengthRaw > 0
    ? strengthRaw : null;
  const t = timeMs(a?.time_ms ?? a?.ts_ms ?? a?.time ?? x.absorption_time_ms ?? x.absorption_ts_ms);
  if (price == null && !label && strength == null) return null;
  return { price, timeMs: t || null, label, strength };
}

/** One engine row -> DeskSignal, or null when it names no chartable symbol. */
export function normalizeDeskSignal(x: any): DeskSignal | null {
  if (!x || typeof x !== 'object') return null;
  const symbol = normalizeChartSymbol(str(x.chart_symbol ?? x.symbol ?? x.pair ?? x.instrument));
  if (!symbol) return null;
  const createdMs = timeMs(x.created_ms ?? x.created_at_ms ?? x.ts_ms ?? x.timestamp_ms ?? x.created_at ?? x.timestamp ?? x.time);
  let expiresMs = timeMs(x.expires_ms ?? x.expires_at_ms ?? x.expiry_ms ?? x.valid_until_ms ?? x.expires_at ?? x.expiry ?? x.valid_until) || null;
  if (!expiresMs) {
    const ttl = num(x.ttl_seconds ?? x.valid_for_seconds ?? x.expires_in_seconds);
    if (ttl && createdMs) expiresMs = createdMs + ttl * 1000;
  }
  const hvn = hvnOf(x);
  const absorption = absorptionOf(x);
  const side = sideOf(x.side ?? x.direction ?? x.bias);
  const meta = x.meta && typeof x.meta === 'object' ? x.meta : {};
  const where = str(x.where ?? meta.where ?? x.location ?? x.zone_label ?? x.level_label ?? x.session)
    || (hvn ? `HVN zone ${fmtPrice(hvn.low)}–${fmtPrice(hvn.high)}${hvn.poc ? ` · POC ${fmtPrice(hvn.poc)}` : ''}` : '');
  const how = str(x.how ?? meta.how ?? x.reason ?? x.detail ?? x.explanation ?? x.note ?? x.trigger)
    || (absorption
      ? `${absorption.label || 'Absorption'}${absorption.strength != null ? ` ${strengthText(absorption.strength)}` : ''}${absorption.price ? ` at ${fmtPrice(absorption.price)}` : ''}${hvn ? ' inside the HVN zone' : ''}`
      : '');
  return {
    id: str(x.id ?? x.signal_id ?? x.external_id) || `${symbol}-${createdMs}-${side ?? 'watch'}`,
    symbol,
    side,
    score: typeof x.score === 'number' && Number.isFinite(x.score) ? x.score
      : typeof x.confidence === 'number' && Number.isFinite(x.confidence) ? x.confidence : null,
    timeframe: velaTimeframe(x.timeframe ?? x.tf ?? x.interval),
    source: str(x.source ?? x.strategy ?? x.engine ?? x.system),
    createdMs,
    expiresMs,
    entry: num(x.entry ?? x.entry_price),
    refPrice: num(x.price ?? x.ref_price ?? x.reference_price),
    engineId: typeof x.id === 'number' && Number.isInteger(x.id) ? x.id : null,
    sl: num(x.sl ?? x.stop_loss ?? x.stop),
    tp: num(x.tp ?? x.take_profit ?? x.target),
    where,
    how,
    hvn,
    absorption,
    status: str(x.status ?? x.state).toLowerCase(),
    basis: str(meta.basis ?? x.basis),
  };
}

/** Whole GET /signals payload -> signals, live first (soonest expiry first,
 *  then newest), expired last (newest first). Duplicate ids keep the first. */
export function normalizeDeskSignals(payload: any, nowMs: number): DeskSignal[] {
  const rows = Array.isArray(payload) ? payload
    : Array.isArray(payload?.signals) ? payload.signals
    : Array.isArray(payload?.items) ? payload.items
    : Array.isArray(payload?.data) ? payload.data
    : [];
  const seen = new Set<string>();
  const out: DeskSignal[] = [];
  for (const r of rows) {
    const s = normalizeDeskSignal(r);
    if (!s || seen.has(s.id)) continue;
    seen.add(s.id);
    out.push(s);
  }
  return out.sort((a, b) => {
    const ea = isExpired(a, nowMs), eb = isExpired(b, nowMs);
    if (ea !== eb) return ea ? 1 : -1;
    if (!ea) {
      const xa = a.expiresMs ?? Infinity, xb = b.expiresMs ?? Infinity;
      if (xa !== xb) return xa - xb;
    }
    return b.createdMs - a.createdMs;
  });
}

const DEAD_STATUS = new Set(['expired', 'invalid', 'invalidated', 'cancelled', 'canceled', 'closed', 'done']);

/** Expired = past its expiry, or the engine already retired it. Expired rows
 *  stay visible (greyed) for review but can never prepare an order. */
export function isExpired(s: DeskSignal, nowMs: number): boolean {
  return DEAD_STATUS.has(s.status) || (s.expiresMs != null && nowMs >= s.expiresMs);
}

/** The one gate every Prepare path must pass (button, keyboard, ticket). */
export function canPrepare(s: DeskSignal, nowMs: number): boolean {
  return !!s.side && !!s.symbol && !isExpired(s, nowMs);
}

export function ageText(createdMs: number, nowMs: number): string {
  if (!createdMs) return 'age unknown';
  const sec = Math.max(0, Math.floor((nowMs - createdMs) / 1000));
  if (sec < 45) return 'just now';
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))}m old`;
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60);
  return m ? `${h}h ${m}m old` : `${h}h old`;
}

/** "expires in 04:32" / "expires in 1h 05m" / "expired 3m ago" / "no expiry set". */
export function expiryText(s: DeskSignal, nowMs: number): string {
  if (DEAD_STATUS.has(s.status) && s.expiresMs == null) return s.status;
  if (s.expiresMs == null) return 'no expiry set';
  const left = s.expiresMs - nowMs;
  if (left <= 0) {
    const ago = Math.floor(-left / 60000);
    return ago < 1 ? 'expired just now' : `expired ${ago}m ago`;
  }
  const sec = Math.ceil(left / 1000);
  if (sec < 3600) return `expires in ${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  return `expires in ${Math.floor(sec / 3600)}h ${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}m`;
}

/** Urgency tone for the countdown chip: calm / amber under 5m / grey expired. */
export function expiryTone(s: DeskSignal, nowMs: number): 'live' | 'soon' | 'expired' {
  if (isExpired(s, nowMs)) return 'expired';
  return s.expiresMs != null && s.expiresMs - nowMs < 5 * 60000 ? 'soon' : 'live';
}

/** Absorption strength as a volume multiple: 3.2 -> "3.2×". */
export function strengthText(v: number): string {
  return `${Number.isInteger(v) ? v : v.toFixed(1)}×`;
}

/** Display label for an engine source id. */
export function sourceLabel(source: string): string {
  return ({ hvn_absorption: 'HVN + absorption', manual: 'Manual', external: 'External feed' } as Record<string, string>)[source] ?? source;
}

/** Price with trailing zeros trimmed (zone/absorption labels, any digits). */
export function fmtPrice(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return v.toFixed(5).replace(/\.?0+$/, '');
}

/** Detail handed to OrderTicket via 'tt-signal-prep'. Returns null when the
 *  signal may not be prepared (expired / no side) — callers must not dispatch
 *  anything in that case. Levels ride along only when the engine sent them;
 *  the ticket still requires Boss's own Confirm press. Nothing auto-orders. */
export function prepDetail(s: DeskSignal, nowMs: number) {
  if (!canPrepare(s, nowMs)) return null;
  return {
    symbol: s.symbol,
    side: s.side as DeskSide,
    entry: s.entry, sl: s.sl, tp: s.tp, reference_price: s.refPrice,
    signal_id: s.id,
    expires_at_ms: s.expiresMs,
    source: s.source || 'Signals',
  };
}

/** What the chart overlay draws for a signal (pure spec; chartBridge renders
 *  it with Vela drawings and owns removal). Null parts are simply not drawn. */
export function overlaySpec(s: DeskSignal, nowMs: number) {
  const expired = isExpired(s, nowMs);
  return {
    symbol: s.symbol,
    expired,
    zone: s.hvn
      ? { low: s.hvn.low, high: s.hvn.high, poc: s.hvn.poc,
          label: `HVN ${fmtPrice(s.hvn.low)}–${fmtPrice(s.hvn.high)}${s.hvn.poc ? ` · POC ${fmtPrice(s.hvn.poc)}` : ''}${s.basis ? ` · ${s.basis}` : ''}${expired ? ' · expired' : ''}` }
      : null,
    // engine absorption carries time+strength, no price: mark it at the
    // signal's reference price (else POC), where the event actually sat
    absorption: s.absorption && (s.absorption.price ?? s.refPrice ?? s.entry ?? s.hvn?.poc) != null
      ? { price: (s.absorption.price ?? s.refPrice ?? s.entry ?? s.hvn!.poc)!, timeMs: s.absorption.timeMs,
          label: `${s.absorption.label || 'Absorption'}${s.absorption.strength != null ? ` ${strengthText(s.absorption.strength)}` : ''} @ ${fmtPrice(s.absorption.price ?? s.refPrice ?? s.entry ?? s.hvn?.poc)}` }
      : null,
  };
}
export type SignalOverlaySpec = ReturnType<typeof overlaySpec>;

/** Mock GET /trade-signals payload for tests / offline UI work, in the exact
 *  engine view shape. Times are relative to the injected now so expiry
 *  behaviour is deterministic. NEVER shown in the live UI — a fabricated
 *  signal must not look tradeable. */
export function deskSignalFixture(nowMs: number) {
  return {
    signals: [
      {
        id: 101, external_id: 'mock-xau-buy', source: 'hvn_absorption',
        symbol: 'XAU/USD', chart_symbol: 'XAUUSD', side: 'buy', price: 2648.2,
        score: 82, timeframe: '15', note: 'Bid absorption at the zone low — sellers exhausted into resting bids',
        meta: { where: 'London HVN, value-area low retest', basis: 'binance-futures' },
        created_ms: nowMs - 4 * 60000, expires_ms: nowMs + 11 * 60000,
        hvn: { lo: 2644.0, hi: 2652.5, poc: 2648.2 },
        absorption: { time_ms: nowMs - 3 * 60000, strength: 3.2 },
        status: 'active',
      },
      {
        id: 102, external_id: 'mock-eur-sell', source: 'hvn_absorption',
        symbol: 'EURUSD', chart_symbol: 'EURUSD', side: 'sell', price: 1.0842,
        score: 67, timeframe: '60', note: 'Ask absorption into the zone high',
        meta: { where: 'Prior-day HVN overhead' },
        created_ms: nowMs - 26 * 60000, expires_ms: nowMs + 34 * 60000,
        hvn: { lo: 1.0838, hi: 1.0862, poc: 1.085 },
        absorption: { time_ms: nowMs - 25 * 60000, strength: 2.4 },
        status: 'active',
      },
      {
        id: 103, external_id: 'mock-gbp-expired', source: 'hvn_absorption',
        symbol: 'GBP/JPY', chart_symbol: 'GBPJPY', side: 'buy', price: 191.44,
        score: 59, timeframe: '5', note: 'Bid absorption, follow-through never came',
        meta: { where: 'Asia HVN mid' },
        created_ms: nowMs - 52 * 60000, expires_ms: nowMs - 7 * 60000,
        hvn: { lo: 191.2, hi: 191.65, poc: 191.44 },
        absorption: { time_ms: nowMs - 50 * 60000, strength: 1.8 },
        status: 'expired',
      },
    ],
    counts: { active: 2, expired: 1 },
    server_time_ms: nowMs,
  };
}
