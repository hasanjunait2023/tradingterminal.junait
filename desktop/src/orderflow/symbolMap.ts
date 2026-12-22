// Chart-symbol -> order-flow mapping (UX-04). Order flow follows the chart symbol by default:
// the chart trades broker spot/CFD prices, flow comes from a futures/crypto venue, so almost
// every row is a PROXY — a different instrument whose price (basis) differs from the broker's.
// The panel must say so in a banner; flow prices are never order prices. Pure module, unit-tested.

export interface OfMapping {
  /** chart (broker) symbol, normalized, e.g. XAUUSD */
  chart: string;
  /** engine order-flow source id, e.g. rithmic / binance-futures */
  source: string;
  /** symbol on that source, e.g. GC / BTCUSDT */
  symbol: string;
  /** true when the flow instrument is not the chart instrument (basis differs) */
  proxy: boolean;
  note?: string;
}

/** Source ids the engine accepts (engine/tt_engine/orderflow/routes.py SOURCE_RX, minus replay/sim). */
export const OF_SOURCES = [
  'binance-futures', 'binance-spot', 'bybit-linear', 'bybit-spot', 'okx-swap', 'okx-spot', 'rithmic',
] as const;

export const DEFAULT_OF_MAPPINGS: OfMapping[] = [
  { chart: 'XAUUSD', source: 'rithmic', symbol: 'GC', proxy: true, note: 'COMEX gold futures (front month) via Rithmic' },
  { chart: 'XAGUSD', source: 'rithmic', symbol: 'SI', proxy: true, note: 'COMEX silver futures (front month) via Rithmic' },
  { chart: 'BTCUSD', source: 'binance-futures', symbol: 'BTCUSDT', proxy: true, note: 'Binance USD-M BTC perp' },
  { chart: 'ETHUSD', source: 'binance-futures', symbol: 'ETHUSDT', proxy: true, note: 'Binance USD-M ETH perp' },
  { chart: 'USOIL', source: 'rithmic', symbol: 'CL', proxy: true, note: 'NYMEX WTI crude futures (front month) via Rithmic' },
  { chart: 'WTIUSD', source: 'rithmic', symbol: 'CL', proxy: true, note: 'NYMEX WTI crude futures (front month) via Rithmic' },
  { chart: 'NAS100', source: 'rithmic', symbol: 'NQ', proxy: true, note: 'CME Nasdaq-100 futures (front month) via Rithmic' },
  { chart: 'US100', source: 'rithmic', symbol: 'NQ', proxy: true, note: 'CME Nasdaq-100 futures (front month) via Rithmic' },
  { chart: 'US30', source: 'rithmic', symbol: 'YM', proxy: true, note: 'CBOT Dow futures (front month) via Rithmic' },
  { chart: 'SPX500', source: 'rithmic', symbol: 'ES', proxy: true, note: 'CME S&P 500 futures (front month) via Rithmic' },
  { chart: 'US500', source: 'rithmic', symbol: 'ES', proxy: true, note: 'CME S&P 500 futures (front month) via Rithmic' },
  { chart: 'EURUSD', source: 'rithmic', symbol: '6E', proxy: true, note: 'CME euro futures (front month) via Rithmic' },
  { chart: 'GBPUSD', source: 'rithmic', symbol: '6B', proxy: true, note: 'CME pound futures (front month) via Rithmic' },
  { chart: 'USDJPY', source: 'rithmic', symbol: '6J', proxy: true, note: 'CME yen futures (front month) via Rithmic' },
  { chart: 'AUDUSD', source: 'rithmic', symbol: '6A', proxy: true, note: 'CME Aussie futures (front month) via Rithmic' },
  { chart: 'USDCAD', source: 'rithmic', symbol: '6C', proxy: true, note: 'CME Canadian-dollar futures (front month) via Rithmic' },
  { chart: 'USDCHF', source: 'rithmic', symbol: '6S', proxy: true, note: 'CME Swiss-franc futures (front month) via Rithmic' },
];

const ALIASES: Record<string, string> = { GOLD: 'XAUUSD', SILVER: 'XAGUSD', BTC: 'BTCUSD', ETH: 'ETHUSD' };

