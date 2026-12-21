import { useEffect, useMemo, useRef, useState } from 'react';
import { api, newOrderId } from '../lib/api';
import { toast, useApp } from '../lib/store';

type Side = 'buy' | 'sell';
type OType = 'market' | 'limit' | 'stop';

interface Decision { allowed: boolean; volume: number; entry_price: number | null; risk_money: number; risk_pct: number; reward_risk: number | null; reasons: string[]; warnings: string[] }

export function OrderTicket() {
  const accountId = useApp((s) => s.activeAccount);
  const account = useApp((s) => s.accounts[s.activeAccount]);
  const symbol = useApp((s) => s.activeSymbol);
  const quote = useApp((s) => s.quotes[`${s.activeAccount}|${s.activeSymbol}`]);
  const [side, setSide] = useState<Side>('buy');
  const [type, setType] = useState<OType>('market');
  const [price, setPrice] = useState('');
  const [sl, setSl] = useState('');
  const [tp, setTp] = useState('');
  const [riskPct, setRiskPct] = useState(String(account?.risk.risk_per_trade_pct ?? 1));
  const [decision, setDecision] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const sending = useRef(false);
  const [forKey, setForKey] = useState('');

  const req = useMemo(() => {
    const n = (v: string) => (v.trim() === '' ? null : Number(v));
    return {
      account_id: accountId, symbol, side, type, price: type === 'market' ? null : n(price), sl: n(sl), tp: n(tp),
      risk_pct: Number(riskPct) || undefined,
    };
  }, [accountId, symbol, side, type, price, sl, tp, riskPct]);

  // live risk preview, debounced; stale answers are dropped
  const reqKey = JSON.stringify(req);
  useEffect(() => {
    setDecision(null); // never show or send a lot computed for different inputs
    if (!accountId || (type !== 'market' && !req.price)) return;
    const my = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const d = await api<Decision>('/orders/preview', { json: { ...req, client_order_id: 'preview-00000000' } });
        if (my === seq.current) { setDecision(d); setForKey(reqKey); }
      } catch (e: any) {
        if (my === seq.current) setDecision({ allowed: false, volume: 0, entry_price: null, risk_money: 0, risk_pct: 0, reward_risk: null, reasons: [e.message], warnings: [] });
      }
    }, 250);
    return () => clearTimeout(t);
  }, [req, accountId, type]);

  async function send() {
    if (!decision?.allowed || busy || sending.current || forKey !== reqKey) return;
    sending.current = true;
    if (account?.kind === 'live' && !confirm(`LIVE account ${account.name}: ${side.toUpperCase()} ${decision.volume} ${symbol}, risk ${decision.risk_money} (${decision.risk_pct}%). Send?`)) return;
    setBusy(true);
    try {
      // size by risk at the live price, but never above the lot the trader saw (it can only size down)
      const r = await api('/orders', { json: { ...req, max_volume: decision.volume, client_order_id: newOrderId(), t_ui_ms: Date.now() } });
      if (r.ok) toast(`${side.toUpperCase()} ${r.decision.volume} ${symbol} ${r.status} at ${r.result.fill_price ?? req.price}`, 'good');
      else if (r.status === 'unknown') toast(`Outcome unknown (${r.message}). Check Positions before sending again; new orders stay blocked until it is resolved.`, 'bad');
      else toast(`Not sent: ${[...(r.decision?.reasons || []), r.result?.message, r.message].filter(Boolean).join('; ') || 'rejected'}`, 'bad');
    } catch (e: any) {
      toast(`Order error: ${e.message}`, 'bad');
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }

  const frame = account?.kind === 'live' ? 'ticket live' : account?.kind === 'prop' ? 'ticket prop' : 'ticket demo';
  const digits = quote ? Math.max(2, (String(quote.bid).split('.')[1] || '').length) : 2;
  return (
    <div className={frame}>
      <div className="ticket-head">
        <span className="sym">{symbol}</span>
        <span className="acct" style={{ color: account?.color }}>{account?.name ?? 'no account'} · {account?.kind}</span>
      </div>
      <div className="quotes">
        <button className={`q sell ${side === 'sell' ? 'on' : ''}`} onClick={() => setSide('sell')}>SELL<b>{quote ? quote.bid.toFixed(digits) : '—'}</b></button>
        <span className="spread">{quote ? (quote.ask - quote.bid).toFixed(digits) : ''}</span>
        <button className={`q buy ${side === 'buy' ? 'on' : ''}`} onClick={() => setSide('buy')}>BUY<b>{quote ? quote.ask.toFixed(digits) : '—'}</b></button>
      </div>
      <div className="seg">
        {(['market', 'limit', 'stop'] as OType[]).map((t) => (
          <button key={t} className={type === t ? 'on' : ''} onClick={() => setType(t)}>{t}</button>
        ))}
      </div>
      {type !== 'market' && <label>Price<input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} /></label>}
      <label>Stop loss<input inputMode="decimal" value={sl} onChange={(e) => setSl(e.target.value)} placeholder="required" /></label>
      <label>Take profit<input inputMode="decimal" value={tp} onChange={(e) => setTp(e.target.value)} /></label>
      <label>Risk %<input inputMode="decimal" value={riskPct} onChange={(e) => setRiskPct(e.target.value)} /></label>
      <div className="preview">
        {decision ? (
          <>
            <div>Lot <b>{decision.volume || '—'}</b> · Risk <b>{decision.risk_money}</b> ({decision.risk_pct}%){decision.reward_risk != null && <> · R:R <b>{decision.reward_risk}</b></>}</div>
            {decision.reasons.map((r) => <div key={r} className="bad">✕ {r}</div>)}
            {decision.warnings.map((w) => <div key={w} className="warn">! {w}</div>)}
          </>
        ) : <div className="muted">Enter a stop loss to see size and risk</div>}
      </div>
      <button className={`send ${side}`} disabled={!decision?.allowed || busy || forKey !== reqKey} onClick={send}>
        {busy ? 'Sending…' : `${side === 'buy' ? 'Buy' : 'Sell'} ${decision?.volume || ''} ${symbol}`}
      </button>
    </div>
  );
}
