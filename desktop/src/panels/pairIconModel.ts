// Currency-pair icon model — pure parser, clean-room, zero assets/network.
// A symbol becomes one or two "discs" (flag emoji for currencies, a glyph for
// crypto/metals/oil/indices, letters as fallback) that PairIcon.tsx overlaps.
// No images ever load, so rows/tabs/chips can use it freely with no lag.

export interface PairDisc {
  code: string;   // USD, BTC, XAU, US30…
  glyph: string;  // flag emoji or short glyph drawn inside the disc
  tone: string;   // css tone key: flag | btc | eth | gold | silver | oil | index | letters
}
export interface PairIconModel {
  kind: 'pair' | 'single' | 'unknown';
  base: PairDisc;
  quote: PairDisc | null;
  label: string; // compact display pair: "BTC/USD", "USOIL", "EUR/USD"
}

const FLAGS: Record<string, string> = {
  USD: '🇺🇸', EUR: '🇪🇺', GBP: '🇬🇧', JPY: '🇯🇵', AUD: '🇦🇺', NZD: '🇳🇿',
  CAD: '🇨🇦', CHF: '🇨🇭', CNY: '🇨🇳', CNH: '🇨🇳', HKD: '🇭🇰', SGD: '🇸🇬',
  SEK: '🇸🇪', NOK: '🇳🇴', DKK: '🇩🇰', PLN: '🇵🇱', CZK: '🇨🇿', HUF: '🇭🇺',
  ZAR: '🇿🇦', MXN: '🇲🇽', TRY: '🇹🇷', INR: '🇮🇳', KRW: '🇰🇷', BRL: '🇧🇷',
  RUB: '🇷🇺', THB: '🇹🇭', IDR: '🇮🇩', PHP: '🇵🇭', ILS: '🇮🇱', AED: '🇦🇪',
  SAR: '🇸🇦', QAR: '🇶🇦', KWD: '🇰🇼', BDT: '🇧🇩', PKR: '🇵🇰', VND: '🇻🇳',
};

// non-currency legs: glyph + tone (drawn as text, never an image)
const ASSETS: Record<string, { glyph: string; tone: string }> = {
  BTC: { glyph: '₿', tone: 'btc' },
  ETH: { glyph: 'Ξ', tone: 'eth' },
  LTC: { glyph: 'Ł', tone: 'crypto' },
  XRP: { glyph: '✕', tone: 'crypto' },
  SOL: { glyph: '◎', tone: 'crypto' },
  DOGE: { glyph: 'Ð', tone: 'crypto' },
  ADA: { glyph: '₳', tone: 'crypto' },
  LINK: { glyph: '⬡', tone: 'crypto' },
  XAU: { glyph: 'Au', tone: 'gold' },
  XAG: { glyph: 'Ag', tone: 'silver' },
  XPT: { glyph: 'Pt', tone: 'silver' },
  XPD: { glyph: 'Pd', tone: 'silver' },
};

// whole-symbol instruments (indices, oil): one disc, sometimes + USD quote disc
const SINGLES: Record<string, { glyph: string; tone: string; quote?: string }> = {
  USOIL: { glyph: '🛢', tone: 'oil', quote: 'USD' },
  UKOIL: { glyph: '🛢', tone: 'oil', quote: 'USD' },
  WTI: { glyph: '🛢', tone: 'oil', quote: 'USD' },
  BRENT: { glyph: '🛢', tone: 'oil', quote: 'USD' },
  XTIUSD: { glyph: '🛢', tone: 'oil', quote: 'USD' },
  XBRUSD: { glyph: '🛢', tone: 'oil', quote: 'USD' },
  NATGAS: { glyph: '🔥', tone: 'oil', quote: 'USD' },
  US30: { glyph: '30', tone: 'index' },
  DJ30: { glyph: '30', tone: 'index' },
  NAS100: { glyph: 'NQ', tone: 'index' },
  USTEC: { glyph: 'NQ', tone: 'index' },
  SPX500: { glyph: 'SP', tone: 'index' },
  US500: { glyph: 'SP', tone: 'index' },
  GER40: { glyph: '🇩🇪', tone: 'flag' },
  DE40: { glyph: '🇩🇪', tone: 'flag' },
  UK100: { glyph: '🇬🇧', tone: 'flag' },
  JP225: { glyph: '🇯🇵', tone: 'flag' },
  AUS200: { glyph: '🇦🇺', tone: 'flag' },
  HK50: { glyph: '🇭🇰', tone: 'flag' },
  FRA40: { glyph: '🇫🇷', tone: 'flag' },
  EU50: { glyph: '🇪🇺', tone: 'flag' },
  VIX: { glyph: 'VX', tone: 'index' },
  DXY: { glyph: '🇺🇸', tone: 'flag' },
};

