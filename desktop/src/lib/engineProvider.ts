// A Vela DataProvider over the local engine: history from /bars (MT5 copy_rates or the simulator),
// live candles built from engine tick events (bid price, like MT5's own charts).
import type { DataProvider, OHLCV, SymbolDescriptor } from '@luxalgo/vela';
import { api, contract, onEvent, watch } from './api';
import { getState, resolveWarn, warn } from './store';
import { asArray } from './payload';
import { isTransientBarsError } from './barsRetry';
import {
  BARS_BACKOFF_MS, BARS_CACHE_KEY, attemptBudget, barsCacheKey, isEmptyBars,
  liveEdgeStalled, parseBarsCache, planBarsFetch, putBarsCache, refreshAdvanced,
  type BarsCacheStore, type CachedSeries,
} from './barsGuard';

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

// Last-good bars per account|ticker|tf, persisted: a renderer restart or a
// stalled MT5 pipe paints these INSTANTLY while a refresh runs behind — the
// chart is never blank loading dots again (Boss 2026-12-24). Cold loads are
// deadline-bound (barsGuard) and end in an honest error, never infinite dots.
let cacheStore: BarsCacheStore | null = null;
function loadCacheStore(): BarsCacheStore {
  if (!cacheStore) {
    try { cacheStore = parseBarsCache(localStorage.getItem(BARS_CACHE_KEY)); }
    catch { cacheStore = {}; }
  }
  return cacheStore;
}
function saveCache(key: string, bars: OHLCV[]) {
  cacheStore = putBarsCache(loadCacheStore(), key, bars, Date.now());
  try { localStorage.setItem(BARS_CACHE_KEY, JSON.stringify(cacheStore)); }
  catch { /* storage full: memory cache still serves this session */ }
}
const barsInFlight = new Map<string, Promise<OHLCV[]>>();
// Full last fetch per series (persisted cache keeps only the newest 500):
// a refresh-reseed must repaint the full history, never truncate to 500.
const fullBars = new Map<string, OHLCV[]>();

function barsEvent(state: 'loading' | 'ok' | 'error', ticker: string, timeframe: string, detail = '') {
  try {
    window.dispatchEvent(new CustomEvent('tt:chart-bars', { detail: { state, ticker, timeframe, detail } }));
  } catch { /* non-DOM test env */ }
}

async function fetchBars(params: URLSearchParams, ticker: string): Promise<OHLCV[]> {
  const startedAt = Date.now();
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < BARS_BACKOFF_MS.length; attempt++) {
    const budget = attemptBudget(startedAt, Date.now(), attempt);
    if (budget <= 0) break;
    if (BARS_BACKOFF_MS[attempt]) await new Promise((r) => setTimeout(r, BARS_BACKOFF_MS[attempt]));
    try {
      const rows = await api<OHLCV[]>(`/bars?${params}`, { timeoutMs: budget });
      if (isEmptyBars(rows)) throw new Error(`bars for ${ticker} came back empty (worker not seeded yet)`);
      rows.sort((a, b) => a.time - b.time);
      return rows.filter((b, i) => i === 0 || b.time !== rows[i - 1].time);
    } catch (e) {
      lastErr = e;
      if (!isTransientBarsError(e) && !String((e as Error)?.message || '').includes('came back empty')) throw e;
    }
  }
  throw lastErr ?? new Error(`bars for ${ticker} timed out`);
}

