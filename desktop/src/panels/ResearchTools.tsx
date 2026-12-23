// Strategy-tester additions: the look-ahead/repaint checker (rule and Pine strategies), backtest costs,
// the data-source line, and paper forward tests.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useApp, toast } from '../lib/store';
import { pineRepaintCheck } from '../lib/pineRepaint';
import { fmtAgo, type RepaintReport } from '../lib/repaintCheck';
import './research.css';
import { PanelState, StaleNote, loadError } from './PanelState';

const fmtT = (t?: number | null) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '—');
const num = (v: unknown, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—');

export function openPanel(id: string, title: string) {
  window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id, title } }));
}

// ----- costs -------------------------------------------------------------------------------------
export function CostsView({ c }: { c: any }) {
  if (!c) return null;
  const cells: [string, string, string?][] = [
    ['Spread paid', num(c.spread)], ['Commission', num(c.commission)], ['Slippage', num(c.slippage)],
    ['Swap', num(c.swap), c.swap >= 0 ? 'good' : 'bad'], ['Total costs', num(c.total), 'bad'],
    ['Costs / gross', c.share_of_gross_pct == null ? '—' : `${num(c.share_of_gross_pct, 1)}%`],
  ];
  return <div className="metric-grid costs" title="Money spent on each cost over the closed trades">{cells.map(([k, v, tone]) => <div key={k}><span>{k}</span><b className={tone}>{v}</b></div>)}</div>;
}

// ----- where the bars come from ---------------------------------------------------------------
export function DataSourceLine({ acc, sym, days }: { acc: string; sym: string; days: number }) {
  const [src, setSrc] = useState<{ source: string; covered_to: number | null } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!acc || !sym) return;
    let live = true;
    const now = Date.now();
    const p = new URLSearchParams({ account_id: acc, symbol: sym, from_ms: String(now - days * 86_400_000), to_ms: String(now) });
    api(`/data/source?${p}`).then((r) => { if (live) { setSrc(r); setFailed(false); } }).catch(() => { if (live) { setSrc(null); setFailed(true); } });
    return () => { live = false; };
  }, [acc, sym, days]);
  if (!src) return failed
    ? <span className="muted data-source" role="status">Data source unavailable — the backtest will say where its bars came from.</span>
    : null;
  return (
    <span className="muted data-source" title="Backtests read the local market-data store when it covers the range, else the broker">
      Data source: <b>{src.source}</b>{src.covered_to ? ` (stored to ${fmtT(src.covered_to)})` : ''}
      {' '}<button className="link" onClick={() => openPanel('data', 'Data manager')}>Data manager</button>
    </span>
  );
}

// ----- repaint report ---------------------------------------------------------------------------
interface EngineChange { time: number; signal: string; kind: string; seen_live: boolean; in_full_history: boolean }
export interface RepaintView { ok: boolean; summary: string; checks: number; rows: { time: number; what: string; kind: string; live: string; full: string }[]; warmup?: number | null }

export function fromEngine(r: any): RepaintView {
  return { ok: r.ok, summary: r.summary, checks: r.checks, warmup: r.warmup?.needed_bars,
    rows: (r.changed as EngineChange[]).map((c) => ({ time: c.time, what: c.signal, kind: c.kind, live: c.seen_live ? 'true' : 'false', full: c.in_full_history ? 'true' : 'false' })) };
}

export function fromPine(r: RepaintReport): RepaintView {
  return { ok: r.ok, summary: r.summary, checks: r.checks, rows: r.changes.map((c) => ({ time: c.time, what: c.what, kind: c.kind, live: c.truncated, full: c.full })) };
}

