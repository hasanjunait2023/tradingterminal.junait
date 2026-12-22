// Pure watchlist logic (Boss's TradingView-style list, 2026-12-22): grouping, colour
// flags, custom lists, price formatting. No React, no store — unit-tested in
// test/watchlistRules.test.ts. Prices are NEVER shown as raw floats: every price is
// formatted to the symbol's digits (instrument digits when known, class fallback else).

export const FLAG_COLORS = ['red', 'blue', 'green', 'yellow', 'purple', 'cyan'] as const;
export type FlagColor = (typeof FLAG_COLORS)[number];

export interface WatchList { id: string; name: string; symbols: string[] }
export interface WatchState {
  lists: WatchList[];
  activeListId: string;
  flags: Record<string, FlagColor>;
  collapsed: Record<string, boolean>;
  sort: 'manual' | 'symbol' | 'changePct';
  extraCols: boolean;
}

/** Boss's screenshot order: metals/energy, then currency groups, crypto, indices. */
export const DEFAULT_GROUPS: { name: string; symbols: string[] }[] = [
  { name: 'Metals & Energy', symbols: ['XAUUSD', 'XAGUSD', 'OILUSD'] },
  { name: 'USD', symbols: ['EURUSD', 'GBPUSD', 'AUDUSD', 'NZDUSD', 'USDJPY', 'USDCAD', 'USDCHF'] },
  { name: 'EUR', symbols: ['EURAUD', 'EURCAD', 'EURNZD', 'EURJPY', 'EURGBP', 'EURCHF'] },
  { name: 'GBP', symbols: ['GBPAUD', 'GBPCAD', 'GBPJPY', 'GBPCHF', 'GBPNZD'] },
  { name: 'AUD', symbols: ['AUDCAD', 'AUDJPY', 'AUDNZD', 'AUDCHF'] },
  { name: 'NZD', symbols: ['NZDCAD', 'NZDJPY', 'NZDCHF'] },
  { name: 'CAD', symbols: ['CADJPY', 'CADCHF'] },
  { name: 'CHF', symbols: ['CHFJPY'] },
  { name: 'Crypto', symbols: ['BTCUSD', 'ETHUSD', 'SOLUSD', 'XRPUSD'] },
  { name: 'Indices', symbols: ['US500', 'US30', 'USTEC', 'UK100', 'DE30', 'JP225'] },
];
export const DEFAULT_SYMBOLS = DEFAULT_GROUPS.flatMap((g) => g.symbols);

/** Broker naming differs (Exness oil is USOIL, TV shows OILUSD): resolve to what the
 *  account actually has; unresolved stays as-is and renders locked, never fake. */
export const ALIASES: Record<string, string[]> = {
  OILUSD: ['OILUSD', 'USOIL', 'XTIUSD', 'WTIUSD', 'CLUSD'],
  US500: ['US500', 'SPX500', 'US500Cash'],
  US30: ['US30', 'DJ30', 'US30Cash'],
  USTEC: ['USTEC', 'NAS100', 'USTECm'],
  DE30: ['DE30', 'GER30', 'DE40'],
  JP225: ['JP225', 'JPN225', 'JP225Cash'],
};
export function resolveSymbol(sym: string, available: ReadonlySet<string> | null): string {
  if (!available || available.has(sym)) return sym;
  for (const alt of ALIASES[sym] || []) if (available.has(alt)) return alt;
  return sym;
}
/** Resolve + dedupe: OILUSD (alias) and USOIL (migrated list) are ONE row on
 *  Exness — Boss screenshot 2026-12-22 showed USOIL twice. First occurrence wins. */
export function resolveDeduped(symbols: string[], available: ReadonlySet<string> | null): string[] {
  const seen = new Set<string>(); const out: string[] = [];
  for (const s of symbols) {
    const r = resolveSymbol(s, available);
    if (seen.has(r)) continue;
    seen.add(r); out.push(r);
  }
  return out;
}

const CCY = ['USD', 'EUR', 'GBP', 'AUD', 'NZD', 'CAD', 'CHF', 'JPY'];
export function groupOf(sym: string): string {
  const s = sym.toUpperCase();
  if (/^(XAU|XAG|XPT|XPD|OIL|USOIL|XTI|WTI|NGAS|BRENT|UKOIL)/.test(s)) return 'Metals & Energy';
  if (/^(BTC|ETH|SOL|XRP|LTC|ADA|DOGE|BNB)/.test(s)) return 'Crypto';
  if (/^(US500|US30|USTEC|UK100|DE30|DE40|JP225|SPX|NAS|DJ30|GER|FRA|AUS200|HK50)/.test(s)) return 'Indices';
  const base = s.slice(0, 3), quote = s.slice(3, 6);
  // screenshot grouping: majors under USD, crosses under their base currency
  if (quote === 'USD' || base === 'USD') return 'USD';
  if (CCY.includes(base)) return base;
  return 'Other';
}
export const GROUP_ORDER = [...DEFAULT_GROUPS.map((g) => g.name), 'Other'];

/** Group symbols preserving Boss's order inside each group; empty groups dropped. */
export function groupSymbols(symbols: string[]): { name: string; symbols: string[] }[] {
  const by = new Map<string, string[]>();
  for (const s of symbols) {
    const g = groupOf(s);
    if (!by.has(g)) by.set(g, []);
    by.get(g)!.push(s);
  }
  return GROUP_ORDER.filter((g) => by.has(g)).map((name) => ({ name, symbols: by.get(name)! }));
}