export function createEngineProvider(accountId: () => string): DataProvider {
  return {
    info: () => ({ name: 'MT5', displayName: 'MetaTrader 5 via the local engine',
      capabilities: { enumerate: true, stream: true, symbolInfo: true } }),

    async getBars(ticker, timeframe, range) {
      // Instant paint first: if the account list has not arrived yet, the
      // remembered account's persisted bars still paint NOW (refresh behind
      // confirms); only a cold series waits for the account + network.
      const etf0 = engineTf(timeframe);
      const remembered = accountId() || (() => { try { return localStorage.getItem('tt.account') || ''; } catch { return ''; } })();
      const isRange0 = range.from != null || range.to != null;
      if (remembered && !isRange0) {
        const k0 = barsCacheKey(remembered, ticker, etf0);
        const c0 = loadCacheStore()[k0];
        if (c0?.bars.length && !accountId()) {
          barsEvent('ok', ticker, timeframe);
          // refresh behind once the real account lands (fire-and-forget)
          void waitFor(accountId).then((real) => {
            if (real) window.dispatchEvent(new CustomEvent('tt:bars-refreshed', { detail: { ticker, timeframe } }));
          }).catch(() => { /* chip/watchdog own failures */ });
          return (fullBars.get(k0) ?? c0.bars) as OHLCV[];
        }
      }
      const acc = await waitFor(accountId);
      if (!acc) {
        warn(`Chart bars for ${ticker} could not load: no account is connected yet. The chart will load when an account connects; use Retry on the chart if it stays blank.`,
          'warn', { source: 'Chart', key: `bars-noacc:${ticker}` });
        barsEvent('error', ticker, timeframe, 'no account connected');
        throw new Error('no account connected');
      }
      const etf = engineTf(timeframe);
      const key = barsCacheKey(acc, ticker, etf);
      const isRange = range.from != null || range.to != null;
      const cached: CachedSeries | undefined = loadCacheStore()[key];
      const plan = planBarsFetch(cached, Date.now(), isRange);
      const params = new URLSearchParams({ account_id: acc, symbol: ticker, timeframe: etf, limit: String(range.limit ?? 1500) });
      if (range.from != null) params.set('from', String(range.from));
      if (range.to != null) params.set('to', String(range.to));

      const refresh = (): Promise<OHLCV[]> => {
        // dedupe identical requests only: a range/limit variant must never
        // join (and receive) another window's bars
        const flightKey = params.toString();
        const flying = barsInFlight.get(flightKey);
        if (flying) return flying;
        const run = fetchBars(params, ticker).then((clean) => {
          if (!isRange) {
            const advanced = refreshAdvanced(cached?.bars ?? [], clean);
            fullBars.set(key, clean);
            saveCache(key, clean);
            if (advanced && plan.kind === 'serve-cache') {
              try {
                window.dispatchEvent(new CustomEvent('tt:bars-refreshed', { detail: { ticker, timeframe } }));
              } catch { /* non-DOM */ }
            }
          }
          resolveWarn(`bars-refresh:${key}`); resolveWarn(`bars-load:${key}`);
          barsEvent('ok', ticker, timeframe);
          return clean;
        });
        barsInFlight.set(flightKey, run);
        const clearFlying = () => barsInFlight.delete(flightKey);
        run.then(clearFlying, clearFlying); // callers own the error (warn/chip); this only clears dedupe
        return run;
      };

      if (plan.kind === 'serve-cache') {
        // Paint last-good bars NOW; refresh behind. A failed refresh keeps the
        // painted bars and lands in the warnings centre, never a blank chart.
        if (plan.refreshBehind) {
          refresh().catch((e) => warn(
            `Chart bars for ${ticker} ${timeframe} could not refresh (${(e as Error).message}) — showing last good bars while the watchdog retries.`,
            'warn', { source: 'Chart', key: `bars-refresh:${key}` }));
        }
        barsEvent('ok', ticker, timeframe);
        return (fullBars.get(key) ?? cached!.bars) as OHLCV[];
      }
      barsEvent('loading', ticker, timeframe);
      try {
        return await refresh();
      } catch (e) {
        barsEvent('error', ticker, timeframe, (e as Error).message);
        warn(`Chart bars for ${ticker} ${timeframe} failed to load (${(e as Error).message}). Use Retry on the chart; the watchdog also retries automatically.`,
          'warn', { source: 'Chart', key: `bars-load:${key}` });
        throw e;
      }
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
      return { ticker, timezone: 'Etc/UTC', session: '24x7', type: /BTC|ETH/.test(ticker) ? 'crypto' : 'forex' };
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
      const seed = () => {
        // paint the cached forming bar instantly, then confirm from the engine
        const cachedSeed = loadCacheStore()[barsCacheKey(acc, ticker, engineTf(timeframe))]?.bars;
        if (alive && cachedSeed?.length && !bar) { bar = { ...cachedSeed[cachedSeed.length - 1] }; onBar(bar); }
        return api<OHLCV[]>(`/bars?${new URLSearchParams({ account_id: acc, symbol: ticker, timeframe: engineTf(timeframe), limit: '2' })}`, { timeoutMs: 10_000 })
        .then((rows) => { const list = asArray<OHLCV>(rows);
          if (!list) throw new Error('bars answer was not a list');
          seedFails = 0;
          if (alive && list.length) { bar = { ...list[list.length - 1] }; onBar(bar); } })
        .catch((e) => { // watchdog reseeds; say so once instead of a silently unseeded candle
          if (++seedFails === 1) warn(`Chart seed for ${ticker} could not be loaded (${e.message}) — the forming candle builds from ticks until the retry lands.`,
            'warn', { source: 'Chart', key: `seed:${acc}:${ticker}` });
        });
      };
      void seed();
      watch(acc, ticker, true, true); // visible chart: tick priority over watchlist
      // Watchdog: no tick for 20s (pipe stall, worker restart) -> re-watch + reseed
      // so the chart recovers itself instead of hanging blank (2026-12-22 night).
      let lastStallFixAt = 0;
      const watchdog = setInterval(() => {
        if (!alive) return;
        const now = Date.now();
        // Live-edge stall: ticks flowing but bar not advancing (BTCUSD 1m
        // freeze) — full history reseed + re-watch, throttled, never silent.
        if (liveEdgeStalled({ now, barTime: bar?.time ?? null, lastTickAt, tfMs: minutes * 60_000 })
            && now - lastStallFixAt > 60_000) {
          lastStallFixAt = now;
          watch(acc, ticker, true, true);
          void seed();
          try { window.dispatchEvent(new CustomEvent('tt:bars-refreshed', { detail: { ticker, timeframe } })); } catch { /* non-DOM */ }
          return;
        }
        if (now - lastTickAt < 20_000) return;
        lastTickAt = now;
        watch(acc, ticker, true, true);
        void seed();
      }, 10_000);
      const off = onEvent((e) => {
        if (e.type !== 'tick' || e.account_id !== acc) return;
        const tickSym = String(e.symbol || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
        const wantSym = ticker.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
        if (tickSym !== wantSym && !tickSym.startsWith(wantSym)) return;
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