export function RepaintResult({ r }: { r: RepaintView }) {
  return (
    <div className={`repaint-result ${r.ok ? 'ok' : 'bad'}`}>
      <b className={r.ok ? 'good' : 'bad'}>{r.ok ? '✓ ' : '⚠ '}{r.summary}</b>
      {r.warmup != null && <span className="muted"> · signals settle after {r.warmup} bars of history</span>}
      {!r.ok && (
        <div className="trades-scroll"><table>
          <thead><tr><th>Bar</th><th>Signal / plot</th><th>Kind</th><th>Seen live</th><th>Full history</th></tr></thead>
          <tbody>{r.rows.slice(0, 200).map((c, i) => (
            <tr key={i}><td>{fmtT(c.time)}</td><td>{c.what}</td><td className="bad">{c.kind}</td><td>{c.live}</td><td>{c.full}</td></tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

// ----- rule strategies: repaint check + forward test start ------------------------------------
export function RulesResearch({ json, ctx }: { json: string; ctx: { acc: string; sym: string; timeframe: string; days: number } }) {
  const [busy, setBusy] = useState('');
  const [rep, setRep] = useState<RepaintView | null>(null);
  const [mode, setMode] = useState<'shadow' | 'paper'>('shadow');
  const accounts = useApp((s) => s.accounts);
  const isSim = (accounts[ctx.acc] as any)?.platform === 'sim';
  const parse = () => { try { return JSON.parse(json); } catch (e) { toast(`Strategy JSON: ${(e as Error).message}`, 'bad'); return null; } };
  const check = async () => {
    const strategy = parse();
    if (!strategy) return;
    setBusy('repaint'); setRep(null);
    try {
      const now = Date.now();
      setRep(fromEngine(await api('/backtest/repaint', { json: { account_id: ctx.acc, symbol: ctx.sym, timeframe: ctx.timeframe, from_ms: now - ctx.days * 86_400_000, to_ms: now, strategy, checks: 40 } })));
    } catch (e) { toast(`Repaint check: ${(e as Error).message}`, 'bad'); } finally { setBusy(''); }
  };
  const forward = async () => {
    const strategy = parse();
    if (!strategy) return;
    setBusy('forward');
    try {
      await api('/forward', { json: { name: strategy.name || 'Forward test', account_id: ctx.acc, symbol: ctx.sym, timeframe: ctx.timeframe, mode, strategy } });
      toast(`Forward test started on ${ctx.sym} ${ctx.timeframe} (${mode === 'paper' ? 'simulator orders' : 'shadow, no orders'})`, 'good');
      window.dispatchEvent(new Event('tt:forward-changed'));
    } catch (e) { toast(`Forward test: ${(e as Error).message}`, 'bad'); } finally { setBusy(''); }
  };
  return (
    <div className="research-row">
      <div className="panel-bar wrap">
        <b>Checks</b>
        <button disabled={!!busy || !ctx.acc} onClick={check} title="Runs the signals on the full history and again on growing slices of it; any signal that changes means repaint or look-ahead">
          {busy === 'repaint' ? 'Checking…' : 'Check repaint / look-ahead'}</button>
        <span className="sep" />
        <b>Forward test</b>
        <select value={mode} onChange={(e) => setMode(e.target.value as any)} title="Shadow records signals and hypothetical fills only. Paper also sends the orders to a simulator account.">
          <option value="shadow">Shadow (no orders)</option>
          <option value="paper" disabled={!isSim}>Paper (simulator orders{isSim ? '' : ': simulator account only'})</option>
        </select>
        <button disabled={!!busy || !ctx.acc} onClick={forward}>{busy === 'forward' ? 'Starting…' : 'Start forward test'}</button>
      </div>
      {rep && <RepaintResult r={rep} />}
    </div>
  );
}

// ----- Pine repaint check -----------------------------------------------------------------------
export function PineRepaintCheck({ src }: { src: string }) {
  const acc = useApp((s) => s.activeAccount);
  const symbol = useApp((s) => s.activeSymbol);
  const tf = useApp((s) => s.activeTimeframe);
  const [checks, setChecks] = useState(8);
  const [busy, setBusy] = useState<string>('');
  const [rep, setRep] = useState<RepaintView | null>(null);
  const run = async () => {
    setBusy('0%'); setRep(null);
    try {
      const r = await pineRepaintCheck(src, { account: acc, symbol, timeframe: tf || '15', checks, onProgress: (d, t) => setBusy(`${Math.round((d / t) * 100)}%`) });
      setRep(fromPine(r));
    } catch (e) { toast(`Pine repaint check: ${(e as Error).message}`, 'bad'); } finally { setBusy(''); }
  };
  return (
    <div className="research-row">
      <div className="panel-bar wrap">
        <b>Repaint check</b>
        <label className="inline">Copies <select value={checks} onChange={(e) => setChecks(Number(e.target.value))}>{[4, 8, 12, 20].map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
        <button disabled={!!busy || !acc} onClick={run} title={`Runs the script on ${symbol} ${tf} and on ${checks} truncated copies of the bars, then compares plots and trades on the shared bars`}>
          {busy ? `Checking… ${busy}` : 'Check repaint'}</button>
      </div>
      {rep && <RepaintResult r={rep} />}
    </div>
  );
}

// ----- forward tests list -----------------------------------------------------------------------
export function ForwardTests() {
  const [rows, setRows] = useState<any[]>([]);
  const [open, setOpen] = useState<string>('');
  const [detail, setDetail] = useState<any>(null);
  const [cmp, setCmp] = useState<any>(null);
  const [err, setErr] = useState('');
  const [loaded, setLoaded] = useState(false);
  const load = useCallback(async () => {
    try { setRows((await api<any>('/forward')).tests); setErr(''); setLoaded(true); }
    catch (e) { setErr(loadError('Forward tests', e)); }
  }, []);
  useEffect(() => {
    void load();
    const t = setInterval(load, 10_000);
    const on = () => void load();
    window.addEventListener('tt:forward-changed', on);
    return () => { clearInterval(t); window.removeEventListener('tt:forward-changed', on); };
  }, [load]);
  const act = async (id: string, what: 'stop' | 'start' | 'delete') => {
    try {
      if (what === 'delete') { if (!confirm('Delete this forward test and its trades?')) return; await api(`/forward/${id}`, { method: 'DELETE' }); }
      else await api(`/forward/${id}/${what}`, { method: 'POST' });
      if (open === id && what === 'delete') { setOpen(''); setDetail(null); setCmp(null); }
      void load();
    } catch (e) { toast((e as Error).message, 'bad'); }
  };
  const show = async (id: string) => {
    if (open === id) { setOpen(''); return; }
    setOpen(id); setCmp(null);
    try { setDetail(await api(`/forward/${id}`)); } catch (e) { toast((e as Error).message, 'bad'); }
  };
  const compare = async (id: string) => {
    try { setCmp(await api(`/forward/${id}/compare`)); } catch (e) { toast(`Compare: ${(e as Error).message}`, 'bad'); }
  };
  return (
    <div className="forward-tests">
      <div className="panel-bar"><b>Forward tests</b><span className="muted">{rows.length ? `${rows.filter((r) => r.status === 'running').length} running` : loaded ? 'none yet: start one from a rule strategy above' : 'loading…'}</span></div>
      {err && !rows.length && <PanelState message={`${err} An empty list here does not mean no forward test is running.`} onRetry={() => void load()} />}
      {err && rows.length > 0 && <StaleNote message={`${err} Showing the last loaded forward tests.`} onRetry={() => void load()} />}
      {rows.length > 0 && (
        <table className="fw-table">
          <thead><tr><th>Name</th><th>Market</th><th>Mode</th><th>Status</th><th>Since</th><th>Last bar</th><th>Trades</th><th>Net</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id} className={open === r.id ? 'on' : ''}>
              <td><button className="link" onClick={() => show(r.id)}>{r.name}</button></td>
              <td>{r.symbol} {r.timeframe}</td><td>{r.mode}</td>
              <td className={r.status === 'running' ? 'good' : ''} title={r.error || ''}>{r.status}{r.error ? ' ⚠' : ''}</td>
              <td>{fmtT(r.start_bar)}</td><td>{fmtAgo(r.last_bar)}</td><td>{r.metrics.trades}{r.open_trade ? ' + 1 open' : ''}</td>
              <td className={r.metrics.net >= 0 ? 'good' : 'bad'}>{num(r.metrics.net)}</td>
              <td className="row-actions">
                {r.status === 'running' ? <button onClick={() => act(r.id, 'stop')}>Stop</button> : <button onClick={() => act(r.id, 'start')}>Resume</button>}
                <button onClick={() => { if (open !== r.id) void show(r.id); void compare(r.id); }}>Compare</button>
                <button className="danger" onClick={() => act(r.id, 'delete')}>Delete</button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {open && detail && detail.id === open && (
        <div className="fw-detail">
          <div className="muted">{detail.strategy_name} · {detail.bars} bars handled · win rate {num(detail.metrics.win_rate, 1)}% · PF {num(detail.metrics.profit_factor)} · max DD {num(detail.metrics.max_dd_pct, 1)}%
            {detail.open_trade && <> · open {detail.open_trade.side} at {detail.open_trade.entry}</>}</div>
          {cmp && (cmp.ready ? (
            <div className={`fw-compare ${cmp.same ? 'good' : 'bad'}`}>
              <b>{cmp.same ? '✓ Forward test and backtest of the same period agree' : '⚠ Forward test and backtest differ'}</b>
              <div className="metric-grid">
                <div><span>Forward net</span><b>{num(cmp.forward.net)} ({cmp.forward.trades} trades)</b></div>
                <div><span>Backtest net</span><b>{num(cmp.backtest.net)} ({cmp.backtest.trades} trades)</b></div>
                <div><span>Matched trades</span><b>{cmp.matched}</b></div>
                <div><span>Signal mismatches</span><b className={cmp.signal_mismatch_count ? 'bad' : ''}>{cmp.signal_mismatch_count}</b></div>
              </div>
              {cmp.signal_mismatches?.length > 0 && <div className="muted">First mismatch: {cmp.signal_mismatches[0].signal} at {fmtT(cmp.signal_mismatches[0].time)} (live {String(cmp.signal_mismatches[0].forward)}, backtest {String(cmp.signal_mismatches[0].backtest)})</div>}
            </div>
          ) : <div className="muted">{cmp.note}</div>)}
          {detail.trades?.length > 0 && (
            <div className="trades-scroll"><table>
              <thead><tr><th>Side</th><th>Entry</th><th>Price</th><th>Exit</th><th>Price</th><th>Why</th><th>P/L</th><th>Paper order</th></tr></thead>
              <tbody>{detail.trades.slice().reverse().slice(0, 200).map((t: any, i: number) => (
                <tr key={i}><td className={t.side === 'long' ? 'buy' : 'sell'}>{t.side}</td><td>{fmtT(t.entry_time)}</td><td>{num(t.entry, 5)}</td><td>{fmtT(t.exit_time)}</td>
                  <td>{num(t.exit, 5)}</td><td>{t.reason}</td><td className={t.pnl >= 0 ? 'good' : 'bad'}>{num(t.pnl)}</td><td>{t.paper ? (t.paper.ok ? `#${t.paper.ticket}` : t.paper.message) : '—'}</td></tr>
              ))}</tbody>
            </table></div>
          )}
        </div>
      )}
    </div>
  );
}