// ----- price formatting (the 1.2797399999999999 bug dies here) -----
export function digitsFor(sym: string, instrumentDigits?: number | null): number {
  if (instrumentDigits != null && instrumentDigits >= 0 && instrumentDigits <= 8) return instrumentDigits;
  const s = sym.toUpperCase();
  if (/JPY/.test(s)) return 3;
  if (/^(XAU|XAG)/.test(s)) return 3;
  if (/^(OIL|USOIL|XTI|WTI|BRENT|UKOIL|NGAS)/.test(s)) return 3;
  if (/^(BTC|ETH|SOL|XRP|LTC|ADA|DOGE|BNB)/.test(s)) return 2;
  if (/^(US500|US30|USTEC|UK100|DE30|DE40|JP225|SPX|NAS|DJ30|GER|FRA|AUS200|HK50)/.test(s)) return 2;
  return 5; // FX majors/crosses
}
export function pipSizeFor(sym: string, digits: number): number {
  // one pip = 10 points on 5/3-digit quotes, 1 point on 4/2-digit
  return digits === 5 || digits === 3 ? 10 ** -(digits - 1) : 10 ** -digits;
}
/** "1.27974" — always exactly `digits` decimals, thousands separators, never raw float. */
export function formatPrice(v: number | null | undefined, digits: number): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return v.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}
/** TV style: main part + superscript last digit. Returns [main, sup]. */
export function splitSup(v: number | null | undefined, digits: number): [string, string] {
  const t = formatPrice(v, digits);
  if (t === '—' || digits === 0) return [t, ''];
  return [t.slice(0, -1), t.slice(-1)];
}
export function formatChange(v: number | null | undefined, digits: number): string {
  if (v == null || !Number.isFinite(v)) return '—';
  const t = formatPrice(Math.abs(v), digits);
  return v > 0 ? `+${t}` : v < 0 ? `-${t}` : t;
}
export function formatPct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return '—';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}
/** Spread in pips, one decimal ("0.5"), never 0.00005-style raw points. */
export function formatSpreadPips(bid: number, ask: number, sym: string, digits: number): string {
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return '—';
  return ((ask - bid) / pipSizeFor(sym, digits)).toFixed(1);
}
/** Live day change vs previous daily close (engine /screener prev_close). */
export function dayChange(last: number | null | undefined, prevClose: number | null | undefined):
  { change: number; pct: number } | null {
  if (last == null || prevClose == null || !Number.isFinite(last) || !prevClose) return null;
  const change = last - prevClose;
  return { change, pct: (change / prevClose) * 100 };
}

// ----- state: lists, flags, persistence -----
export function defaultState(): WatchState {
  return {
    lists: [{ id: 'all', name: 'All Pair', symbols: [...DEFAULT_SYMBOLS] }],
    activeListId: 'all', flags: {}, collapsed: {}, sort: 'manual', extraCols: false,
  };
}
/** Parse persisted state; migrate the old flat tt.watch list into All Pair extras. */
export function parseState(raw: string | null, legacyRaw?: string | null): WatchState {
  try {
    const v = raw ? JSON.parse(raw) : null;
    if (v && Array.isArray(v.lists) && v.lists.length) {
      const d = defaultState();
      return {
        lists: v.lists.filter((l: any) => l && l.id && Array.isArray(l.symbols))
          .map((l: any) => ({ id: String(l.id), name: String(l.name || l.id), symbols: l.symbols.map(String) })),
        activeListId: String(v.activeListId || 'all'),
        flags: v.flags && typeof v.flags === 'object' ? v.flags : {},
        collapsed: v.collapsed && typeof v.collapsed === 'object' ? v.collapsed : {},
        sort: ['manual', 'symbol', 'changePct'].includes(v.sort) ? v.sort : d.sort,
        extraCols: !!v.extraCols,
      };
    }
  } catch { /* corrupt → defaults */ }
  const st = defaultState();
  try {
    const legacy = legacyRaw ? JSON.parse(legacyRaw) : null;
    if (Array.isArray(legacy)) {
      for (const s of legacy.map(String)) if (!st.lists[0].symbols.includes(s)) st.lists[0].symbols.push(s);
    }
  } catch { /* ignore */ }
  return st;
}
export function activeList(st: WatchState): WatchList {
  return st.lists.find((l) => l.id === st.activeListId) || st.lists[0];
}
export function filterByFlag(symbols: string[], flags: Record<string, FlagColor>, flag: FlagColor | null): string[] {
  return flag ? symbols.filter((s) => flags[s] === flag) : symbols;
}
export function sortSymbols(symbols: string[], sort: WatchState['sort'],
  pct: Record<string, number | null | undefined>): string[] {
  if (sort === 'symbol') return [...symbols].sort();
  if (sort === 'changePct') return [...symbols].sort((a, b) => (pct[b] ?? -Infinity) - (pct[a] ?? -Infinity));
  return symbols;
}
/** Drag reorder inside one group: move `sym` before `before` (null = group end). */
export function moveWithinGroup(symbols: string[], sym: string, before: string | null): string[] {
  if (groupOf(sym) !== (before ? groupOf(before) : groupOf(sym))) return symbols;
  const out = symbols.filter((s) => s !== sym);
  const i = before ? out.indexOf(before) : out.length;
  out.splice(i < 0 ? out.length : i, 0, sym);
  return out;
}
export function nextListName(lists: WatchList[]): string {
  for (const ch of 'RSCUNJGABCDEFGHIJKLMNOPQRSTUVWXYZ') if (!lists.some((l) => l.name === ch)) return ch;
  return `List ${lists.length + 1}`;
}
