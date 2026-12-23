// Technicals: a buy/sell gauge from 11 oscillators and 15 moving averages, ratings across
// timeframes, the rating's history and pivot points from the previous day. Computed in the
// engine from the broker's own bars (no outside data).
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import { StaleNote, loadError } from './PanelState';

interface Row { name: string; value: number | null; vote: number | null; distance_pct?: number | null }
interface Group { rating: number | null; label: string; buy: number; neutral: number; sell: number; rows?: Row[] }
interface Tech {
  error?: string; summary: Group; oscillators: Group; moving_averages: Group; close: number;
  history: { time_ms: number; rating: number | null }[];
  pivots: { from_time_ms: number; levels: Record<string, Record<string, number>> } | null;
}
const TFS: [string, string][] = [['1', '1m'], ['5', '5m'], ['15', '15m'], ['30', '30m'], ['60', '1h'], ['240', '4h'], ['D', '1D'], ['W', '1W'], ['M', '1M']];
const tone = (v: number | null | undefined) => (v == null ? 'muted' : v > 0.1 ? 'good' : v < -0.1 ? 'bad' : 'muted');
const voteText = (v: number | null) => (v == null ? '—' : v > 0 ? 'Buy' : v < 0 ? 'Sell' : 'Neutral');

export function Gauge({ value, label, title, counts }: { value: number | null; label: string; title: string; counts?: Group }) {
  const v = value == null ? 0 : Math.max(-1, Math.min(1, value));
  const ang = Math.PI * (1 - (v + 1) / 2); // -1 -> left, +1 -> right
  const x = 60 + 44 * Math.cos(ang), y = 60 - 44 * Math.sin(ang);
  const arc = (a0: number, a1: number) => {
    const p = (a: number) => `${60 + 50 * Math.cos(a)} ${60 - 50 * Math.sin(a)}`;
    return `M ${p(a0)} A 50 50 0 0 1 ${p(a1)}`;
  };
  // Strong zones at full strength, plain buy/sell zones faded: the five
  // bands must read as five, not three.
  const segs = [[Math.PI, Math.PI * 0.8, 'var(--bad)', 1], [Math.PI * 0.8, Math.PI * 0.6, 'var(--bad)', 0.45], [Math.PI * 0.6, Math.PI * 0.4, 'var(--muted)', 0.7], [Math.PI * 0.4, Math.PI * 0.2, 'var(--good)', 0.45], [Math.PI * 0.2, 0, 'var(--good)', 1]] as const;
  return (
    <div className="gauge">
      <div className="gauge-title">{title}</div>
      <svg viewBox="0 0 120 70" width="180" height="105" role="img" aria-label={`${title}: ${label}`}>
        {segs.map(([a0, a1, c, o], i) => <path key={i} d={arc(a0, a1)} stroke={c} strokeWidth={i === 0 || i === 4 ? 7 : 4} fill="none" opacity={o} />)}
        <line x1="60" y1="60" x2={x} y2={y} stroke="var(--text)" strokeWidth="2.5" strokeLinecap="round" />
        <circle cx="60" cy="60" r="3.5" fill="var(--text)" />
      </svg>
      <div className={`gauge-label ${tone(value)}`}>{label}</div>
      {counts && <div className="gauge-counts"><span className="bad">Sell {counts.sell}</span><span className="muted">Neutral {counts.neutral}</span><span className="good">Buy {counts.buy}</span></div>}
    </div>
  );
}