// human names Seating Time / watchlists may carry instead of a broker symbol
const NAMES: Record<string, string> = {
  BITCOIN: 'BTCUSD', ETHEREUM: 'ETHUSD', GOLD: 'XAUUSD', SILVER: 'XAGUSD',
  OIL: 'USOIL', CRUDE: 'USOIL', CRUDEOIL: 'USOIL', NATGAS: 'NATGAS',
  DOW: 'US30', NASDAQ: 'NAS100', SP500: 'SPX500', DAX: 'GER40',
};

const KNOWN_LEG = (c: string) => c in FLAGS || c in ASSETS;

function disc(code: string): PairDisc {
  if (FLAGS[code]) return { code, glyph: FLAGS[code], tone: 'flag' };
  const a = ASSETS[code];
  if (a) return { code, glyph: a.glyph, tone: a.tone };
  return { code, glyph: code.slice(0, 2), tone: 'letters' };
}

/** Strip broker decoration: "EURUSD.m", "XAUUSDm", "GBP/JPY", "eur-usd.pro". */
function candidates(raw: string): string[] {
  const up = raw.trim().toUpperCase();
  const named = NAMES[up.replace(/[^A-Z0-9]/g, '')];
  const flat = (named ?? up).replace(/[/\-_\s]/g, '');
  const out = [flat];
  const noSuffix = flat.replace(/\..*$/, '');
  if (noSuffix !== flat) out.push(noSuffix);
  // trailing broker letters (m/c/pro/raw) only count if what remains parses
  for (const s of [...out]) {
    for (const suf of ['PRO', 'RAW', 'M', 'C', 'I', 'ECN']) {
      if (s.length > suf.length && s.endsWith(suf)) out.push(s.slice(0, -suf.length));
    }
  }
  return [...new Set(out)];
}

function parseOne(s: string): PairIconModel | null {
  const single = SINGLES[s];
  if (single) {
    return {
      kind: single.quote ? 'pair' : 'single',
      base: { code: s, glyph: single.glyph, tone: single.tone },
      quote: single.quote ? disc(single.quote) : null,
      label: s,
    };
  }
  // pair: 3+3 (EURUSD, XAUUSD), 4+3 / 3+4 crypto (DOGEUSD, BTCUSDT), 4+4
  for (const n of [3, 4]) {
    const base = s.slice(0, n), quote = s.slice(n);
    if (quote.length >= 3 && quote.length <= 4 && KNOWN_LEG(base) && (KNOWN_LEG(quote) || quote === 'USDT' || quote === 'USDC')) {
      const q = quote === 'USDT' || quote === 'USDC' ? 'USD' : quote;
      return { kind: 'pair', base: disc(base), quote: disc(q), label: `${base}/${q}` };
    }
  }
  if (KNOWN_LEG(s)) return { kind: 'single', base: disc(s), quote: null, label: s };
  return null;
}

/** Parse any symbol/name into discs. Unknown input still gets a letters disc —
 *  the icon never renders blank and never throws. */
export function pairIconModel(symbol: string | null | undefined): PairIconModel {
  const raw = String(symbol ?? '').trim();
  for (const c of candidates(raw)) {
    const m = parseOne(c);
    if (m) return m;
  }
  const letters = raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
  const code = letters.slice(0, 6) || '?';
  return {
    kind: 'unknown',
    base: { code, glyph: code.slice(0, 2), tone: 'letters' },
    quote: null,
    label: raw || '—',
  };
}

/** Compact pair label for chips: "BTC/USD" from Bitcoin/BTCUSD, "AUD/USD" as-is. */
export function pairLabel(symbol: string | null | undefined): string {
  return pairIconModel(symbol).label;
}
