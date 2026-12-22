// Data manager: the local market-data store (one-minute bars and ticks per broker and symbol), its
// backfill from the broker, data-quality report (gaps, spikes, invalid bars: reported, never fixed)
// and retention settings.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useApp, toast } from '../lib/store';
import { fmtAgo, sortGaps } from '../lib/repaintCheck';
import './research.css';

const fmtT = (t?: number | null) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '—');
const fmtN = (n?: number | null) => (n == null ? '—' : n.toLocaleString());
const fmtMB = (b: number) => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);

interface Series { source: string; symbol: string; m1_bars: number; m1_from: number | null; m1_to: number | null; ticks: number; ticks_from: number | null; ticks_to: number | null; quotes_with_ask: number }
interface Settings { ticks_days: number; m1_days: number; use_for_backtests: boolean; record_live_quotes: boolean }

export function DataManager() {
  const acc = useApp((s) => s.activeAccount);
  const active = useApp((s) => s.activeSymbol);
  const [status, setStatus] = useState<{ series: Series[]; settings: Settings; job: any; file_bytes: number } | null>(null);
  const [sym, setSym] = useState(active);
  const [days, setDays] = useState(90);
  const [tickDays, setTickDays] = useState(0);
  const [qDays, setQDays] = useState(30);
  const [quality, setQuality] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState<Settings | null>(null);
  useEffect(() => setSym(active), [active]);

  const load = useCallback(async () => {
    try { const s = await api<any>('/data/status'); setStatus(s); setForm((f) => f ?? s.settings); } catch { /* engine starting */ }
  }, []);
  const running = status?.job?.state === 'running';
  useEffect(() => { void load(); const t = setInterval(load, running ? 1500 : 10_000); return () => clearInterval(t); }, [load, running]);

  const backfill = async () => {
    try {
      await api('/data/backfill', { json: { account_id: acc, symbol: sym, timeframe: '1', days, ticks_days: tickDays } });
      toast(`Backfilling ${sym}: ${days} days of one-minute bars${tickDays ? ` and ${tickDays} days of ticks` : ''}`, 'info');
      void load();
    } catch (e) { toast(`Backfill: ${(e as Error).message}`, 'bad'); }
  };
  const check = async () => {
    setBusy(true); setQuality(null);
    try { setQuality(await api(`/data/quality?${new URLSearchParams({ account_id: acc, symbol: sym, days: String(qDays) })}`)); }
    catch (e) { toast(`Quality check: ${(e as Error).message}`, 'bad'); } finally { setBusy(false); }
  };
  const save = async () => {
    if (!form) return;
    try { const r = await api<any>('/data/settings', { method: 'PUT', json: form }); toast(`Saved. Removed ${fmtN(r.pruned.ticks)} old ticks, ${fmtN(r.pruned.m1)} old bars.`, 'good'); void load(); }
    catch (e) { toast(`Settings: ${(e as Error).message}`, 'bad'); }
  };
  const job = status?.job;
  const pct = job && job.state === 'running' && job.from ? Math.min(100, Math.max(0, ((job.started - job.reached) / (job.started - job.from)) * 100)) : job?.state === 'done' ? 100 : 0;
  const s = quality?.summary;

  return (
    <div className="data-manager">
      <section>
        <h4>Backfill from the broker</h4>
        <div className="panel-bar wrap">
          <input value={sym} onChange={(e) => setSym(e.target.value.toUpperCase())} style={{ width: 90 }} aria-label="Symbol" />
          <label className="inline">Days of M1 <input type="number" min={1} max={3650} value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ width: 64 }} /></label>
          <label className="inline">Days of ticks <input type="number" min={0} max={60} value={tickDays} onChange={(e) => setTickDays(Number(e.target.value))} style={{ width: 52 }} /></label>
          <button className="primary" disabled={!acc || running} onClick={backfill}>{running ? 'Backfilling…' : 'Backfill'}</button>
        </div>
        {job && (
          <div className="muted">
            {job.symbol}: {job.state}{job.state === 'running' ? ` · back to ${fmtT(job.reached)}` : ''} · {fmtN(job.bars)} bars{job.ticks ? ` · ${fmtN(job.ticks)} ticks` : ''}
            {job.note ? ` · ${job.note}` : ''}{job.error ? ` · ${job.error}` : ''}
            <div className="progress"><div style={{ width: `${pct}%` }} /></div>
          </div>
        )}
        <div className="muted">Pages backwards in broker-sized pages and skips time already stored. MT5 only hands out what "Max bars in chart" allows (Tools › Options › Charts); the store keeps everything it fetched, so history grows past that cap over time.</div>
      </section>

      <section>
        <h4>Stored series {status ? `· ${fmtMB(status.file_bytes)}` : ''}</h4>
        {status?.series?.length ? (
          <table>
            <thead><tr><th>Source</th><th>Symbol</th><th>M1 bars</th><th>From</th><th>To</th><th>Ticks</th><th>With ask</th><th>Ticks to</th></tr></thead>
            <tbody>{status.series.map((r) => (
              <tr key={r.source + r.symbol} className={r.symbol === sym ? 'on' : ''} onClick={() => setSym(r.symbol)}>
                <td>{r.source}</td><td>{r.symbol}</td><td>{fmtN(r.m1_bars)}</td><td>{fmtT(r.m1_from)}</td><td>{fmtAgo(r.m1_to)}</td>
                <td>{fmtN(r.ticks)}</td><td>{fmtN(r.quotes_with_ask)}</td><td>{fmtAgo(r.ticks_to)}</td>
              </tr>
            ))}</tbody>
          </table>
        ) : <div className="muted">Nothing stored yet. Backfill a symbol, or open a chart: its live quotes are kept for spread history.</div>}
      </section>

      <section>
        <h4>Data quality</h4>
        <div className="panel-bar wrap">
          <span>{sym}</span>
          <label className="inline">Last <input type="number" min={1} max={3650} value={qDays} onChange={(e) => setQDays(Number(e.target.value))} style={{ width: 56 }} /> days</label>
          <button disabled={!acc || busy} onClick={check}>{busy ? 'Checking…' : 'Check quality'}</button>
        </div>
        {quality && (
          <>
            <div className="metric-grid">
              <div><span>Bars</span><b>{fmtN(quality.bars)}</b></div>
              <div><span>Unexpected gaps</span><b className={s.unexpected_gaps ? 'bad' : 'good'}>{s.unexpected_gaps}</b></div>
              <div><span>Weekend / daily breaks</span><b>{s.gaps - s.unexpected_gaps}</b></div>
              <div><span>Missing minutes</span><b>{fmtN(s.missing_minutes)}</b></div>
              <div><span>Spikes</span><b className={s.spikes ? 'bad' : 'good'}>{s.spikes}</b></div>
              <div><span>Price jumps</span><b className={s.jumps ? 'bad' : 'good'}>{s.jumps}</b></div>
              <div><span>Invalid bars</span><b className={s.invalid ? 'bad' : 'good'}>{s.invalid}</b></div>
              <div><span>Ticks</span><b>{fmtN(quality.ticks?.ticks)}{quality.ticks?.median_spread != null ? ` · median spread ${quality.ticks.median_spread.toPrecision(3)}` : ''}</b></div>
            </div>
            <div className="muted">Reported only: nothing is changed. Weekend closes and the daily rollover break are expected.</div>
            <div className="qa-list"><table>
              <thead><tr><th>Kind</th><th>From</th><th>To / size</th><th>Detail</th></tr></thead>
              <tbody>
                {sortGaps(quality.gaps as any[]).slice(0, 100).map((g: any, i: number) => (
                  <tr key={`g${i}`}><td className={g.kind === 'weekend' || g.kind === 'daily break' ? '' : 'bad'}>{g.kind}</td><td>{fmtT(g.from)}</td><td>{fmtT(g.to)}</td><td>{fmtN(g.missing_minutes)} minutes missing</td></tr>
                ))}
                {(quality.spikes as any[]).slice(0, 100).map((x: any, i: number) => (
                  <tr key={`s${i}`}><td className="bad">{x.kind}</td><td>{fmtT(x.time)}</td><td>{x.x_median_range}× median range</td>
                    <td>{x.prev_close != null ? `close ${x.prev_close} → open ${x.open}` : `O ${x.open} H ${x.high} L ${x.low} C ${x.close}`}</td></tr>
                ))}
                {(quality.invalid as any[]).slice(0, 50).map((x: any, i: number) => (
                  <tr key={`i${i}`}><td className="bad">invalid</td><td>{fmtT(x.time)}</td><td>—</td><td>{x.why}</td></tr>
                ))}
              </tbody>
            </table></div>
          </>
        )}
      </section>

      {form && (
        <section>
          <h4>Retention and use</h4>
          <div className="panel-bar wrap">
            <label className="inline">Keep ticks <input type="number" min={1} max={3650} value={form.ticks_days} onChange={(e) => setForm({ ...form, ticks_days: Number(e.target.value) })} style={{ width: 60 }} /> days</label>
            <label className="inline">Keep M1 <input type="number" min={0} max={36500} value={form.m1_days} onChange={(e) => setForm({ ...form, m1_days: Number(e.target.value) })} style={{ width: 64 }} /> days (0 = for ever)</label>
            <label className="inline"><input type="checkbox" checked={form.use_for_backtests} onChange={(e) => setForm({ ...form, use_for_backtests: e.target.checked })} /> Backtests read the store</label>
            <label className="inline"><input type="checkbox" checked={form.record_live_quotes} onChange={(e) => setForm({ ...form, record_live_quotes: e.target.checked })} /> Keep live quotes</label>
            <button onClick={save}>Save</button>
          </div>
        </section>
      )}
    </div>
  );
}