export function Technicals() {
  const acc = useApp((s) => s.activeAccount);
  const symbol = useApp((s) => s.activeSymbol);
  const [tf, setTf] = useState(() => localStorage.getItem('tt.tech.tf') || '60');
  const [data, setData] = useState<Tech | null>(null);
  const [mtf, setMtf] = useState<{ timeframe: string; rating: number | null; label: string }[]>([]);
  const [err, setErr] = useState('');
  const [mtfErr, setMtfErr] = useState('');

  useEffect(() => { localStorage.setItem('tt.tech.tf', tf); }, [tf]);
  useEffect(() => {
    if (!acc || !symbol) return;
    let dead = false;
    const q = `account_id=${encodeURIComponent(acc)}&symbol=${encodeURIComponent(symbol)}`;
    const load = () => {
      api<Tech>(`/technicals?${q}&timeframe=${tf}`).then((d) => { if (!dead) { setData(d); setErr(d.error || ''); } }).catch((e) => !dead && setErr(e.message));
      api(`/technicals/mtf?${q}`).then((d) => { if (!dead) { setMtf(d); setMtfErr(''); } }).catch((e) => !dead && setMtfErr(loadError('The timeframe ratings', e)));
    };
    load();
    const t = setInterval(load, 30_000);
    return () => { dead = true; clearInterval(t); };
  }, [acc, symbol, tf]);

  const hist = (data?.history || []).filter((h) => h.rating != null);
  const path = hist.map((h, i) => `${i ? 'L' : 'M'} ${(i / Math.max(1, hist.length - 1)) * 300} ${30 - (h.rating as number) * 28}`).join(' ');
  const piv = data?.pivots?.levels;
  const pivRows = ['R4', 'R3', 'R2', 'R1', 'P', 'S1', 'S2', 'S3', 'S4'];
  const decimals = data ? Math.min(6, Math.max(2, (String(data.close).split('.')[1] || '').length)) : 2;

  return (
    <div className="technicals">
      <div className="panel-bar">
        <b>{symbol} technicals</b>
        <nav className="tf-tabs" aria-label="Technicals timeframe">{TFS.map(([v, l]) => <button type="button" key={v} aria-pressed={tf === v} className={tf === v ? 'on' : ''} onClick={() => setTf(v)}>{l}</button>)}</nav>
      </div>
      {err && <div className="placeholder">{err}{!data ? ' Gauges appear here once the engine can read the bars.' : ''}</div>}
      {!err && !data && <div className="placeholder">{acc ? 'Loading technicals…' : 'Pick an account to see technicals.'}</div>}
      {data && !data.error && (
        <>
          <div className="gauges">
            <Gauge title="Oscillators" value={data.oscillators.rating} label={data.oscillators.label} counts={data.oscillators} />
            <Gauge title="Summary" value={data.summary.rating} label={data.summary.label} counts={data.summary} />
            <Gauge title="Moving averages" value={data.moving_averages.rating} label={data.moving_averages.label} counts={data.moving_averages} />
          </div>
          {mtfErr && !mtf.length && <StaleNote message={`${mtfErr} The gauges above are for the selected timeframe only.`} />}
          <div className="mtf">
            {mtf.map((m) => (
              <button key={m.timeframe} className={`mtf-cell ${tone(m.rating)} ${m.timeframe === tf ? 'on' : ''}`} onClick={() => setTf(m.timeframe)}
                title={m.rating != null ? m.rating.toFixed(2) : 'no data'}>
                <span>{TFS.find((x) => x[0] === m.timeframe)?.[1]}</span><b>{m.label}</b>
              </button>
            ))}
          </div>
          {hist.length > 1 && (
            <div className="rating-hist">
              <div className="muted">Rating history ({hist.length} bars)</div>
              <svg viewBox="0 0 300 60" preserveAspectRatio="none" width="100%" height="60">
                <line x1="0" x2="300" y1="30" y2="30" stroke="var(--line)" />
                <path d={path} fill="none" stroke="var(--accent)" strokeWidth="1.5" />
              </svg>
            </div>
          )}
          <div className="tech-tables">
            <table>
              <thead><tr><th>Oscillator</th><th>Value</th><th>Action</th></tr></thead>
              <tbody>{(data.oscillators.rows ?? []).map((r) => <tr key={r.name}><td>{r.name}</td><td>{r.value?.toFixed(2) ?? '—'}</td><td className={tone(r.vote)}>{voteText(r.vote)}</td></tr>)}</tbody>
            </table>
            <table>
              <thead><tr><th>Moving average</th><th>Value</th><th>Distance</th><th>Action</th></tr></thead>
              <tbody>{(data.moving_averages.rows ?? []).map((r) => (
                <tr key={r.name}><td>{r.name}</td><td>{r.value?.toFixed(decimals) ?? '—'}</td>
                  <td className={tone(r.distance_pct ?? null)}>{r.distance_pct != null ? `${r.distance_pct > 0 ? '+' : ''}${r.distance_pct.toFixed(2)}%` : '—'}</td>
                  <td className={tone(r.vote)}>{voteText(r.vote)}</td></tr>
              ))}</tbody>
            </table>
          </div>
          {piv && (
            <table className="pivots">
              <thead><tr><th>Pivots (yesterday)</th>{Object.keys(piv).map((m) => <th key={m}>{m}</th>)}</tr></thead>
              <tbody>{pivRows.filter((r) => Object.values(piv).some((m) => m[r] != null)).map((r) => (
                <tr key={r}><td className={r.startsWith('R') ? 'good' : r.startsWith('S') ? 'bad' : ''}>{r}</td>
                  {Object.keys(piv).map((m) => <td key={m}>{piv[m][r] != null ? piv[m][r].toFixed(decimals) : ''}</td>)}</tr>
              ))}</tbody>
            </table>
          )}
          <div className="muted small-note">A rating, not advice: each indicator votes on the last bar. Refreshes every 30 s.</div>
        </>
      )}
    </div>
  );
}
