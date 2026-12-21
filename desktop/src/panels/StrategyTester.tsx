// Strategy tester: Pine strategies run on the active chart through PineTS (trades and metrics from
// the script's own broker emulator), and rule strategies run in the engine's backtester with the
// one-minute bar magnifier.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { useApp, toast } from '../lib/store';
import { getWorkspace } from '../lib/chartBridge';
import { PINE_TEMPLATES, RULE_TEMPLATES } from '../lib/pineLibrary';
import { PineEditor } from './PineEditor';

interface Metrics { [k: string]: number | string }
interface TradeRow { side: string; entry_time: number; entry: number; exit_time?: number; exit?: number; pnl: number; r?: number; reason?: string; volume?: number }
interface Result { metrics: Metrics; trades: TradeRow[]; equity: { time: number; equity: number }[]; info?: string }

const fmtT = (t?: number) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '—');
const num = (v: unknown, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : String(v ?? '—'));

function Equity({ points }: { points: { time: number; equity: number }[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || points.length < 2) return;
    const dpr = devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    c.width = w * dpr; c.height = h * dpr;
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    const ys = points.map((p) => p.equity);
    const lo = Math.min(...ys), hi = Math.max(...ys);
    const X = (i: number) => (i / (points.length - 1)) * (w - 8) + 4;
    const Y = (v: number) => h - 6 - ((v - lo) / (hi - lo || 1)) * (h - 12);
    g.strokeStyle = '#2a3442'; g.beginPath(); g.moveTo(0, Y(points[0]!.equity)); g.lineTo(w, Y(points[0]!.equity)); g.stroke();
    g.strokeStyle = ys[ys.length - 1]! >= ys[0]! ? '#26a69a' : '#ef5350'; g.lineWidth = 1.5; g.beginPath();
    points.forEach((p, i) => (i ? g.lineTo(X(i), Y(p.equity)) : g.moveTo(X(i), Y(p.equity))));
    g.stroke();
  }, [points]);
  return <canvas ref={ref} className="equity" />;
}

function ResultView({ r }: { r: Result }) {
  const m = r.metrics;
  const cells: [string, string, string?][] = [
    ['Net', `${num(m.net)} (${num(m.net_pct)}%)`, Number(m.net) >= 0 ? 'good' : 'bad'], ['Trades', String(m.trades)], ['Win rate', `${num(m.win_rate)}%`],
    ['Profit factor', num(m.profit_factor, 2)], ['Avg R', num(m.avg_r, 2)], ['Max DD', `${num(m.max_dd)} (${num(m.max_dd_pct)}%)`, 'bad'],
    ['Expectancy', num(m.expectancy)], ['Losing streak', String(m.longest_losing_streak ?? '—')],
  ];
  return (
    <div className="bt-result">
      {r.info && <div className="muted">{r.info}</div>}
      <div className="metric-grid">{cells.map(([k, v, tone]) => <div key={k}><span>{k}</span><b className={tone}>{v}</b></div>)}</div>
      <Equity points={r.equity} />
      <table>
        <thead><tr><th>Side</th><th>Entry</th><th>Price</th><th>Exit</th><th>Price</th><th>Why</th><th>P/L</th><th>R</th></tr></thead>
        <tbody>{r.trades.slice().reverse().slice(0, 300).map((t, i) => (
          <tr key={i}><td className={t.side === 'long' ? 'buy' : 'sell'}>{t.side}</td><td>{fmtT(t.entry_time)}</td><td>{px(t.entry)}</td><td>{fmtT(t.exit_time)}</td>
            <td>{t.exit ? px(t.exit) : 'open'}</td><td>{t.reason ?? ''}</td><td className={t.pnl >= 0 ? 'good' : 'bad'}>{num(t.pnl)}</td><td>{t.r != null ? num(t.r, 2) : '—'}</td></tr>
        ))}</tbody>
      </table>
    </div>
  );
}

// Price with sensible decimals: Pine fills can carry long float tails.
function px(v: number) {
  const a = Math.abs(v);
  return num(v, a >= 1000 ? 2 : a >= 10 ? 3 : 5);
}

function RulesTab() {
  const acc = useApp((s) => s.activeAccount);
  const symbol = useApp((s) => s.activeSymbol);
  const tf = useApp((s) => s.activeTimeframe);
  const [sym, setSym] = useState(symbol);
  const [timeframe, setTimeframe] = useState(tf || '15');
  const [days, setDays] = useState(30);
  const [magnifier, setMagnifier] = useState(true);
  const first = Object.keys(RULE_TEMPLATES)[0]!;
  const [json, setJson] = useState(() => localStorage.getItem('tt.bt.rules') || JSON.stringify(RULE_TEMPLATES[first], null, 2));
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result | null>(null);
  useEffect(() => { localStorage.setItem('tt.bt.rules', json); }, [json]);
  useEffect(() => setSym(symbol), [symbol]);

  const run = async () => {
    let strategy: any;
    try { strategy = JSON.parse(json); } catch (e) { toast(`Strategy JSON: ${(e as Error).message}`, 'bad'); return; }
    strategy.magnifier = magnifier;
    setBusy(true);
    try {
      const now = Date.now();
      const r = await api<any>('/backtest', { json: { account_id: acc, symbol: sym, timeframe, from_ms: now - days * 86_400_000, to_ms: now, strategy } });
      setRes({ metrics: r.metrics, trades: r.trades, equity: r.equity, info: `${r.bars} bars${r.minute_bars ? ` + ${r.minute_bars} one-minute bars (magnifier)` : ''}, ${r.elapsed_ms} ms` });
    } catch (e) { toast(`Backtest: ${(e as Error).message}`, 'bad'); } finally { setBusy(false); }
  };

  return (
    <div className="bt-tab">
      <div className="panel-bar wrap">
        <input value={sym} onChange={(e) => setSym(e.target.value.toUpperCase())} style={{ width: 90 }} />
        <select value={timeframe} onChange={(e) => setTimeframe(e.target.value)}>{['1', '5', '15', '30', '60', '240', '1D'].map((t) => <option key={t}>{t}</option>)}</select>
        <label className="inline">Days <input type="number" min={1} max={365} value={days} onChange={(e) => setDays(Number(e.target.value))} style={{ width: 60 }} /></label>
        <label className="inline"><input type="checkbox" checked={magnifier} onChange={(e) => setMagnifier(e.target.checked)} /> Bar magnifier</label>
        <select value="" onChange={(e) => e.target.value && setJson(JSON.stringify(RULE_TEMPLATES[e.target.value], null, 2))}>
          <option value="">Template…</option>{Object.keys(RULE_TEMPLATES).map((k) => <option key={k}>{k}</option>)}
        </select>
        <button className="primary" disabled={busy || !acc} onClick={run}>{busy ? 'Running…' : 'Run backtest'}</button>
      </div>
      <textarea className="json-edit" spellCheck={false} value={json} onChange={(e) => setJson(e.target.value)} />
      {res && <ResultView r={res} />}
    </div>
  );
}

