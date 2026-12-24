// Seating Time signals (n8n is the brain; the terminal displays + triggers).
// Pure helpers only — the strip component owns fetching and the WS event.
export interface SignalItem {
  symbol: string;
  chart_symbol: string;
  side: 'buy' | 'sell' | '';
  score: number | null;
  note: string;
  raw?: string;
}
export interface Signal {
  id: number;
  external_id?: string | null;
  session: string;
  clock?: string;
  ts_ms: number;
  received_ms?: number;
  source: string;
  text: string;
  go: SignalItem[];
  wait: SignalItem[];
  skip: SignalItem[];
}
export interface SignalStatus {
  relay_configured: boolean;
  run_configured: boolean;
  poll_seconds: number;
  has_token: boolean;
  last_error: string;
}

const ALIASES: Record<string, string> = {
  SILVER: 'XAGUSD', GOLD: 'XAUUSD', OIL: 'USOIL', WTI: 'USOIL', WTIOIL: 'USOIL',
  OILUSD: 'USOIL', CRUDEOIL: 'USOIL', BRENT: 'UKOIL', BRENTOIL: 'UKOIL',
  BITCOIN: 'BTCUSD', ETHEREUM: 'ETHUSD',
};

/** USD/JPY -> USDJPY, eur-usd -> EURUSD, Gold -> XAUUSD. Applied to BOTH the
 *  raw symbol and any chart_symbol the engine sent (Boss 2026-12-24: clicking
 *  USD/JPY did nothing because the slash form reached the chart). */
export function normalizeChartSymbol(raw: string): string {
  const s = String(raw || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  return ALIASES[s] ?? s;
}

const item = (x: any): SignalItem | null => {
  if (!x || typeof x !== 'object') return null;
  const symbol = String(x.symbol || '');
  const note = String(x.note || '');
  if (!symbol && !note) return null;
  return {
    symbol,
    chart_symbol: normalizeChartSymbol(String(x.chart_symbol || symbol)),
    side: x.side === 'buy' || x.side === 'sell' ? x.side : '',
    score: typeof x.score === 'number' ? x.score : null,
    note,
    raw: x.raw ? String(x.raw) : undefined,
  };
};

/** Defensive shape check for whatever the engine returns; null = nothing to show. */
export function normalizeSignal(x: any): Signal | null {
  if (!x || typeof x !== 'object') return null;
  const list = (v: any) => (Array.isArray(v) ? v.map(item).filter(Boolean) as SignalItem[] : []);
  const go = list(x.go), wait = list(x.wait), skip = list(x.skip);
  const text = String(x.text || '');
  if (!go.length && !wait.length && !skip.length && !text) return null;
  return {
    id: Number(x.id) || 0,
    external_id: x.external_id ?? null,
    session: String(x.session || 'Seating Time'),
    clock: x.clock ? String(x.clock) : undefined,
    ts_ms: Number(x.ts_ms) || 0,
    received_ms: Number(x.received_ms) || undefined,
    source: String(x.source || 'schedule'),
    text, go, wait, skip,
  };
}

/** Highest-scored items that name a pair (note-only rows have no chip to show),
 *  best first; a missing score sorts last, original order breaks ties. */
export function topItems(items: SignalItem[], cap = 2): { shown: SignalItem[]; more: number } {
  const named = items
    .map((i, n) => ({ i, n }))
    .filter(({ i }) => i.symbol || i.chart_symbol)
    .sort((a, b) => (b.i.score ?? -Infinity) - (a.i.score ?? -Infinity) || a.n - b.n)
    .map(({ i }) => i);
  return { shown: named.slice(0, cap), more: Math.max(0, named.length - cap) };
}

/** The one GO pair a history row leads with (null when the session had none). */
export function topGo(s: Signal): SignalItem | null {
  return topItems(s.go, 1).shown[0] ?? null;
}

/** Score as a 0-100 bar width; null score = no bar. */
export function scorePct(score: number | null): number | null {
  return score == null || !Number.isFinite(score) ? null : Math.max(0, Math.min(100, score));
}

export function stripSummary(s: Signal | null) {
  return {
    go: s?.go.length ?? 0,
    wait: s?.wait.length ?? 0,
    skip: s?.skip.length ?? 0,
    // strip shows session name only; the clock lives in the title + popover
    label: s ? s.session : 'No signal yet',
    fullLabel: s ? `${s.session}${s.clock ? ` · ${s.clock}` : ''}` : 'No signal yet',
    goTop: topItems(s?.go ?? []),
    waitTop: topItems(s?.wait ?? []),
  };
}

/** "just now" / "12m ago" / "2h 5m ago" — the strip's stale-age label. */
export function ageLabel(tsMs: number, nowMs: number): string {
  if (!tsMs) return '';
  const mins = Math.max(0, Math.floor((nowMs - tsMs) / 60000));
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const h = Math.floor(mins / 60);
  return mins % 60 ? `${h}h ${mins % 60}m ago` : `${h}h ago`;
}

/** Older than one schedule slot (30m) + slack: show the age in amber. */
export function isStale(tsMs: number, nowMs: number): boolean {
  return !!tsMs && nowMs - tsMs > 40 * 60000;
}

export function itemLabel(i: SignalItem): string {
  return [i.symbol, i.side ? i.side.toUpperCase() : '', i.score != null ? String(i.score) : '']
    .filter(Boolean).join(' ');
}
