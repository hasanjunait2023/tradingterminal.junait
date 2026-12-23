// Market context panels: screener, economic calendar, news and currency strength heatmap.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { useApp, toast } from '../lib/store';
import { setChartSymbol } from '../lib/chartBridge';
import { TF_LABEL } from './alertForm';

const rating = (v: number | null | undefined) => (v == null ? '—' : v > 0.5 ? 'Strong buy' : v > 0.1 ? 'Buy' : v >= -0.1 ? 'Neutral' : v >= -0.5 ? 'Sell' : 'Strong sell');
const ratingTone = (v: number | null | undefined) => (v == null ? '' : v > 0.1 ? 'good' : v < -0.1 ? 'bad' : 'muted');
const DEFAULT_UNIVERSE = 'XAUUSD,XAGUSD,USOIL,EURUSD,GBPUSD,USDJPY,AUDUSD,USDCAD,USDCHF,NZDUSD,EURJPY,GBPJPY,BTCUSD,ETHUSD';

export function Screener() {
  const acc = useApp((s) => s.activeAccount);
  const [universe, setUniverse] = useState(() => localStorage.getItem('tt.scr.u') || DEFAULT_UNIVERSE);
  const [tf, setTf] = useState('60');
  const [cond, setCond] = useState(() => localStorage.getItem('tt.scr.c') || '');
  // higher-timeframe trend filter (multi-timeframe condition, engine mtf.py: closed bars only)
  const [trend, setTrend] = useState<{ tf: string; len: number; dir: string }>(() => { try { return JSON.parse(localStorage.getItem('tt.scr.t') || '') || { tf: '', len: 50, dir: 'rising' }; } catch { return { tf: '', len: 50, dir: 'rising' }; } });
  useEffect(() => { localStorage.setItem('tt.scr.t', JSON.stringify(trend)); }, [trend]);
  const [rows, setRows] = useState<any[]>([]);
  const [sort, setSort] = useState<[string, number]>(['change_pct', -1]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { localStorage.setItem('tt.scr.u', universe); localStorage.setItem('tt.scr.c', cond); }, [universe, cond]);

  const run = async () => {
    if (!acc) return;
    let condition: any = null;
    if (cond.trim()) { try { condition = JSON.parse(cond); } catch (e) { toast(`Condition JSON: ${(e as Error).message}`, 'bad'); return; } }
    if (trend.tf) {
      const t = { left: { ind: 'ema', len: Number(trend.len) || 50, tf: trend.tf }, op: trend.dir };
      condition = condition ? { all: [t, condition] } : t;
    }
    setBusy(true);
    try { setRows(await api('/screener', { json: { account_id: acc, symbols: universe.split(',').map((s) => s.trim()).filter(Boolean), timeframe: tf, condition } })); }
    catch (e) { toast(`Screener: ${(e as Error).message}`, 'bad'); } finally { setBusy(false); }
  };
  useEffect(() => { run(); }, [acc, tf, trend.tf, trend.dir]);
  const filtered = !!cond || !!trend.tf;
  const sorted = useMemo(() => [...rows].sort((a, b) => ((a[sort[0]] ?? -1e18) > (b[sort[0]] ?? -1e18) ? 1 : -1) * sort[1]), [rows, sort]);
  const th = (k: string, label: string) => <th className="clickable" onClick={() => setSort([k, sort[0] === k ? -sort[1] : -1])}>{label}{sort[0] === k ? (sort[1] > 0 ? ' ▲' : ' ▼') : ''}</th>;

  return (
    <div className="table-panel">
      <div className="panel-bar wrap">
        <input value={universe} onChange={(e) => setUniverse(e.target.value.toUpperCase())} style={{ flex: 2, minWidth: 200 }} title="Symbols, comma separated" />
        <select value={tf} onChange={(e) => setTf(e.target.value)}>{['15', '60', '240', '1D'].map((t) => <option key={t}>{t}</option>)}</select>
        <input value={cond} onChange={(e) => setCond(e.target.value)} placeholder='optional condition, e.g. {"left":{"ind":"rsi","len":14},"op":"<","right":30}' style={{ flex: 3, minWidth: 200 }} />
        <select value={trend.tf} aria-label="Higher-timeframe trend" title="Higher-timeframe trend filter (closed bars only)" onChange={(e) => setTrend({ ...trend, tf: e.target.value })}>
          <option value="">No HTF trend</option>{['15', '60', '240', 'D'].map((t) => <option key={t} value={t}>{TF_LABEL[t]} trend</option>)}
        </select>
        {trend.tf && <><input value={trend.len} aria-label="Trend EMA length" style={{ width: 52 }} onChange={(e) => setTrend({ ...trend, len: Number(e.target.value) || 0 })} title="EMA length" />
          <select value={trend.dir} aria-label="Trend direction" onChange={(e) => setTrend({ ...trend, dir: e.target.value })}><option value="rising">EMA rising</option><option value="falling">EMA falling</option></select></>}
        <button className="primary" disabled={busy} onClick={run}>{busy ? 'Scanning…' : 'Scan'}</button>
      </div>
      <table>
        <thead><tr>{th('symbol', 'Symbol')}{th('last', 'Last')}{th('change_pct', 'Chg %')}{th('atr_pct', 'ATR %')}{th('rsi', 'RSI')}{th('rating', 'Rating')}{filtered && th('match', 'Match')}</tr></thead>
        <tbody>{sorted.map((r) => (
          <tr key={r.symbol} className="clickable" onClick={() => setChartSymbol(r.symbol)}>
            <td>{r.symbol}</td>
            {r.error ? <td colSpan={5} className="bad">{r.error}</td> : <>
              <td>{r.last}</td><td className={r.change_pct >= 0 ? 'good' : 'bad'}>{r.change_pct?.toFixed(2)}</td><td>{r.atr_pct ?? '—'}</td><td>{r.rsi ?? '—'}</td>
              <td className={ratingTone(r.rating)}>{rating(r.rating)}</td>{filtered && <td>{r.match ? '✓' : ''}</td>}</>}
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

export function Calendar() {
  const [rows, setRows] = useState<any[]>([]);
  const [impact, setImpact] = useState('High,Medium');
  const [cur, setCur] = useState('');
  const [now, setNow] = useState(Date.now());
  const [err, setErr] = useState('');
  const load = (force = false) => api<any[]>(`/calendar${force ? '?force=true' : ''}`).then((r) => { setRows(r); setErr(r.length ? '' : 'No calendar data (the PC may be offline, or the feed is unreachable).'); }).catch((e) => setErr(e.message));
  useEffect(() => { load(); const t = setInterval(() => setNow(Date.now()), 30_000); const r = setInterval(() => load(), 600_000); return () => { clearInterval(t); clearInterval(r); }; }, []);
  const shown = rows.filter((e) => impact.split(',').includes(e.impact) && (!cur || e.currency === cur));
  const left = (t: number) => { const m = Math.round((t - now) / 60_000); return m < 0 ? '' : m < 60 ? `in ${m}m` : m < 1440 ? `in ${Math.floor(m / 60)}h ${m % 60}m` : ''; };
  return (
    <div className="table-panel">
      <div className="panel-bar wrap">
        <select value={impact} onChange={(e) => setImpact(e.target.value)}><option value="High">High</option><option value="High,Medium">High + Medium</option><option value="High,Medium,Low,Holiday">All</option></select>
        <select value={cur} onChange={(e) => setCur(e.target.value)}><option value="">All currencies</option>{['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'NZD', 'CAD', 'CHF', 'CNY'].map((c) => <option key={c}>{c}</option>)}</select>
        <span className="muted">ForexFactory weekly feed · high impact also locks prop accounts with a news rule</span>
        <button onClick={() => load(true)}>Refresh</button>
      </div>
      {err && <div className="placeholder">{err}</div>}
      <table>
        <thead><tr><th>Time</th><th>Cur</th><th>Impact</th><th>Event</th><th>Actual</th><th>Forecast</th><th>Previous</th></tr></thead>
        <tbody>{shown.map((e, i) => (
          <tr key={i} className={e.time_ms < now - 3_600_000 ? 'pending' : ''}>
            <td>{new Date(e.time_ms).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })} <span className="warn">{left(e.time_ms)}</span></td>
            <td>{e.currency}</td><td className={e.impact === 'High' ? 'bad' : e.impact === 'Medium' ? 'warn' : 'muted'}>{e.impact}</td>
            <td style={{ textAlign: 'left' }}>{e.title}</td><td>{e.actual || ''}</td><td>{e.forecast || ''}</td><td>{e.previous || ''}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}

export function News() {
  const [items, setItems] = useState<any[]>([]);
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  const load = (force = false) => api<any[]>(`/news${force ? '?force=true' : ''}`).then((r) => { setItems(r); setErr(r.length ? '' : 'No headlines (the PC may be offline, or the feeds are unreachable).'); }).catch((e) => setErr(e.message));
  useEffect(() => { load(); const t = setInterval(() => load(), 300_000); return () => clearInterval(t); }, []);
  const shown = items.filter((n) => !q || (n.title + n.summary).toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="table-panel">
      <div className="panel-bar"><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter (gold, fed, ecb…)" /><button onClick={() => load(true)}>Refresh</button></div>
      {err && <div className="placeholder">{err}</div>}
      <div className="news">{shown.map((n, i) => (
        <a key={i} className="news-item" href={n.link} target="_blank" rel="noreferrer">
          <span className="muted">{n.time_ms ? new Date(n.time_ms).toLocaleString([], { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' }) : ''} · {n.source}</span>
          <b>{n.title}</b>{n.summary && <span className="muted">{n.summary}</span>}
        </a>
      ))}</div>
    </div>
  );
}

export function Strength() {
  const acc = useApp((s) => s.activeAccount);
  const [tf, setTf] = useState('1D');
  const [data, setData] = useState<{ pairs: Record<string, number>; currencies: Record<string, number> } | null>(null);
  const load = () => { if (acc) api(`/strength/${encodeURIComponent(acc)}?timeframe=${tf}`).then(setData).catch(() => {}); };
  useEffect(() => { load(); const t = setInterval(load, 60_000); return () => clearInterval(t); }, [acc, tf]);
  const cur = Object.entries(data?.currencies ?? {}).sort((a, b) => b[1] - a[1]);
  const max = Math.max(0.01, ...cur.map(([, v]) => Math.abs(v)));
  const pairs = Object.entries(data?.pairs ?? {});
  const pmax = Math.max(0.01, ...pairs.map(([, v]) => Math.abs(v)));
  return (
    <div className="table-panel">
      <div className="panel-bar"><b>Currency strength</b><select value={tf} onChange={(e) => setTf(e.target.value)}>{['60', '240', '1D', '1W'].map((t) => <option key={t}>{t}</option>)}</select></div>
      <div className="strength">{cur.map(([c, v]) => (
        <div key={c} className="s-row"><span>{c}</span><div className="s-bar"><div className={v >= 0 ? 'pos' : 'neg'} style={{ width: `${(Math.abs(v) / max) * 50}%`, [v >= 0 ? 'left' : 'right']: '50%' } as any} /></div><span className={v >= 0 ? 'good' : 'bad'}>{v.toFixed(2)}%</span></div>
      ))}</div>
      <div className="heat">{pairs.map(([p, v]) => (
        <div key={p} className="heat-cell clickable" onClick={() => setChartSymbol(p)} style={{ background: v >= 0 ? `rgba(8,153,129,${0.15 + (0.75 * v) / pmax})` : `rgba(242,54,69,${0.15 + (0.75 * -v) / pmax})` }}>
          <b>{p}</b><span>{v.toFixed(2)}%</span>
        </div>
      ))}</div>
    </div>
  );
}

// Crypto derivatives (Binance USD-M public data): funding, basis, open interest, positioning.
const usd = (v: number | null | undefined) => (v == null ? '—' : v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${v.toFixed(0)}`);
const pct = (v: number | null | undefined, d = 2) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`);

function Spark({ pts }: { pts: number[][] }) {
  if (!pts || pts.length < 2) return null;
  const vs = pts.map((p) => p[1]);
  const lo = Math.min(...vs), hi = Math.max(...vs), w = 70, h = 18;
  const d = vs.map((v, i) => `${i ? 'L' : 'M'}${((i / (vs.length - 1)) * w).toFixed(1)},${(h - ((v - lo) / (hi - lo || 1)) * h).toFixed(1)}`).join('');
  return <svg width={w} height={h} className="spark"><path d={d} fill="none" stroke={vs[vs.length - 1] >= vs[0] ? 'var(--good)' : 'var(--bad)'} strokeWidth="1.3" /></svg>;
}

export function CryptoDerivs() {
  const [symbols, setSymbols] = useState(() => localStorage.getItem('tt.derivs.s') || 'BTCUSDT,ETHUSDT,SOLUSDT,XRPUSDT,BNBUSDT,DOGEUSDT');
  const [period, setPeriod] = useState('1h');
  const [rows, setRows] = useState<any[]>([]);
  const [now, setNow] = useState(Date.now());
  const load = () => api<any[]>(`/crypto/derivs?${new URLSearchParams({ symbols, period })}`).then(setRows).catch((e) => toast(`Derivatives: ${e.message}`, 'bad'));
  useEffect(() => { localStorage.setItem('tt.derivs.s', symbols); load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [symbols, period]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const left = (ms: number | null) => { if (!ms) return '—'; const s = Math.max(0, Math.floor((ms - now) / 1000)); return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
  return (
    <div className="table-panel">
      <div className="panel-bar wrap">
        <input value={symbols} onChange={(e) => setSymbols(e.target.value.toUpperCase())} style={{ flex: 1, minWidth: 200 }} title="Binance USD-M symbols, comma separated" />
        <select value={period} onChange={(e) => setPeriod(e.target.value)} title="Period for open-interest change and ratios">{['5m', '15m', '1h', '4h', '1d'].map((p) => <option key={p}>{p}</option>)}</select>
        <span className="muted">Binance USD-M · free public data</span>
      </div>
      <table>
        <thead><tr><th>Symbol</th><th>Mark</th><th>24h</th><th>Premium</th><th title="last 8h funding rate; APR in brackets">Funding</th><th>Next</th><th>Open interest</th><th>OI Δ</th><th /><th title="accounts long / short">L/S</th><th title="taker buy / sell volume">Taker B/S</th><th>24h vol</th></tr></thead>
        <tbody>{rows.map((r) => r.error ? (
          <tr key={r.symbol}><td>{r.symbol}</td><td colSpan={11} className="bad">{r.error}</td></tr>
        ) : (
          <tr key={r.symbol}>
            <td>{r.symbol}</td><td>{r.mark?.toPrecision(6)}</td><td className={r.change_24h_pct >= 0 ? 'good' : 'bad'}>{pct(r.change_24h_pct)}</td>
            <td className={r.premium_pct >= 0 ? 'good' : 'bad'}>{pct(r.premium_pct, 3)}</td>
            <td className={r.funding_pct >= 0 ? 'good' : 'bad'}>{pct(r.funding_pct, 4)} <span className="muted">({pct(r.funding_apr_pct, 1)})</span></td>
            <td>{left(r.next_funding_ms)}</td><td>{usd(r.open_interest_usd)}</td>
            <td className={r.oi_change_pct >= 0 ? 'good' : 'bad'}>{pct(r.oi_change_pct, 1)}</td><td><Spark pts={r.oi_history} /></td>
            <td className={r.long_short_ratio >= 1 ? 'good' : 'bad'}>{r.long_short_ratio?.toFixed(2) ?? '—'}</td>
            <td className={r.taker_buy_sell_ratio >= 1 ? 'good' : 'bad'}>{r.taker_buy_sell_ratio?.toFixed(2) ?? '—'}</td><td>{usd(r.volume_24h_usd)}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  );
}
