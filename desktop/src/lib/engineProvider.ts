// A Vela DataProvider over the local engine: history from /bars (MT5 copy_rates or the simulator),
// live candles built from engine tick events (bid price, like MT5's own charts).
import type { DataProvider, OHLCV, SymbolDescriptor } from '@luxalgo/vela';
import { api, contract, onEvent, watch } from './api';
import { getState, warn } from './store';
import { asArray } from './payload';
import { isTransientBarsError } from './barsRetry';

const MINUTES: Record<string, number> = { D: 1440, W: 10080, M: 43200 };

export function tfMinutes(tf: string): number {
  const t = tf.trim();
  if (/^\d+$/.test(t)) return Number(t);
  if (t === 'M' || /^\d+M$/.test(t)) return 43200; // uppercase M = month (Vela convention)
  if (t === 'D' || t === 'W') return MINUTES[t];
  const m = /^(\d+)([mhdw])$/i.exec(t);
  if (m) return Number(m[1]) * ({ m: 1, h: 60, d: 1440, w: 10080 } as Record<string, number>)[m[2].toLowerCase()];
  return 60;
}

export function bucketStart(tMs: number, minutes: number): number {
  if (minutes >= 43200) {
    const d = new Date(tMs);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  }
  if (minutes === 10080) {
    const day = Math.floor(tMs / 86_400_000);
    return (day - ((day + 3) % 7)) * 86_400_000; // Monday 00:00 UTC
  }
  const size = minutes * 60_000;
  return Math.floor(tMs / size) * size;
}

/** Seconds ('5S') and tick ('100T') charts; the engine aggregates them from tick history. */
export function subMinute(tf: string): { kind: 'S' | 'T'; n: number } | null {
  const m = /^(\d+)([ST])$/i.exec(tf.trim());
  return m && Number(m[1]) >= 1 ? { kind: m[2].toUpperCase() as 'S' | 'T', n: Number(m[1]) } : null;
}

function engineTf(tf: string): string {
  const sub = subMinute(tf);
  if (sub) return `${sub.n}${sub.kind}`;
  const m = tfMinutes(tf);
  if (m === 1440) return 'D';
  if (m === 10080) return 'W';
  if (m === 43200) return 'M';
  return String(m);
}

const KIND: Record<string, string> = { XAU: 'commodity', XAG: 'commodity', OIL: 'commodity', BTC: 'crypto', ETH: 'crypto' };

// The account list arrives over the WebSocket a moment after start; wait for it (max 15 s).
async function waitFor(accountId: () => string): Promise<string> {
  for (let i = 0; i < 150 && !accountId(); i++) await new Promise((r) => setTimeout(r, 100));
  return accountId();
}

// Last good bars per account|ticker|tf: a transient engine failure returns these
// instantly instead of a silent blank chart, while the retry loop keeps trying
// on the next Vela request. In-flight dedupe stops 2 cells + seed racing 3 calls.
const barsCache = new Map<string, OHLCV[]>();
const barsInFlight = new Map<string, Promise<OHLCV[]>>();

