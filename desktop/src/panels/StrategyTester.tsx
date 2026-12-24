// Strategy tester: Pine strategies run on the active chart through PineTS (trades and metrics from
// the script's own broker emulator), and rule strategies run in the engine's backtester with the
// one-minute bar magnifier.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/api';
import { useApp, toast } from '../lib/store';
import { getWorkspace } from '../lib/chartBridge';
import { PINE_TEMPLATES, RULE_TEMPLATES } from '../lib/pineLibrary';
import { PineEditor } from './PineEditor';
import { clearTiles, publishTilesFromPlots } from './pineTilesModel';
import { expandTileCalls } from '../lib/pineTileSyntax';
import { CostsView, DataSourceLine, ForwardTests, PineRepaintCheck, RulesResearch } from './ResearchTools';
import { realismLine } from '../lib/repaintCheck';
import './panels.css';

// Canvas colours mirror the design tokens (read live so light theme follows).
const token = (name: string, fallback: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

interface Metrics { [k: string]: number | string }
interface TradeRow { side: string; entry_time: number; entry: number; exit_time?: number; exit?: number; pnl: number; r?: number; reason?: string; volume?: number }
interface Result { metrics: Metrics; trades: TradeRow[]; equity: { time: number; equity: number }[]; info?: string; costs?: any }

const fmtT = (t?: number) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '—');
const num = (v: unknown, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : String(v ?? '—'));

function Equity({ points }: { points: { time: number; equity: number }[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState(0);
  useEffect(() => {
    const c = ref.current;
    if (!c) return;
    const ro = new ResizeObserver(() => setSize((n) => n + 1));
    ro.observe(c);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const c = ref.current;
    if (!c || points.length < 2 || !c.clientWidth) return;
    const dpr = devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    c.width = w * dpr; c.height = h * dpr;
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    const ys = points.map((p) => p.equity);
    const lo = Math.min(...ys), hi = Math.max(...ys);
    const X = (i: number) => (i / (points.length - 1)) * (w - 8) + 4;
    const Y = (v: number) => h - 6 - ((v - lo) / (hi - lo || 1)) * (h - 12);
    g.strokeStyle = token('--line-strong', '#3a3d44'); g.beginPath(); g.moveTo(0, Y(points[0]!.equity)); g.lineTo(w, Y(points[0]!.equity)); g.stroke();
    g.strokeStyle = ys[ys.length - 1]! >= ys[0]! ? token('--good', '#16a58c') : token('--bad', '#f23645'); g.lineWidth = 1.5; g.beginPath();
    points.forEach((p, i) => (i ? g.lineTo(X(i), Y(p.equity)) : g.moveTo(X(i), Y(p.equity))));
    g.stroke();
  }, [points, size]);
  return <canvas ref={ref} className="equity" role="img" aria-label="Equity curve" />;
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
      {r.costs && <CostsView c={r.costs} />}
      <Equity points={r.equity} />
      <MonteCarlo trades={r.trades} />
      <div className="trades-scroll"><table>
        <thead><tr><th>Side</th><th>Entry</th><th>Price</th><th>Exit</th><th>Price</th><th>Why</th><th>P/L</th><th>R</th></tr></thead>
        <tbody>{r.trades.slice().reverse().slice(0, 300).map((t, i) => (
          <tr key={i}><td className={t.side === 'long' ? 'buy' : 'sell'}>{t.side}</td><td>{fmtT(t.entry_time)}</td><td>{px(t.entry)}</td><td>{fmtT(t.exit_time)}</td>
            <td>{t.exit ? px(t.exit) : 'open'}</td><td>{t.reason ?? ''}</td><td className={t.pnl >= 0 ? 'good' : 'bad'}>{num(t.pnl)}</td><td>{t.r != null ? num(t.r, 2) : '—'}</td></tr>
        ))}</tbody>
      </table></div>
    </div>
  );
}


// ----- Monte Carlo on the closed trades ---------------------------------------------------------
function Fan({ paths, median }: { paths: number[][]; median: number[] }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !paths.length) return;
    const dpr = devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    c.width = w * dpr; c.height = h * dpr;
    const g = c.getContext('2d')!;
    g.scale(dpr, dpr);
    const all = paths.flat();
    const lo = Math.min(...all), hi = Math.max(...all);
    const len = Math.max(...paths.map((p) => p.length));
    const X = (i: number) => (i / Math.max(1, len - 1)) * (w - 8) + 4;
    const Y = (v: number) => h - 6 - ((v - lo) / (hi - lo || 1)) * (h - 12);
    const start = paths[0]![0]!;
    g.strokeStyle = token('--line-strong', '#3a3d44'); g.beginPath(); g.moveTo(0, Y(start)); g.lineTo(w, Y(start)); g.stroke();
    g.lineWidth = 1;
    for (const p of paths) {
      g.globalAlpha = 0.28;
      g.strokeStyle = p[p.length - 1]! >= start ? token('--good', '#16a58c') : token('--bad', '#f23645');
      g.beginPath(); p.forEach((v, i) => (i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v)))); g.stroke();
    }
    g.globalAlpha = 1;
    g.strokeStyle = token('--accent-text', '#6e9fff'); g.lineWidth = 2;
    g.beginPath(); median.forEach((v, i) => (i ? g.lineTo(X(i), Y(v)) : g.moveTo(X(i), Y(v)))); g.stroke();
  }, [paths, median]);
  return <canvas ref={ref} className="equity fan" role="img" aria-label="Monte Carlo equity paths" />;
}