function PineTab() {
  const [src, setSrc] = useState(() => localStorage.getItem('tt.pine.src') || PINE_TEMPLATES[0]!.source);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result | null>(null);
  const [err, setErr] = useState('');
  const attached = useRef<any>(null);
  useEffect(() => { localStorage.setItem('tt.pine.src', src); }, [src]);

  const run = async () => {
    const chart: any = getWorkspace()?.chart;
    if (!chart) { toast('No chart open', 'bad'); return; }
    setBusy(true); setErr('');
    try {
      attached.current?.remove?.();
      const result = await chart.runScript(src);
      if (!result.ok) { setErr(String(result.error?.message ?? result.error ?? 'script failed')); return; }
      attached.current = result;
      const run = result.run;
      if (!run?.strategy) { setRes(null); toast('Indicator added to the chart', 'good'); return; }
      const trades: any[] = (await run.trades?.()) ?? [];
      const rows: TradeRow[] = trades.map((t) => ({ side: t.side, entry_time: t.entry.time, entry: t.entry.price, exit_time: t.exit?.time, exit: t.exit?.price, pnl: t.pnl ?? 0, volume: t.qty }));
      const s = run.strategy;
      const closed = rows.filter((t) => t.exit_time);
      const gp = closed.filter((t) => t.pnl > 0).reduce((a, t) => a + t.pnl, 0);
      const gl = -closed.filter((t) => t.pnl <= 0).reduce((a, t) => a + t.pnl, 0);
      let eq = s.initialCapital ?? 10000, streak = 0, worst = 0;
      const curve = [{ time: rows[0]?.entry_time ?? Date.now(), equity: eq }];
      for (const t of closed) { eq += t.pnl; curve.push({ time: t.exit_time!, equity: eq }); streak = t.pnl <= 0 ? streak + 1 : 0; worst = Math.max(worst, streak); }
      setRes({
        info: `${run.title} on the active chart`,
        trades: rows, equity: curve,
        metrics: {
          net: s.netPnl, net_pct: (s.netPnl / (s.initialCapital || 1)) * 100, trades: closed.length, win_rate: closed.length ? (closed.filter((t) => t.pnl > 0).length / closed.length) * 100 : 0,
          profit_factor: gl > 0 ? gp / gl : gp > 0 ? Infinity : 0, avg_r: '—', max_dd: s.maxDrawdown, max_dd_pct: ((s.maxDrawdown || 0) / (s.initialCapital || 1)) * 100,
          expectancy: closed.length ? (gp - gl) / closed.length : 0, longest_losing_streak: worst,
        },
      });
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="bt-tab">
      <div className="panel-bar wrap">
        <select value="" onChange={(e) => { const t = PINE_TEMPLATES.find((x) => x.id === e.target.value); if (t) setSrc(t.source); }}>
          <option value="">Library…</option>
          <optgroup label="Strategies">{PINE_TEMPLATES.filter((t) => t.kind === 'strategy').map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</optgroup>
          <optgroup label="Indicators">{PINE_TEMPLATES.filter((t) => t.kind === 'indicator').map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</optgroup>
        </select>
        <span className="muted">Ctrl+Enter runs on the active chart</span>
        <button onClick={() => { attached.current?.remove?.(); attached.current = null; setRes(null); }}>Remove from chart</button>
        <button className="primary" disabled={busy} onClick={run}>{busy ? 'Running…' : 'Add to chart'}</button>
      </div>
      <div className="pine-wrap"><PineEditor value={src} onChange={setSrc} onRun={run} /></div>
      {err && <pre className="pine-err">{err}</pre>}
      {res && <ResultView r={res} />}
    </div>
  );
}

export function StrategyTester() {
  const [tab, setTab] = useState<'pine' | 'rules'>(() => (localStorage.getItem('tt.bt.tab') as 'pine' | 'rules') || 'pine');
  useEffect(() => { localStorage.setItem('tt.bt.tab', tab); }, [tab]);
  const body = useMemo(() => (tab === 'pine' ? <PineTab /> : <RulesTab />), [tab]);
  return (
    <div className="tester">
      <div className="seg tabs"><button className={tab === 'pine' ? 'on' : ''} onClick={() => setTab('pine')}>Pine editor</button><button className={tab === 'rules' ? 'on' : ''} onClick={() => setTab('rules')}>Rule backtest (engine)</button></div>
      {body}
    </div>
  );
}
