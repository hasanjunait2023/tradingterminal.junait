// Journal > What-if: his closed trades replayed on M1 bars with other exit rules (presets or his own), set beside
// what he actually did: per trade, totals, by setup and session, and an equity comparison line. The engine does the
// replay (POST /journal/whatif, tt_engine/whatif.py) as one heavy job; nothing here touches an order.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api';
import { toast } from '../lib/store';
import { BLANK_FORM, describe, equityLines, fmtPct, fmtR, formToRules, rTone, STATUS_TEXT, type CustomForm, type WiReport, type WiRules } from './whatIfRules';
import './whatif.css';

const PERIODS: [string, string][] = [['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last 12 months'], ['all', 'All time']];
const since = (p: string) => (p === 'all' ? 0 : Date.now() - Number(p) * 86_400_000);
const fmtDT = (ms: number) => new Date(ms).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const LINE_CLASS = ['wi-l1', 'wi-l2', 'wi-l3', 'wi-l4'];

export function WhatIfTab({ source }: { source: string }) {
  const [presets, setPresets] = useState<WiRules[]>([]);
  const [picked, setPicked] = useState<string[]>(['BE at 1R', 'TP 2R fixed']);
  const [custom, setCustom] = useState<CustomForm | null>(null);
  const [period, setPeriod] = useState('90');
  const [session, setSession] = useState('');
  const [side, setSide] = useState('');
  const [setup, setSetup] = useState('');
  const [spread, setSpread] = useState('0');
  const [fallback, setFallback] = useState('');
  const [busy, setBusy] = useState(false);
  const [rep, setRep] = useState<WiReport | null>(null);
  const [err, setErr] = useState('');

  useEffect(() => { api<{ presets: WiRules[] }>('/journal/whatif/presets').then((r) => setPresets(r.presets || [])).catch(() => {}); }, []);
  useEffect(() => { setRep(null); }, [source]);

  const togglePreset = (name: string) => setPicked((p) => (p.includes(name) ? p.filter((x) => x !== name) : [...p, name].slice(-4)));

  async function run() {
    const sets: WiRules[] = presets.filter((p) => picked.includes(p.name || ''));
    if (custom) {
      const c = formToRules(custom);
      if (c.error) { setErr(c.error); return; }
      sets.push(c.rules!);
    }
    if (!sets.length) { setErr('Pick a preset or fill the custom rule set'); return; }
    if (sets.length > 4) { setErr('Up to 4 rule sets at once'); return; }
    const sp = Number(spread || 0), fb = fallback.trim() ? Number(fallback) : null;
    if (!Number.isFinite(sp) || sp < 0) { setErr('Fixed spread is pips, 0 or more'); return; }
    if (fb != null && (!Number.isFinite(fb) || fb <= 0)) { setErr('Fallback 1R is pips above 0, or empty'); return; }
    setErr('');
    setBusy(true);
    try {
      const body = { rules: sets, since: since(period), spread_pips: sp, fallback_risk_pips: fb,
        filters: { account_id: source || null, session: session || null, side: side || null, setup: setup || null } };
      setRep(await api<WiReport>('/journal/whatif', { json: body }));
    } catch (e: any) {
      const m = String(e.message || e);
      setErr(/429|still running/.test(m) ? 'Another heavy job (optimisation, Monte Carlo, import) is running. Try again when it ends.' : m);
      if (!/429|still running/.test(m)) toast(`What-if: ${m}`, 'bad');
    } finally { setBusy(false); }
  }

  const setups = useMemo(() => [...new Set((rep?.by_setup || []).map((g) => g.key))], [rep]);

  return (
    <div className="jr-pad wi">
      <div className="jr-toolbar wi-toolbar">
        <div className="chips" role="group" aria-label="Rule set presets">
          {presets.map((p) => (
            <button key={p.name} aria-pressed={picked.includes(p.name || '')} className={picked.includes(p.name || '') ? 'on' : ''}
              title={describe(p)} onClick={() => togglePreset(p.name || '')}>{p.name}</button>
          ))}
          <button aria-pressed={!!custom} className={custom ? 'on' : ''} onClick={() => setCustom(custom ? null : { ...BLANK_FORM })}>Custom</button>
        </div>
        <label className="inline">Period
          <select aria-label="Period" value={period} onChange={(e) => setPeriod(e.target.value)}>{PERIODS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
        </label>
        <label className="inline">Session
          <select aria-label="Session" value={session} onChange={(e) => setSession(e.target.value)}>
            <option value="">All</option><option>Asia</option><option>London</option><option>New York</option>
          </select>
        </label>
        <label className="inline">Side
          <select aria-label="Side" value={side} onChange={(e) => setSide(e.target.value)}><option value="">Both</option><option value="buy">Buys</option><option value="sell">Sells</option></select>
        </label>
        <label className="inline">Setup
          <input aria-label="Setup filter" list="wi-setups" placeholder="all" value={setup} onChange={(e) => setSetup(e.target.value)} />
          <datalist id="wi-setups">{setups.map((s) => <option key={s} value={s} />)}</datalist>
        </label>
        <label className="inline" title="Used for a sell's exits when no stored ticks cover the trade">Fixed spread
          <input aria-label="Fixed spread pips" className="wi-num" inputMode="decimal" value={spread} onChange={(e) => setSpread(e.target.value)} /> pips
        </label>
        <label className="inline" title="For trades whose stop loss the terminal never saw (placed in MT5): 1R in pips">Fallback 1R
          <input aria-label="Fallback 1R pips" className="wi-num" inputMode="decimal" placeholder="none" value={fallback} onChange={(e) => setFallback(e.target.value)} /> pips
        </label>
        <span className="jr-spacer" />
        <button className="primary" onClick={run} disabled={busy}>{busy ? 'Replaying…' : 'Run what-if'}</button>
      </div>
      {custom && <CustomRules f={custom} set={setCustom} />}
      {err && <p className="bad jr-note" role="alert">{err}</p>}
      {!rep && !err && <p className="muted jr-note">Replays each closed trade of this source on one-minute bars with the rule sets you pick and compares them with what you did. Same entry and size; a bar that touches both the stop and the target counts as the stop.</p>}
      {rep && <Result rep={rep} />}
    </div>
  );
}

function CustomRules({ f, set }: { f: CustomForm; set: (f: CustomForm) => void }) {
  const u = (patch: Partial<CustomForm>) => set({ ...f, ...patch });
  return (
    <fieldset className="wi-custom" aria-label="Custom rule set">
      <label>Name<input value={f.name} maxLength={40} onChange={(e) => u({ name: e.target.value })} /></label>
      <label>Stop loss
        <span className="wi-pair"><select aria-label="Stop loss mode" value={f.sl_mode} onChange={(e) => u({ sl_mode: e.target.value as CustomForm['sl_mode'] })}>
          <option value="actual">Yours</option><option value="r">In R</option><option value="pips">In pips</option></select>
        {f.sl_mode !== 'actual' && <input aria-label="Stop loss value" className="wi-num" inputMode="decimal" value={f.sl_value} onChange={(e) => u({ sl_value: e.target.value })} />}</span>
      </label>
      <label>Take profit
        <span className="wi-pair"><select aria-label="Take profit mode" value={f.tp_mode} onChange={(e) => u({ tp_mode: e.target.value as CustomForm['tp_mode'] })}>
          <option value="actual">Yours</option><option value="none">None</option><option value="r">In R</option><option value="pips">In pips</option></select>
        {(f.tp_mode === 'r' || f.tp_mode === 'pips') && <input aria-label="Take profit value" className="wi-num" inputMode="decimal" value={f.tp_value} onChange={(e) => u({ tp_value: e.target.value })} />}</span>
      </label>
      <label>Break-even
        <span className="wi-pair"><input type="checkbox" aria-label="Break-even on" checked={f.be_on} onChange={(e) => u({ be_on: e.target.checked })} />
        {f.be_on && <>at <input aria-label="Break-even trigger R" className="wi-num" value={f.be_r} onChange={(e) => u({ be_r: e.target.value })} />R + <input aria-label="Break-even offset pips" className="wi-num" value={f.be_offset} onChange={(e) => u({ be_offset: e.target.value })} /> pips</>}</span>
      </label>
      <label>Trailing
        <span className="wi-pair"><select aria-label="Trailing mode" value={f.trail} onChange={(e) => u({ trail: e.target.value as CustomForm['trail'] })}>
          <option value="off">Off</option><option value="pips">Pips</option><option value="atr">ATR multiple</option></select>
        {f.trail !== 'off' && <input aria-label="Trailing value" className="wi-num" inputMode="decimal" value={f.trail_value} onChange={(e) => u({ trail_value: e.target.value })} />}
        {f.trail === 'atr' && <select aria-label="ATR timeframe" value={f.trail_tf} onChange={(e) => u({ trail_tf: e.target.value })}>{['1', '5', '15', '30', '60', '240'].map((t) => <option key={t} value={t}>M{t}</option>)}</select>}</span>
      </label>
      <label>Time stop (hours)<input aria-label="Time stop hours" className="wi-num" placeholder="off" value={f.time_stop} onChange={(e) => u({ time_stop: e.target.value })} /></label>
      <label>Exit
        <span className="wi-pair"><select aria-label="Exit mode" value={f.exit} onChange={(e) => u({ exit: e.target.value as CustomForm['exit'] })}>
          <option value="actual">Else at your exit</option><option value="rules">Only by the rules</option></select>
        {f.exit === 'rules' && <>up to <input aria-label="Horizon hours" className="wi-num" value={f.horizon} onChange={(e) => u({ horizon: e.target.value })} />h</>}</span>
      </label>
    </fieldset>
  );
}

function Result({ rep }: { rep: WiReport }) {
  const n = rep.alts.length;
  const c = rep.counts;
  const lines = useMemo(() => equityLines(rep.equity, n, 640, 180), [rep, n]);
  const rows = [{ name: 'What you did', s: rep.actual, money: rep.money.actual, cls: 'wi-l0' }, ...rep.alts.map((a, i) => ({ name: a.name || `Rule set ${i + 1}`, s: a, money: rep.money.alts[i], cls: LINE_CLASS[i] }))];
  return (
    <>
      <p className="wi-counts" data-testid="wi-counts">
        {c.trades} closed trade{c.trades === 1 ? '' : 's'}: <b>{c.used}</b> replayed
        {c.no_data ? <>, <span className="warn">{c.no_data} no data</span> (left out)</> : null}
        {c.no_stop ? <>, <span className="warn">{c.no_stop} no stop</span> (left out; set a fallback 1R)</> : null}
        {rep.limited ? <>, newest 500 only</> : null}.
        <span className="muted"> Spread: {rep.spread?.source === 'stored' ? 'stored ticks' : rep.spread?.source === 'mixed' ? 'stored ticks where kept, else fixed' : `fixed ${rep.spread?.fixed_pips ?? 0} pips`}.</span>
      </p>
      <table className="wi-sum">
        <thead><tr><th>Rules</th><th>Trades</th><th>Net R</th><th>Win rate</th><th>Expectancy</th><th>Max DD</th><th>Profit factor</th><th title="R times each trade's 1R in money (trades with a known 1R)">Money</th></tr></thead>
        <tbody>{rows.map((r, i) => (
          <tr key={i}>
            <td><span className={`wi-swatch ${r.cls}`} aria-hidden="true" />{r.name}{i > 0 && <div className="muted wi-desc">{describe(rep.rules[i - 1]!)}</div>}</td>
            <td>{r.s.trades}</td><td className={rTone(r.s.net_r)}>{fmtR(r.s.net_r)}</td><td>{fmtPct(r.s.win_rate)}</td>
            <td className={rTone(r.s.expectancy_r)}>{fmtR(r.s.expectancy_r)}</td><td>{fmtR(r.s.max_dd_r ? -r.s.max_dd_r : 0)}</td>
            <td>{r.s.profit_factor == null ? '—' : r.s.profit_factor.toFixed(2)}</td>
            <td className={rTone(r.money)}>{rep.money.trades ? (r.money ?? 0).toFixed(2) : '—'}</td>
          </tr>
        ))}</tbody>
      </table>

      <section className="wi-chart" aria-label="Equity in R: what you did against each rule set">
        <h4>Equity in R, trade by trade</h4>
        {rep.equity.length ? (
          <svg viewBox="0 0 640 180" preserveAspectRatio="none" role="img" aria-label={rows.map((r) => `${r.name} ${fmtR(r.s.net_r)}`).join(', ')}>
            <line x1="0" x2="640" y1={lines.zeroY} y2={lines.zeroY} className="wi-zero" />
            {lines.alts.map((pts, i) => <polyline key={i} points={pts} className={`wi-line ${LINE_CLASS[i]}`} />)}
            <polyline points={lines.actual} className="wi-line wi-l0" />
          </svg>
        ) : <p className="muted jr-note">No replayed trades to draw.</p>}
        <div className="wi-legend">{rows.map((r, i) => <span key={i}><span className={`wi-swatch ${r.cls}`} />{r.name}</span>)}<span className="muted">{fmtR(lines.min)} to {fmtR(lines.max)}</span></div>
      </section>

      <div className="wi-cols">
        <Groups title="By setup" rows={rep.by_setup} names={rows.slice(1).map((r) => r.name)} />
        <Groups title="By session (UTC)" rows={rep.by_session} names={rows.slice(1).map((r) => r.name)} />
      </div>

      <h4 className="wi-h">Trades</h4>
      <div className="wi-scroll">
        <table className="wi-trades">
          <thead><tr><th>Opened</th><th>Symbol</th><th>Side</th><th>Setup</th><th>You</th>{rows.slice(1).map((r, i) => <th key={i}>{r.name}</th>)}</tr></thead>
          <tbody>{rep.trades.slice(0, 300).map((t) => (
            <tr key={t.key} className={t.status !== 'ok' ? 'wi-out' : ''}>
              <td>{fmtDT(t.open_ms)}</td><td>{t.symbol}</td><td className={t.side === 'buy' ? 'good' : 'bad'}>{t.side}</td><td>{t.setup}</td>
              <td className={rTone(t.actual_r)}>{t.status === 'ok' ? fmtR(t.actual_r) : <span className="warn">{STATUS_TEXT[t.status] || t.status}</span>}</td>
              {t.alts.map((a, i) => (
                <td key={i} className={rTone(a.r)} title={a.status === 'ok' ? `${a.reason}${a.same_bar ? ' (stop and target in one bar: stop counted)' : ''}${a.assumed_stop ? ', assumed stop' : ''}` : a.detail}>
                  {a.status === 'ok' ? <>{fmtR(a.r)}<span className="muted wi-why"> {a.reason}{a.same_bar ? ' *' : ''}</span></> : <span className="muted">{STATUS_TEXT[a.status] || a.status}</span>}
                </td>
              ))}
            </tr>
          ))}</tbody>
        </table>
      </div>
      <p className="muted jx-small">{rep.notes.r}. {rep.notes.same_bar}; * marks such a bar. {rep.notes.entry_minute}. {rep.notes.spread}. Sessions: {rep.notes.sessions}.</p>
    </>
  );
}

function Groups({ title, rows, names }: { title: string; rows: WiReport['by_setup']; names: string[] }) {
  return (
    <div>
      <h4>{title}</h4>
      <table className="wi-group">
        <thead><tr><th /><th>Trades</th><th>You</th>{names.map((n, i) => <th key={i}>{n}</th>)}</tr></thead>
        <tbody>{rows.length ? rows.map((g) => (
          <tr key={g.key}><td>{g.key}</td><td>{g.trades}</td><td className={rTone(g.actual_net_r)}>{fmtR(g.actual_net_r)}</td>
            {g.alt_net_r.map((v, i) => <td key={i} className={rTone(v)} title={`${fmtR(g.diff_r[i])} against what you did`}>{fmtR(v)}</td>)}</tr>
        )) : <tr><td colSpan={3 + names.length} className="muted">No trades</td></tr>}</tbody>
      </table>
    </div>
  );
}