function MonteCarlo({ trades }: { trades: TradeRow[] }) {
  const acc = useApp((s) => (s.activeAccount ? s.accounts[s.activeAccount] : undefined));
  const [method, setMethod] = useState<'bootstrap' | 'shuffle'>('bootstrap');
  const [target, setTarget] = useState('');
  const [out, setOut] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const closed = trades.filter((t) => t.exit_time);
  useEffect(() => setOut(null), [trades]);
  if (closed.length < 5) return null;
  const run = async () => {
    setBusy(true);
    try {
      const rs = closed.map((t) => t.r);
      const useR = rs.every((x) => typeof x === 'number' && Number.isFinite(x));
      setOut(await api('/backtest/montecarlo', { json: {
        pnls: closed.map((t) => t.pnl), r: useR ? rs : null, risk_pct: acc?.risk.risk_per_trade_pct ?? 1, method, runs: 2000,
        dd_limit_pct: acc?.risk.max_dd_pct ?? 20, target_pct: target && Number.isFinite(Number(target)) && Number(target) > 0 ? Number(target) : null,
      } }));
    } catch (e) { toast(`Monte Carlo: ${(e as Error).message}`, 'bad'); } finally { setBusy(false); }
  };
  const row = (label: string, o: Record<string, number>, unit = '%') => (
    <tr><td>{label}</td>{['5', '25', '50', '75', '95'].map((k) => <td key={k}>{num(o[k], unit ? 1 : 0)}{unit}</td>)}</tr>
  );
  return (
    <div className="mc">
      <div className="panel-bar wrap">
        <b>Monte Carlo</b>
        <select value={method} onChange={(e) => setMethod(e.target.value as any)} title="Bootstrap draws trades with replacement; shuffle keeps the same trades in a new order">
          <option value="bootstrap">Bootstrap (resample trades)</option><option value="shuffle">Shuffle (same trades, new order)</option>
        </select>
        <label className="inline">Prop target % <input type="number" min={0} step={1} value={target} onChange={(e) => setTarget(e.target.value)} style={{ width: 56 }} placeholder="—" /></label>
        <button disabled={busy} onClick={run}>{busy ? 'Running…' : 'Run 2,000 paths'}</button>
      </div>
      {out && (
        <>
          <div className="metric-grid">
            <div><span>Chance of a loss</span><b className={out.prob_loss > 20 ? 'bad' : ''}>{num(out.prob_loss, 1)}%</b></div>
            <div><span>Chance of hitting {out.dd_limit_pct}% drawdown</span><b className={out.prob_dd_limit > 5 ? 'bad' : 'good'}>{num(out.prob_dd_limit, 1)}%</b></div>
            {out.prob_target_first != null && <div><span>Target before drawdown limit</span><b>{num(out.prob_target_first, 1)}%</b></div>}
            <div><span>Basis</span><b>{out.basis === 'r' ? `R at ${acc?.risk.risk_per_trade_pct ?? 1}% risk` : 'money'}</b></div>
          </div>
          <Fan paths={out.paths} median={out.median_path} />
          <table className="mc-table">
            <thead><tr><th>Percentile</th><th>5th</th><th>25th</th><th>50th</th><th>75th</th><th>95th</th></tr></thead>
            <tbody>
              {row('Return', out.final_return_pct)}
              {row('Max drawdown', out.max_dd_pct)}
              {row('Losing streak', out.losing_streak, '')}
            </tbody>
          </table>
        </>
      )}
    </div>
  );
}