export function createEngineProvider(accountId: () => string): DataProvider {
  return {
    info: () => ({ name: 'MT5', description: 'MetaTrader 5 via the local engine' }) as any,

    async getBars(ticker, timeframe, range) {
      const acc = await waitFor(accountId);
      if (!acc) return [];
      const cacheKey = `${acc}|${ticker}|${engineTf(timeframe)}|${range.limit ?? 1500}|${range.from ?? ''}|${range.to ?? ''}`;
      const flying = barsInFlight.get(cacheKey);
      if (flying) return flying;
      const params = new URLSearchParams({ account_id: acc, symbol: ticker, timeframe: engineTf(timeframe), limit: String(range.limit ?? 1500) });
      if (range.from != null) params.set('from', String(range.from));
      if (range.to != null) params.set('to', String(range.to));
      // Retry transient failures with backoff, each attempt time-boxed (20s) so a
      // saturated pipe can never hang the chart forever; then serve last good
      // bars if we have them, else throw so Vela shows an honest error state.
      const run = (async (): Promise<OHLCV[]> => {
        let lastErr: unknown = null;
        for (const waitMs of [0, 1000, 2000, 4000, 8000, 15000]) {
          if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
          try {
            const rows = await api<OHLCV[]>(`/bars?${params}`, { timeoutMs: 20_000 });
            rows.sort((a, b) => a.time - b.time);
            const clean = rows.filter((b, i) => i === 0 || b.time !== rows[i - 1].time);
            if (clean.length) barsCache.set(cacheKey, clean);
            return clean;
          } catch (e) {
            lastErr = e;
            if (!isTransientBarsError(e)) throw e;
          }
        }
        const cached = barsCache.get(cacheKey);
        if (cached?.length) return cached;
        throw lastErr;
      })();
      barsInFlight.set(cacheKey, run);
      try { return await run; } finally { barsInFlight.delete(cacheKey); }
    },

    async listSymbols(): Promise<SymbolDescriptor[]> {
      const acc = await waitFor(accountId);
      if (!acc) return [];
      const syms = await contract.symbols(acc);
      return syms.map((s) => ({
        ticker: s, description: s,
        type: KIND[Object.keys(KIND).find((k) => s.toUpperCase().includes(k)) ?? ''] ?? 'forex',
      }));
    },

    async getSymbolInfo(ticker) {
      return { ticker, timezone: 'Etc/UTC', session: '24x7', type: /BTC|ETH/.test(ticker) ? 'crypto' : 'forex' } as any;
    },

    subscribe(ticker, timeframe, onBar) {
      const acc = accountId();
      const sub = subMinute(timeframe);
      const minutes = tfMinutes(timeframe);
      let bar: OHLCV | null = null;
      let lastTick = '';
      let alive = true;
      let lastTickAt = Date.now();
      // Seed the forming candle from history (time-boxed, retried by watchdog).
      let seedFails = 0;
      const seed = () => api<OHLCV[]>(`/bars?${new URLSearchParams({ account_id: acc, symbol: ticker, timeframe: engineTf(timeframe), limit: '2' })}`, { timeoutMs: 15_000 })
        .then((rows) => { const list = asArray<OHLCV>(rows);
          if (!list) throw new Error('bars answer was not a list');
          seedFails = 0;
          if (alive && list.length) { bar = { ...list[list.length - 1] }; onBar(bar); } })
        .catch((e) => { // watchdog reseeds; say so once instead of a silently unseeded candle
          if (++seedFails === 1) warn(`Chart seed for ${ticker} could not be loaded (${e.message}) — the forming candle builds from ticks until the retry lands.`,
            'warn', { source: 'Chart', key: `seed:${acc}:${ticker}` });
        });
      void seed();
      watch(acc, ticker, true, true); // visible chart: tick priority over watchlist
      // Watchdog: no tick for 20s (pipe stall, worker restart) -> re-watch + reseed
      // so the chart recovers itself instead of hanging blank (2026-12-22 night).
      const watchdog = setInterval(() => {
        if (!alive || Date.now() - lastTickAt < 20_000) return;
        lastTickAt = Date.now();
        watch(acc, ticker, true, true);
        void seed();
      }, 10_000);
      const off = onEvent((e) => {
        if (e.type !== 'tick' || e.account_id !== acc || e.symbol !== ticker) return;
        const price: number = e.bid;
        const sig = `${e.time_ms}|${e.bid}`;
        if (sig === lastTick) return; // the engine polls; count each tick once (tick charts depend on it)
        lastTick = sig;
        lastTickAt = Date.now();
        if (sub?.kind === 'T') {
          if (!bar || (bar.volume ?? 0) >= sub.n) {
            const t = bar && e.time_ms <= bar.time ? bar.time + 1 : e.time_ms;
            bar = { time: t, open: price, high: price, low: price, close: price, volume: 1 };
          } else {
            bar = { ...bar, high: Math.max(bar.high, price), low: Math.min(bar.low, price), close: price, volume: (bar.volume ?? 0) + 1 };
          }
          onBar(bar);
          return;
        }
        const t = sub ? e.time_ms - (e.time_ms % (sub.n * 1000)) : bucketStart(e.time_ms, minutes);
        if (!bar || t > bar.time) {
          bar = { time: t, open: price, high: price, low: price, close: price, volume: 1 };
        } else if (t === bar.time) {
          bar = { ...bar, high: Math.max(bar.high, price), low: Math.min(bar.low, price), close: price, volume: (bar.volume ?? 0) + 1 };
        } else {
          return; // a late tick for an older bar: ignore
        }
        onBar(bar);
      });
      return () => { alive = false; clearInterval(watchdog); off(); watch(acc, ticker, false, true); };
    },
  };
}

export function activeAccount(): string {
  return getState().activeAccount;
}
