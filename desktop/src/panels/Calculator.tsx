// Calculator: plan a trade before you take it. Balance, risk, entry (live), stop (ATR or % presets),
// up to 4 targets, leverage, commission and the broker's stop-out level go in; the engine works out
// the lot, risk, reward, margin, break-even, stop-out price and an "if price goes to" table.
// Nothing is sent from here: "Send to order form" fills the ticket, where you still press Buy/Sell.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, contract } from '../lib/api';
import { drawPlan } from '../lib/chartBridge';
import { setState, toast, useApp } from '../lib/store';
import { StaleNote, loadError } from './PanelState';

interface Plan {
  ok: boolean; message?: string; volume: number; currency: string; balance: number; leverage: number; risk_money: number; risk_pct: number;
  reward_money: number | null; reward_risk: number | null; targets: { price: number; pct: number; gain: number; r: number }[];
  commission: number; notional: number; margin: number; margin_pct: number; break_even: number; stop_out: number | null;
  stop_out_beyond_sl_pct: number | null; sl_pips: number; pip_value: number; table: { level: string; price: number; pnl: number; balance_pct: number; margin_pct: number | null }[];
  warnings: string[];
}
interface Target { price: string; pct: string }

const store = (k: string, d: string) => localStorage.getItem(`tt.calc.${k}`) ?? d;
const keep = (k: string, v: string) => localStorage.setItem(`tt.calc.${k}`, v);