// ----- sweep and walk-forward for rule strategies ----------------------------------------------
const METRIC_LABEL: Record<string, string> = { net: 'Net', profit_factor: 'Profit factor', expectancy: 'Expectancy', avg_r: 'Avg R', sharpe_per_trade: 'Sharpe/trade', win_rate: 'Win rate' };

function setPath(obj: any, path: string, v: number) {
  const ks = path.split('.');
  let cur = obj;
  for (const k of ks.slice(0, -1)) { if (cur[k] == null) cur[k] = {}; cur = cur[k]; }
  cur[ks[ks.length - 1]!] = v;
}

function Optimizer({ json, setJson, ctx }: { json: string; setJson: (s: string) => void; ctx: { acc: string; sym: string; timeframe: string; days: number; magnifier: boolean } }) {
  const [p1, setP1] = useState(() => localStorage.getItem('tt.opt.p1') || 'stop.atr = 1, 1.5, 2, 2.5');
  const [p2, setP2] = useState(() => localStorage.getItem('tt.opt.p2') || 'target.r = 1, 1.5, 2, 3');
  const [metric, setMetric] = useState('net');
  const [mode, setMode] = useState<'sweep' | 'walk_forward'>('sweep');
  const [folds, setFolds] = useState(4);
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState<any>(null);
  useEffect(() => { localStorage.setItem('tt.opt.p1', p1); localStorage.setItem('tt.opt.p2', p2); }, [p1, p2]);
  const parse = (s: string) => {
    const [path, vals] = s.split('=').map((x) => x?.trim());
    if (!path || !vals) return null;
    const values = vals.split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x));
    return values.length ? { path, values } : null;
  };
  const run = async () => {
    let strategy: any;
    try { strategy = JSON.parse(json); } catch (e) { toast(`Strategy JSON: ${(e as Error).message}`, 'bad'); return; }
    strategy.magnifier = ctx.magnifier;
    const params = [parse(p1), parse(p2)].filter(Boolean);
    if (!params.length) { toast('Give at least one parameter, like stop.atr = 1, 1.5, 2', 'bad'); return; }
    setBusy(true); setOut(null);
    try {
      const now = Date.now();
      setOut(await api('/backtest/optimize', { json: { account_id: ctx.acc, symbol: ctx.sym, timeframe: ctx.timeframe, from_ms: now - ctx.days * 86_400_000, to_ms: now,
        strategy, optimize: { params, metric, mode, folds, min_trades: 5 } } }));
    } catch (e) { toast(`Optimize: ${(e as Error).message}`, 'bad'); } finally { setBusy(false); }
  };
  const apply = (combo: Record<string, number>) => {
    try { const st = JSON.parse(json); for (const [k, v] of Object.entries(combo)) setPath(st, k, v); setJson(JSON.stringify(st, null, 2)); toast('Settings copied into the strategy', 'good'); }
    catch (e) { toast((e as Error).message, 'bad'); }
  };
  const heat = () => {
    const rows: any[] = out.rows;
    const scores = rows.map((r) => r.score).filter((x: any) => x != null) as number[];
    const lo = Math.min(...scores), hi = Math.max(...scores);
    const tone = (v: number | null) => (v == null ? 'transparent' : `hsla(${((v - lo) / (hi - lo || 1)) * 120}, 60%, 40%, .55)`);
    const val = (r: any) => (r?.metrics ? r.metrics[metric] : null);
    const [a, b] = out.axes as number[][];
    const find = (x: number, y?: number) => rows.find((r) => r.params[out.params[0]] === x && (y == null || r.params[out.params[1]] === y));
    return (
      <table className="heat">
        <thead><tr><th>{out.params[0]}{b ? ` \\ ${out.params[1]}` : ''}</th>{(b ?? [null]).map((y, i) => <th key={i}>{y ?? METRIC_LABEL[metric]}</th>)}</tr></thead>
        <tbody>{a!.map((x) => (
          <tr key={x}><th>{x}</th>{(b ?? [undefined]).map((y, i) => { const r = find(x, y as any); const v = val(r);
            return <td key={i} style={{ background: tone(r?.score ?? null) }}>
              <button type="button" className="heat-pick" disabled={!r} title={r?.metrics ? `${r.metrics.trades} trades · PF ${num(r.metrics.profit_factor)} · DD ${num(r.metrics.max_dd_pct)}% — click to copy these settings` : r?.error ?? 'too few trades'}
                onClick={() => r && apply(r.params)}>{v == null ? '—' : num(v)}{r?.metrics ? <small> · {r.metrics.trades}</small> : null}</button></td>; })}</tr>
        ))}</tbody>
      </table>
    );
  };
  return (
    <div className="opt">
      <div className="panel-bar wrap">
        <b>Optimize</b>
        <input aria-label="First parameter, dotted path equals values" value={p1} onChange={(e) => setP1(e.target.value)} style={{ width: 190 }} title="dotted path = values" />
        <input aria-label="Second parameter (optional)" value={p2} onChange={(e) => setP2(e.target.value)} style={{ width: 190 }} placeholder="second parameter (optional)" />
        <select aria-label="Optimize metric" value={metric} onChange={(e) => setMetric(e.target.value)}>{Object.entries(METRIC_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <select aria-label="Optimize mode" value={mode} onChange={(e) => setMode(e.target.value as any)}><option value="sweep">Sweep (heatmap)</option><option value="walk_forward">Walk-forward</option></select>
        {mode === 'walk_forward' && <label className="inline">Folds <input type="number" min={2} max={12} value={folds} onChange={(e) => setFolds(Number(e.target.value))} style={{ width: 48 }} /></label>}
        <button disabled={busy || !ctx.acc} onClick={run}>{busy ? 'Running…' : mode === 'sweep' ? 'Run sweep' : 'Run walk-forward'}</button>
      </div>
      {out?.mode === 'sweep' && (<>{heat()}<div className="muted">Click a cell to copy its settings into the strategy. Small numbers are trade counts; settings with fewer than 5 trades are blank.</div></>)}
      {out?.mode === 'walk_forward' && (
        <>
          <div className="metric-grid">
            <div><span>Out-of-sample net</span><b className={out.out_of_sample.net >= 0 ? 'good' : 'bad'}>{num(out.out_of_sample.net)} ({num(out.out_of_sample.net_pct)}%)</b></div>
            <div><span>Out-of-sample trades</span><b>{out.out_of_sample.trades}</b></div>
            <div><span>Profit factor</span><b>{num(out.out_of_sample.profit_factor)}</b></div>
            <div><span>Efficiency</span><b className={out.efficiency_pct != null && out.efficiency_pct < 50 ? 'bad' : ''} title="Out-of-sample return as a share of the tuned in-sample return; well under 50% hints at overfitting">{out.efficiency_pct == null ? '—' : `${num(out.efficiency_pct, 0)}%`}</b></div>
          </div>
          {out.equity?.length > 1 && <Equity points={out.equity} />}
          <table><thead><tr><th>Fold</th><th>Settings picked in-sample</th><th>In-sample net %</th><th>Out-of-sample net %</th><th>OOS trades</th></tr></thead>
            <tbody>{out.folds.map((f: any) => (
              <tr key={f.fold}><td>{f.fold}</td><td>{f.params ? Object.entries(f.params).map(([k, v]) => `${k}=${v}`).join(', ') : f.note}</td>
                <td>{f.in_sample ? num(f.in_sample.net_pct) : '—'}</td><td className={f.out_of_sample?.net_pct >= 0 ? 'good' : 'bad'}>{f.out_of_sample ? num(f.out_of_sample.net_pct) : '—'}</td><td>{f.out_of_sample?.trades ?? '—'}</td></tr>
            ))}</tbody></table>
        </>
      )}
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
  const [spreadMode, setSpreadMode] = useState<'fixed' | 'variable'>(() => (localStorage.getItem('tt.bt.spread') as any) || 'fixed');
  const [fills, setFills] = useState<'bars' | 'ticks'>(() => (localStorage.getItem('tt.bt.fills') as any) || 'bars');
  useEffect(() => { localStorage.setItem('tt.bt.spread', spreadMode); localStorage.setItem('tt.bt.fills', fills); }, [spreadMode, fills]);
  const first = Object.keys(RULE_TEMPLATES)[0]!;
  const [json, setJson] = useState(() => localStorage.getItem('tt.bt.rules') || JSON.stringify(RULE_TEMPLATES[first], null, 2));
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<Result | null>(null);
  const [ranWith, setRanWith] = useState('');
  const signature = `${sym}|${timeframe}|${days}|${magnifier}|${spreadMode}|${fills}|${json}`;
  useEffect(() => { localStorage.setItem('tt.bt.rules', json); }, [json]);
  useEffect(() => setSym(symbol), [symbol]);

  const run = async () => {
    let strategy: any;
    try { strategy = JSON.parse(json); } catch (e) { toast(`Strategy JSON: ${(e as Error).message}`, 'bad'); return; }
    strategy.magnifier = magnifier;
    strategy.spread_mode = spreadMode;
    strategy.fills = fills;
    setBusy(true);
    try {
      const now = Date.now();
      const r = await api<any>('/backtest', { json: { account_id: acc, symbol: sym, timeframe, from_ms: now - days * 86_400_000, to_ms: now, strategy } });
      setRanWith(signature);
      setRes({ metrics: r.metrics, trades: r.trades, equity: r.equity, costs: r.costs,
        info: `${r.bars} bars${r.minute_bars ? ` + ${r.minute_bars} one-minute bars (magnifier)` : ''}, ${r.elapsed_ms} ms · ${realismLine(r.realism)}` });
    } catch (e) { toast(`Backtest: ${(e as Error).message}`, 'bad'); } finally { setBusy(false); }
  };

  return (
    <div className="bt-tab">
      <div className="panel-bar wrap">
        <input aria-label="Backtest symbol" value={sym} onChange={(e) => setSym(e.target.value.toUpperCase())} style={{ width: 90 }} />
        <select aria-label="Backtest timeframe" value={timeframe} onChange={(e) => setTimeframe(e.target.value)}>{['1', '5', '15', '30', '60', '240', '1D'].map((t) => <option key={t}>{t}</option>)}</select>
        <label className="inline">Days <input type="number" min={1} max={365} value={days} onChange={(e) => setDays(Math.max(1, Math.min(365, Math.floor(Number(e.target.value)) || 1)))} style={{ width: 60 }} /></label>
        <label className="inline"><input type="checkbox" checked={magnifier} onChange={(e) => setMagnifier(e.target.checked)} /> Bar magnifier</label>
        <select aria-label="Spread mode" value={spreadMode} onChange={(e) => setSpreadMode(e.target.value as any)} title="Variable: each entry pays the spread stored for that time (quotes, else an hour-of-day profile, else the fixed spread)"><option value="fixed">Fixed spread</option><option value="variable">Variable spread</option></select>
        <select aria-label="Fill mode" value={fills} onChange={(e) => setFills(e.target.value as any)} title="Real ticks: stop and target filled tick by tick from stored ticks (Data manager backfill); bars elsewhere"><option value="bars">Bar fills</option><option value="ticks">Real-tick fills</option></select>
        <select aria-label="Rule strategy template" value="" onChange={(e) => e.target.value && setJson(JSON.stringify(RULE_TEMPLATES[e.target.value], null, 2))}>
          <option value="">Template…</option>{Object.keys(RULE_TEMPLATES).map((k) => <option key={k}>{k}</option>)}
        </select>
        <button className="primary" disabled={busy || !acc} onClick={run}>{busy ? 'Running…' : 'Run backtest'}</button>
      </div>
      <textarea aria-label="Rule strategy JSON" className="json-edit" spellCheck={false} value={json} onChange={(e) => setJson(e.target.value)} />
      <div className="muted">Costs you can add to the strategy: spread, commission_per_lot, slippage (price units), swap_long and swap_short (per lot per night, negative = you pay), triple_swap_weekday (2 = Wednesday).</div>
      <DataSourceLine acc={acc ?? ''} sym={sym} days={days} />
      <Optimizer json={json} setJson={setJson} ctx={{ acc: acc ?? '', sym, timeframe, days, magnifier }} />
      <RulesResearch json={json} ctx={{ acc: acc ?? '', sym, timeframe, days }} />
      {res && ranWith !== signature && <div className="muted small-note" role="status">Settings changed since this result — it is from the previous run. Run the backtest again for the current settings.</div>}
      {res && <ResultView r={res} />}
      <ForwardTests />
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
      // tile.table()/tile.chart() expand onto the plot channel before PineTS (lib/pineTileSyntax);
      // a malformed tile call throws here and is shown, nothing runs half-expanded.
      const result = await chart.runScript(expandTileCalls(src).source);
      // failed re-run: the old script is already removed above, so its tiles must not linger
      if (!result.ok) { attached.current = null; clearTiles(); setErr(String(result.error?.message ?? result.error ?? 'script failed')); return; }
      attached.current = result;
      const run = result.run;
      // Pine Tiles: tile:-titled plots land in the bottom-panel Tiles tab (snapshot of this run)
      publishTilesFromPlots(run?.plots ?? {}, run?.title ?? ''); // coalesced: rapid re-runs build tiles once, latest wins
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
    } catch (e) { attached.current = null; clearTiles(); setErr((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="bt-tab">
      <div className="panel-bar wrap">
        <select aria-label="Pine library" value="" onChange={(e) => { const t = PINE_TEMPLATES.find((x) => x.id === e.target.value); if (t) setSrc(t.source); }}>
          <option value="">Library…</option>
          <optgroup label="Strategies">{PINE_TEMPLATES.filter((t) => t.kind === 'strategy').map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</optgroup>
          <optgroup label="Indicators">{PINE_TEMPLATES.filter((t) => t.kind === 'indicator').map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</optgroup>
        </select>
        <span className="muted">Ctrl+Enter runs on the active chart</span>
        <button onClick={() => { attached.current?.remove?.(); attached.current = null; setRes(null); clearTiles(); }}>Remove from chart</button>
        <button className="primary" disabled={busy} onClick={run}>{busy ? 'Running…' : 'Add to chart'}</button>
      </div>
      <div className="pine-wrap"><PineEditor value={src} onChange={setSrc} onRun={run} /></div>
      <PineRepaintCheck src={src} />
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
      <div className="seg tabs" role="group" aria-label="Strategy tester mode"><button type="button" aria-pressed={tab === 'pine'} className={tab === 'pine' ? 'on' : ''} onClick={() => setTab('pine')}>Pine editor</button><button type="button" aria-pressed={tab === 'rules'} className={tab === 'rules' ? 'on' : ''} onClick={() => setTab('rules')}>Rule backtest (engine)</button></div>
      {body}
    </div>
  );
}
