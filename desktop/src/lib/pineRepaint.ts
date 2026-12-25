// Pine look-ahead / repaint check: the script runs once on the full bar set and again on N truncated
// copies (what a live chart had at those moments), in its own PineTS worker, never on the chart.
// Secondary series (request.security) are cut to what had closed by each copy's last bar, with the
// chart symbol's forming higher-timeframe bar rebuilt from the chart bars, so lookahead shows up.
import { PineWorkerEngine } from '@luxalgo/vela-pinets';
import type { BarRange, ExecutionSession, PreparedScript } from '@luxalgo/vela/plugin';
import type { TradeLike } from './repaintCheck';
import { api } from './api';
import { tfMinutes } from './engineProvider';
import { compareTrades, comparePlots, seriesAt, summarize, truncationPoints, type Bar, type Change, type PlotSeries, type RepaintReport } from './repaintCheck';
import { expandTileCalls } from './pineTileSyntax';

function engineTf(tf: string): string {
  const m = tfMinutes(tf);
  return m === 1440 ? 'D' : m === 10080 ? 'W' : m === 43200 ? 'M' : String(m);
}

interface RunOut { plots: PlotSeries; trades: TradeLike[] }

function runOnce(engine: PineWorkerEngine, prepared: PreparedScript, market: { symbol: string; timeframe: string }, bars: Bar[],
  fetchSeries: (s: string, tf: string, r: BarRange) => Promise<Bar[]>): Promise<RunOut> {
  return new Promise((resolve, reject) => {
    let session: ExecutionSession | null = null;
    let done = false;
    const finish = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); fn(); setTimeout(() => session?.stop?.(), 0); };
    const timer = setTimeout(() => finish(() => reject(new Error('the script took longer than 60 s'))), 60_000);
    const onDone = async () => {
      for (let i = 0; i < 50 && !session; i++) await new Promise((r) => setTimeout(r, 10));
      try {
        const ctx = await session?.getContext?.(['plots', 'trades']);
        finish(() => resolve({ plots: (ctx?.plots ?? {}) as PlotSeries, trades: ctx?.trades ?? [] }));
      } catch (e) { finish(() => reject(e)); }
    };
    session = engine.execute({ prepared, market, bars, mode: 'static', fetchSeries }, {
      onModel() { /* values are read from the context when the run is done */ },
      onError(e: Error) { finish(() => reject(e)); },
      onDone() { void onDone(); },
    });
  });
}

export async function pineRepaintCheck(source: string, opts: { account: string; symbol: string; timeframe: string; checks: number; bars?: number;
  onProgress?: (done: number, total: number) => void }): Promise<RepaintReport & { bars: number }> {
  const tf = opts.timeframe;
  const chartMs = tfMinutes(tf) * 60_000;
  const params = new URLSearchParams({ account_id: opts.account, symbol: opts.symbol, timeframe: engineTf(tf), limit: String(opts.bars ?? 1000) });
  const bars = (await api<Bar[]>(`/bars?${params}`)).sort((a, b) => a.time - b.time);
  if (bars.length < 150) throw new Error(`only ${bars.length} bars on this chart; the check needs at least 150`);
  const secondary = new Map<string, Promise<Bar[]>>();
  const fetchFull = (sym: string, stf: string, range: BarRange): Promise<Bar[]> => {
    const key = `${sym}|${stf}`;
    if (!secondary.has(key)) {
      const p = new URLSearchParams({ account_id: opts.account, symbol: sym.split(':').pop() || sym, timeframe: engineTf(stf), limit: String(range?.limit ?? 1500) });
      // A failed secondary series must fail the check, never read as
      // "no repaint": empty data would make both runs agree vacuously.
      secondary.set(key, api<Bar[]>(`/bars?${p}`).then((r) => {
        if (!Array.isArray(r)) throw new Error(`secondary series ${sym} ${stf} was unreadable — repaint check stopped, no verdict`);
        return r.sort((a, b) => a.time - b.time);
      }).catch((e) => { throw new Error(`secondary series ${sym} ${stf} could not be loaded (${e.message}) — repaint check stopped, no verdict`); }));
    }
    return secondary.get(key)!;
  };
  const engine = new PineWorkerEngine({ workerUrl: new URL('pine-worker.js', document.baseURI).href });
  try {
    // Same tile.* expansion as the chart run, so a tile script checks instead of failing to parse.
    const prepared = await engine.prepare(expandTileCalls(source).source, `repaint-${Date.now()}`);
    const market = { symbol: opts.symbol, timeframe: tf };
    const points = truncationPoints(bars.length, opts.checks, 100);
    const total = points.length + 1;
    const full = await runOnce(engine, prepared, market, bars, fetchFull);
    opts.onProgress?.(1, total);
    const changes: Change[] = [];
    let i = 1;
    for (const k of points) {
      const part = bars.slice(0, k);
      const last = part[part.length - 1]!.time;
      const cut = async (sym: string, stf: string, range: BarRange) => {
        const s = await fetchFull(sym, stf, range);
        const same = (sym.split(':').pop() || sym).toUpperCase() === opts.symbol.toUpperCase();
        return seriesAt(s, last, tfMinutes(stf) * 60_000, chartMs, same ? part : undefined);
      };
      const run = await runOnce(engine, prepared, market, part, cut);
      changes.push(...comparePlots(full.plots, run.plots, last), ...compareTrades(full.trades, run.trades, last - chartMs));
      opts.onProgress?.(++i, total);
    }
    return { ...summarize(changes, points.length), bars: bars.length };
  } finally {
    engine.terminate();
  }
}