/** 'EXNESS:XAUUSDm' / 'xauusd.pro' -> 'XAUUSD' when the base is a known mapping/alias; else cleaned text. */
export function normalizeChartSymbol(raw: string, mappings: OfMapping[] = DEFAULT_OF_MAPPINGS): string {
  let s = String(raw || '').trim().toUpperCase();
  if (s.includes(':')) s = s.split(':').pop()!;
  s = s.replace(/[^A-Z0-9]/g, '');
  if (!s) return '';
  if (ALIASES[s]) return ALIASES[s];
  const known = new Set([...mappings.map((m) => m.chart), ...Object.values(ALIASES)]);
  if (known.has(s)) return s;
  // broker suffixes (XAUUSDm, XAUUSDPRO, BTCUSDc): strip trailing chars until a known base remains
  for (let n = s.length - 1; n >= 3; n--) {
    const base = s.slice(0, n);
    if (known.has(base)) return base;
    if (ALIASES[base]) return ALIASES[base];
  }
  return s;
}

export type FollowResolution =
  | { kind: 'mapped'; chart: string; mapping: OfMapping }
  | { kind: 'unmapped'; chart: string; message: string };

export function resolveFollow(chartSymbol: string, mappings: OfMapping[]): FollowResolution {
  const chart = normalizeChartSymbol(chartSymbol, mappings);
  const mapping = mappings.find((m) => m.chart === chart);
  if (mapping) return { kind: 'mapped', chart, mapping };
  return {
    kind: 'unmapped', chart,
    message: `No order-flow mapping for chart symbol ${chart || '(none)'} — nothing is streaming. ` +
      'Add a row in the Mapping table, or turn off "Follow chart" and pick a source/symbol manually.',
  };
}

/** The banner shown above the flow canvas. Proxy rows must never read as the broker instrument. */
export function bannerText(r: Extract<FollowResolution, { kind: 'mapped' }>): string {
  const { chart, mapping } = r;
  if (!mapping.proxy) return `Following chart ${chart}: order flow ${mapping.symbol} (${mapping.source}).`;
  const what = mapping.note ? `${mapping.symbol} — ${mapping.note}` : `${mapping.symbol} (${mapping.source})`;
  return `Proxy: ${what}. This is not ${chart} spot and not your broker price — the basis ` +
    '(futures/venue price minus broker price) moves, so read levels as flow, never as order prices.';
}

const SYMBOL_RX = /^[A-Z0-9][A-Z0-9._-]{0,24}$/;

/** Validate an edited/stored table: known sources only, clean symbols, first row per chart wins. */
export function sanitizeMappings(rows: unknown): OfMapping[] {
  if (!Array.isArray(rows)) return [];
  const out: OfMapping[] = [];
  const seen = new Set<string>();
  for (const row of rows.slice(0, 200)) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const chart = normalizeChartSymbol(String(r.chart ?? ''), []);
    const source = String(r.source ?? '').trim().toLowerCase();
    const symbol = String(r.symbol ?? '').trim().toUpperCase();
    if (!chart || seen.has(chart)) continue;
    if (!(OF_SOURCES as readonly string[]).includes(source)) continue;
    if (!SYMBOL_RX.test(symbol)) continue;
    seen.add(chart);
    const note = typeof r.note === 'string' && r.note.trim() ? r.note.trim().slice(0, 120) : undefined;
    out.push({ chart, source, symbol, proxy: r.proxy !== false, ...(note ? { note } : {}) });
  }
  return out;
}

/** Stored table (localStorage JSON) or the defaults when absent/corrupt. '[]' = user emptied it. */
export function loadMappings(raw: string | null): OfMapping[] {
  if (raw == null) return DEFAULT_OF_MAPPINGS;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return DEFAULT_OF_MAPPINGS;
    return sanitizeMappings(parsed);
  } catch {
    return DEFAULT_OF_MAPPINGS;
  }
}

/** Multi-venue panel streams crypto venues only: a Rithmic (futures) mapping cannot follow there. */
export function resolveVenueFollow(chartSymbol: string, mappings: OfMapping[]): FollowResolution {
  const r = resolveFollow(chartSymbol, mappings);
  if (r.kind === 'mapped' && r.mapping.source === 'rithmic') {
    return {
      kind: 'unmapped', chart: r.chart,
      message: `${r.chart} maps to ${r.mapping.symbol} futures via Rithmic, which the multi-venue ` +
        '(Binance/Bybit/OKX) panel cannot stream. Use the Order flow panel for the futures proxy, ' +
        'or turn off "Follow chart" and pick a crypto symbol manually.',
    };
  }
  return r;
}