export function Calculator() {
  const acc = useApp((s) => s.activeAccount);
  const account = useApp((s) => s.accounts[s.activeAccount]);
  const symbol = useApp((s) => s.activeSymbol);
  const quote = useApp((s) => s.quotes[`${s.activeAccount}|${s.activeSymbol}`]);
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [balance, setBalance] = useState('');
  const [riskMode, setRiskMode] = useState<'pct' | 'money'>(() => (store('riskMode', 'pct') as any));
  const [risk, setRisk] = useState(() => store('risk', String(account?.risk.risk_per_trade_pct ?? 1)));
  const [live, setLive] = useState(true);
  const [entry, setEntry] = useState('');
  const [sl, setSl] = useState('');
  const [targets, setTargets] = useState<Target[]>([{ price: '', pct: '100' }]);
  const [leverage, setLeverage] = useState('');
  const [commission, setCommission] = useState(() => store(`comm.${symbol}`, '0'));
  const [stopOut, setStopOut] = useState(() => store(`so.${acc}`, '0'));
  const [atr, setAtr] = useState<number | null>(null);
  const [digits, setDigits] = useState(2);
  const [digitsErr, setDigitsErr] = useState('');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [err, setErr] = useState('');

  useEffect(() => { keep('riskMode', riskMode); keep('risk', risk); }, [riskMode, risk]);
  useEffect(() => { keep(`comm.${symbol}`, commission); }, [commission, symbol]);
  useEffect(() => { if (acc) keep(`so.${acc}`, stopOut); }, [stopOut, acc]);
  useEffect(() => { setCommission(store(`comm.${symbol}`, '0')); }, [symbol]);

  // instrument digits and a 14-period ATR on the chart's timeframe, for the stop presets
  const tf = useApp((s) => s.activeTimeframe);
  useEffect(() => {
    if (!acc || !symbol) return;
    contract.instrument(acc, symbol).then((i) => { setDigits(i.instrument.digits ?? 5); setDigitsErr(''); })
      .catch((e) => setDigitsErr(loadError(`Price digits for ${symbol}`, e)));
    api<any[]>(`/bars?account_id=${encodeURIComponent(acc)}&symbol=${encodeURIComponent(symbol)}&timeframe=${encodeURIComponent(tf)}&limit=60`).then((b) => {
      if (b.length < 16) return setAtr(null);
      const tr = b.slice(1).map((x, i) => Math.max(x.high - x.low, Math.abs(x.high - b[i].close), Math.abs(x.low - b[i].close)));
      let a = tr.slice(0, 14).reduce((s, v) => s + v, 0) / 14;
      for (const v of tr.slice(14)) a = (a * 13 + v) / 14;
      setAtr(a);
    }).catch(() => setAtr(null));
  }, [acc, symbol, tf]);

  // live entry throttled to 1s: ticks must not re-render the panel or spam /plan
  const [liveEntry, setLiveEntry] = useState<number | null>(null);
  const liveAt = useRef(0);
  useEffect(() => {
    const v = quote ? (side === 'buy' ? quote.ask : quote.bid) : null;
    const now = Date.now();
    if (v == null || liveEntry == null || now - liveAt.current >= 1000) { liveAt.current = now; setLiveEntry(v); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quote, side]);
  const entryNum = live ? liveEntry : Number(entry) || null;
  const entryRounded = entryNum != null ? Number(entryNum.toFixed(digits)) : null;
  const sign = side === 'buy' ? 1 : -1;
  const fix = (v: number) => v.toFixed(digits);

  const body = useMemo(() => {
    if (!acc || entryRounded == null || !(Number(sl) > 0)) return null;
    const ts = targets.filter((t) => Number(t.price) > 0).map((t) => ({ price: Number(t.price), pct: Number(t.pct) || 100 }));
    const b: any = { account_id: acc, symbol, side, entry: entryRounded, sl: Number(sl), targets: ts, commission_per_lot: Number(commission) || 0, stop_out_pct: Number(stopOut) || 0 };
    if (Number(balance) > 0) b.balance = Number(balance);
    if (Number(leverage) >= 1) b.leverage = Math.round(Number(leverage));
    if (riskMode === 'pct') b.risk_pct = Number(risk) || 1; else b.risk_money = Number(risk) || 1;
    return b;
  }, [acc, symbol, side, entryRounded, sl, targets, commission, stopOut, balance, leverage, riskMode, risk]);
  // a live entry moves every tick; recompute at most twice a second
  const key = JSON.stringify(body);
  useEffect(() => {
    if (!body) { setPlan(null); setErr(''); return; }
    const t = setTimeout(() => {
      api<Plan>('/plan', { json: body }).then((p) => { setPlan(p); setErr(p.ok ? '' : p.message || ''); }).catch((e) => { setPlan(null); setErr(e.message); });
    }, 300);
    return () => clearTimeout(t);
  }, [key]);

  const presetSl = (dist: number) => entryRounded != null && setSl(fix(entryRounded - sign * dist));
  const presetTp = (r: number) => {
    if (entryRounded == null || !(Number(sl) > 0)) return;
    const d = Math.abs(entryRounded - Number(sl));
    const next = [...targets];
    next[next.length - 1] = { ...next[next.length - 1]!, price: fix(entryRounded + sign * d * r) };
    setTargets(next);
  };
  const setTarget = (i: number, patch: Partial<Target>) => setTargets(targets.map((t, k) => (k === i ? { ...t, ...patch } : t)));
  const addTarget = () => {
    if (targets.length >= 4) return;
    const share = Math.floor(100 / (targets.length + 1));
    setTargets([...targets.map((t) => ({ ...t, pct: String(share) })), { price: '', pct: String(100 - share * targets.length) }]);
  };

  function toTicket() {
    if (!plan?.ok || entryRounded == null) return;
    // the order form takes one TP: the first target. Any further targets stay here in the calculator.
    const first = plan.targets.length ? plan.targets[0]!.price : null;
    setState({ ticketDraft: { symbol, side, type: live ? 'market' : (side === 'buy' ? (entryRounded < (liveEntry ?? entryRounded) ? 'limit' : 'stop') : (entryRounded > (liveEntry ?? entryRounded) ? 'limit' : 'stop')), price: live ? null : entryRounded, sl: Number(sl), tp: first, volume: plan.volume, at: Date.now() } });
    toast(`Plan sent to the order form: ${side} ${plan.volume} ${symbol}${plan.targets.length > 1 ? `, TP at target 1 (${first}); targets 2 to ${plan.targets.length} stay in the calculator` : ''}`, 'info');
  }
  function copy() {
    if (!plan?.ok) return;
    const lines = [`${side.toUpperCase()} ${symbol} ${plan.volume} lot`, `Entry ${live ? 'market' : entryRounded}`, `SL ${sl} (${plan.sl_pips} pips, -${plan.risk_money} ${plan.currency}, ${plan.risk_pct}%)`,
      ...plan.targets.map((t, i) => `TP${i + 1} ${t.price} (${t.pct}%, +${t.gain}, ${t.r}R)`), `Margin ${plan.margin} · break-even ${plan.break_even}`];
    navigator.clipboard?.writeText(lines.join('\n')).then(() => toast('Plan copied', 'good')).catch(() => toast('Copy failed', 'bad'));
  }

  const slInfo = entryRounded != null && Number(sl) > 0 ? { pct: (Math.abs(entryRounded - Number(sl)) / entryRounded) * 100, atrs: atr ? Math.abs(entryRounded - Number(sl)) / atr : null } : null;
  return (
    <div className="calc">
      <div className="calc-in">
        {digitsErr && <StaleNote message={`${digitsErr} Prices may be rounded to the wrong digits; the engine plan still uses the real instrument.`} />}
        <div className="calc-head"><b>{symbol}</b><span className="muted">{liveEntry != null ? fix(liveEntry) : '—'}</span><span className="muted">{account?.name}</span></div>
        <div className="seg big"><button className={`buy ${side === 'buy' ? 'on' : ''}`} onClick={() => setSide('buy')}>Long</button><button className={`sell ${side === 'sell' ? 'on' : ''}`} onClick={() => setSide('sell')}>Short</button></div>
        <label className="calc-row">Balance<input inputMode="decimal" placeholder={account?.balance != null ? String(account.balance) : 'balance'} value={balance} onChange={(e) => setBalance(e.target.value)} /><span>{account?.currency ?? ''}</span></label>
        <label className="calc-row">Risk<input inputMode="decimal" value={risk} onChange={(e) => setRisk(e.target.value)} />
          <button className="unit" onClick={() => setRiskMode(riskMode === 'pct' ? 'money' : 'pct')}>{riskMode === 'pct' ? '%' : account?.currency ?? '$'}</button></label>
        <label className="calc-row">Entry<input inputMode="decimal" value={live ? (liveEntry != null ? fix(liveEntry) : '') : entry} onChange={(e) => { setLive(false); setEntry(e.target.value); }} />
          <button className={`unit ${live ? 'on' : ''}`} onClick={() => { setLive(!live); if (live && liveEntry != null) setEntry(fix(liveEntry)); }}>● Live</button></label>
        <label className="calc-row sl">Stop loss<input inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value)} />
          <span className="bad">{slInfo ? `${slInfo.pct.toFixed(2)}%${slInfo.atrs != null ? ` · ${slInfo.atrs.toFixed(1)} ATR` : ''}` : ''}</span></label>
        <div className="chips">
          {[1, 1.5, 2].map((m) => <button key={m} disabled={!atr} onClick={() => atr && presetSl(atr * m)}>{m} ATR</button>)}
          {[0.5, 1, 2].map((p) => <button key={p} onClick={() => entryRounded && presetSl((entryRounded * p) / 100)}>{p}%</button>)}
        </div>
        {targets.map((t, i) => (
          <label key={i} className="calc-row tp">{targets.length > 1 ? `Target ${i + 1}` : 'Take profit'}
            <input inputMode="decimal" value={t.price} onChange={(e) => setTarget(i, { price: e.target.value })} />
            {targets.length > 1 && <input className="pct" aria-label={`Target ${i + 1} share`} value={t.pct} onChange={(e) => setTarget(i, { pct: e.target.value })} />}
            {targets.length > 1 && <button className="unit" aria-label="Remove target" onClick={() => setTargets(targets.filter((_, k) => k !== i))}>✕</button>}
          </label>
        ))}
        <div className="chips"><span className="muted">Last target at</span>{[1, 2, 3].map((r) => <button key={r} onClick={() => presetTp(r)}>{r}R</button>)}<button disabled={targets.length >= 4} onClick={addTarget}>+ Add target</button></div>
        <details className="calc-more">
          <summary>Leverage, commission and stop-out</summary>
          <label className="calc-row">Leverage<input inputMode="numeric" placeholder={account?.leverage ? String(account.leverage) : 'account'} value={leverage} onChange={(e) => setLeverage(e.target.value)} /><span>x</span></label>
          <label className="calc-row">Commission / lot<input inputMode="decimal" value={commission} onChange={(e) => setCommission(e.target.value)} /><span>round trip</span></label>
          <label className="calc-row">Stop-out level<input inputMode="decimal" value={stopOut} onChange={(e) => setStopOut(e.target.value)} /><span>% margin level</span></label>
        </details>
      </div>
      <div className="calc-out">
        {err && <div className="bad">✕ {err}</div>}
        {!plan && !err && <div className="placeholder">Set a stop loss to see the lot size, risk and reward.</div>}
        {plan?.ok && (
          <>
            <div className="calc-size"><span className="muted">Position size</span><b>{plan.volume}</b><span>lot</span></div>
            <div className="muted">{plan.notional.toLocaleString()} {plan.currency} position · margin {plan.margin} at {plan.leverage}x ({plan.margin_pct}% of balance)</div>
            <div className="calc-cards">
              <div><span>Risk</span><b className="bad">−{plan.risk_money}</b><small>{plan.risk_pct}% · {plan.sl_pips} pips</small></div>
              <div><span>Reward</span><b className="good">{plan.reward_money != null ? `+${plan.reward_money}` : '—'}</b><small>{plan.reward_money != null ? `${(plan.reward_money / plan.balance * 100).toFixed(2)}%` : 'add a target'}</small></div>
              <div><span>Reward : risk</span><b>{plan.reward_risk ?? '—'}</b><small>net of commission</small></div>
            </div>
            <dl className="calc-facts">
              <dt>Break-even</dt><dd>{plan.break_even}</dd>
              <dt>Pip value</dt><dd>{plan.pip_value} {plan.currency}</dd>
              <dt>Commission</dt><dd>{plan.commission} {plan.currency}</dd>
              <dt>Stop-out</dt><dd>{plan.stop_out ?? 'never on this trade alone'}{plan.stop_out_beyond_sl_pct != null ? ` (${plan.stop_out_beyond_sl_pct}% beyond your stop)` : ''}</dd>
            </dl>
            {plan.warnings.map((w) => <div key={w} className="warn">! {w}</div>)}
            <table className="calc-table">
              <thead><tr><th>If price goes to</th><th>Price</th><th>P/L</th><th>Balance</th><th>On margin</th></tr></thead>
              <tbody>{plan.table.map((r) => (
                <tr key={r.level}><td className={r.pnl > 0 ? 'good' : r.pnl < 0 ? 'bad' : ''}>{r.level}</td><td>{r.price}</td>
                  <td className={r.pnl >= 0 ? 'good' : 'bad'}>{r.pnl > 0 ? '+' : ''}{r.pnl}</td><td>{r.balance_pct > 0 ? '+' : ''}{r.balance_pct}%</td><td>{r.margin_pct != null ? `${r.margin_pct}%` : '—'}</td></tr>
              ))}</tbody>
            </table>
            <div className="calc-actions">
              <button className="primary" onClick={toTicket}>Send to order form</button>
              <button onClick={() => { const tp = plan.targets.length ? plan.targets[plan.targets.length - 1]!.price : null; if (!drawPlan(entryRounded!, Number(sl), tp, plan.balance, plan.risk_pct)) toast('Open a chart to draw the plan', 'info'); }}>Draw on chart</button>
              <button onClick={copy}>Copy</button>
              <button onClick={() => { setSl(''); setTargets([{ price: '', pct: '100' }]); setLive(true); }}>Reset</button>
            </div>
            <div className="muted small-note">Margin is an estimate from contract size, price and leverage. The stop-out price counts this trade alone.</div>
          </>
        )}
      </div>
    </div>
  );
}
