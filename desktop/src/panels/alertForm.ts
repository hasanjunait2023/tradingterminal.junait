// Alert form rules (pure, unit tested in test/alertForm.test.ts): the condition each kind of alert builds, the
// timeframe on each operand (multi-timeframe, engine mtf.py), the watchlist target, and message placeholders.

export type AlertKind = 'price' | 'rsi' | 'ema-cross' | 'trend-cross' | 'drawing' | 'custom';
export const TIMEFRAMES = ['1', '5', '15', '30', '60', '240', 'D'] as const;
export const TF_LABEL: Record<string, string> = { '1': 'M1', '5': 'M5', '15': 'M15', '30': 'M30', '60': 'H1', '240': 'H4', D: 'D1', '1D': 'D1' };
export const MAX_WATCH_SYMBOLS = 60;  // engine alert_multi.MAX_SYMBOLS

/** An operand with its own timeframe, or the alert's own when tf is empty or the same. */
export function withTf(series: Record<string, unknown>, tf: string | undefined, alertTf: string): Record<string, unknown> {
  return tf && tf !== alertTf ? { ...series, tf } : series;
}

export function buildCondition(kind: AlertKind, f: Record<string, any>): any {
  const tf = String(f.timeframe || '1');
  switch (kind) {
    case 'price': return { left: { src: 'close' }, op: f.op, right: { value: Number(f.price) } };
    case 'rsi': return { left: withTf({ ind: 'rsi', len: Number(f.len) || 14 }, f.rsiTf, tf), op: f.op, right: { value: Number(f.level) } };
    case 'ema-cross': return {
      left: withTf({ ind: 'ema', len: Number(f.fast) || 20 }, f.fastTf, tf), op: f.op,
      right: withTf({ ind: 'ema', len: Number(f.slow) || 50 }, f.slowTf, tf),
    };
    case 'trend-cross': {
      // his MTF EMA method: a higher-timeframe EMA sloping one way, then a cross on the alert's timeframe
      const up = f.trendDir !== 'falling';
      return { all: [
        { left: withTf({ ind: 'ema', len: Number(f.trendLen) || 50 }, f.trendTf || '60', tf), op: up ? 'rising' : 'falling' },
        { left: { ind: 'ema', len: Number(f.fast) || 9 }, op: up ? 'crosses_above' : 'crosses_below', right: { ind: 'ema', len: Number(f.slow) || 21 } },
      ] };
    }
    case 'drawing': return { left: { src: 'close' }, op: f.op, right: { line: f.line } };
    default: return JSON.parse(f.json || '{}');
  }
}

/** Symbols from a typed list: commas, spaces or new lines; upper case; no repeats. */
export function parseSymbols(text: string): string[] {
  const out: string[] = [];
  for (const raw of String(text || '').split(/[\s,;]+/)) {
    const s = raw.trim().toUpperCase();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

export const FX28 = ['EURUSD', 'GBPUSD', 'USDJPY', 'USDCHF', 'USDCAD', 'AUDUSD', 'NZDUSD', 'EURGBP', 'EURJPY', 'EURCHF', 'EURCAD',
  'EURAUD', 'EURNZD', 'GBPJPY', 'GBPCHF', 'GBPCAD', 'GBPAUD', 'GBPNZD', 'AUDJPY', 'AUDCHF', 'AUDCAD', 'AUDNZD', 'NZDJPY', 'NZDCHF',
  'NZDCAD', 'CADJPY', 'CADCHF', 'CHFJPY'];

export type Target = 'symbol' | 'watchlist' | 'fx28' | 'list';

/** What the alert watches: one symbol, or a watchlist (each symbol armed on its own in the engine). */
export function targetFields(target: Target, symbol: string, watch: string[], listText: string):
  { symbol: string; symbols: string[]; watchlist: string; error?: string } {
  if (target === 'symbol') return { symbol, symbols: [], watchlist: '' };
  const [syms, name] = target === 'watchlist' ? [watch, 'My watchlist'] : target === 'fx28' ? [FX28, '28 FX pairs'] : [parseSymbols(listText), 'Symbol list'];
  const label = `${name} (${syms.length})`;
  if (!syms.length) return { symbol: label, symbols: [], watchlist: name, error: 'The list is empty' };
  if (syms.length > MAX_WATCH_SYMBOLS) return { symbol: label, symbols: syms, watchlist: name, error: `At most ${MAX_WATCH_SYMBOLS} symbols in one alert` };
  return { symbol: label.slice(0, 40), symbols: syms, watchlist: name };
}

/** Insert a placeholder at the caret (or at the end). */
export function insertAt(text: string, pos: number | null | undefined, token: string): { text: string; pos: number } {
  const p = pos == null || pos < 0 || pos > text.length ? text.length : pos;
  return { text: text.slice(0, p) + token + text.slice(p), pos: p + token.length };
}

/** Placeholder names in a message that the engine does not know (engine alert_text.PLACEHOLDERS). */
export function unknownPlaceholders(text: string, known: string[]): string[] {
  const out: string[] = [];
  for (const m of String(text || '').matchAll(/\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,30})\s*\}\}/g)) {
    if (!known.includes(m[1]) && !out.includes(m[1])) out.push(m[1]);
  }
  return out;
}
