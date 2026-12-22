import { useEffect, useMemo, useRef, useState } from 'react';
import { api, newOrderId } from '../lib/api';
import { notify, setState, toast, useApp } from '../lib/store';
import { OneClickSettings } from './OneClick';
import { HotkeySettings } from './TradeHotkeys';
import { publishTicketLevels } from './ticketShare';
import { entryMovedMeaningfully, levelsInputKey, levelsNeedEntry } from './tradeRules';
import { SERVER_PREVIEW_DEBOUNCE_MS, localLevelPrice, localPreview, localVsServer, quoteStaleness, type PreviewSpecs } from './ticketPreview';

type Side = 'buy' | 'sell';
type OType = 'market' | 'limit' | 'stop';
type Unit = 'price' | 'pips' | 'money' | 'equity_pct' | 'r';
type SizeBy = 'risk' | 'lots';

interface Decision { allowed: boolean; volume: number; entry_price: number | null; risk_money: number; risk_pct: number; reward_risk: number | null; reasons: string[]; warnings: string[] }
interface Inst {
  pip_size: number; point: number; equity: number | null; leverage: number | null;
  instrument: { digits: number; lot_step: number; min_lot: number; max_lot: number; tick_size: number; tick_value: number; contract_size: number };
}

const UNIT_LABEL: Record<Unit, string> = { price: 'Price', pips: 'Pips', money: 'Money', equity_pct: '% equity', r: 'R' };

/** Order form. Sizes by risk % (default) or by lots; SL/TP in price, pips, money, % of equity or R. */
export function OrderTicket() {
  const accountId = useApp((s) => s.activeAccount);
  const account = useApp((s) => s.accounts[s.activeAccount]);
  const symbol = useApp((s) => s.activeSymbol);
  const quote = useApp((s) => s.quotes[`${s.activeAccount}|${s.activeSymbol}`]);
  const draft = useApp((s) => s.ticketDraft);
  const [mode, setMode] = useState<'regular' | 'oneclick' | 'hotkeys'>(() => (localStorage.getItem('tt.ticket.mode') as any) || 'regular');
  const [side, setSide] = useState<Side>('buy');
  const [type, setType] = useState<OType>('market');
  const [price, setPrice] = useState('');
  const [sizeBy, setSizeBy] = useState<SizeBy>('risk');
  const [lots, setLots] = useState('0.01');
  const [sl, setSl] = useState('');
  const [slUnit, setSlUnit] = useState<Unit>('price');
  const [tp, setTp] = useState('');
  const [tpUnit, setTpUnit] = useState<Unit>('price');
  const [riskPct, setRiskPct] = useState(String(account?.risk.risk_per_trade_pct ?? 1));
  const [decision, setDecision] = useState<Decision | null>(null);
  const [extra, setExtra] = useState<{ margin: number; pip_value: number; sl_pips: number } | null>(null);
  // converted SL/TP prices, tagged with the inputs they were converted from (see levelsKey below)
  const [levels, setLevels] = useState<{ sl: number | null; tp: number | null; err?: string; key: string }>({ sl: null, tp: null, key: '' });
  // a market entry moves every tick: the price the levels were last converted at
  const [anchor, setAnchor] = useState<{ entry: number; n: number; id: string } | null>(null);
  const anchorSeq = useRef(0); // never reused, so an old conversion can't match a new anchor
  const [inst, setInst] = useState<Inst | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const sending = useRef(false);
  const [forKey, setForKey] = useState('');

  useEffect(() => { localStorage.setItem('tt.ticket.mode', mode); }, [mode]);
  // click-to-place on the chart uses these same SL / TP / sizing inputs (memory only)
  useEffect(() => { publishTicketLevels(accountId, symbol, { sl, slUnit, tp, tpUnit, sizeBy, lots, riskPct }); }, [accountId, symbol, sl, slUnit, tp, tpUnit, sizeBy, lots, riskPct]);
  useEffect(() => {
    setInst(null);
    if (accountId && symbol) api<Inst>(`/instrument/${encodeURIComponent(accountId)}/${encodeURIComponent(symbol)}`).then(setInst).catch(() => {});
  }, [accountId, symbol]);

  // a plan sent from the Calculator fills the form; the trader still reviews it and presses Buy/Sell
  useEffect(() => {
    if (!draft || draft.symbol !== symbol) return;
    setMode('regular'); setSide(draft.side); setType(draft.type); setPrice(draft.price != null ? String(draft.price) : '');
    setSl(String(draft.sl)); setSlUnit('price'); setTp(draft.tp != null ? String(draft.tp) : ''); setTpUnit('price');
    if (draft.volume != null) { setSizeBy('lots'); setLots(String(draft.volume)); }
    setState({ ticketDraft: null });
    toast('Plan loaded into the order form', 'info');
  }, [draft, symbol]);

  // money and % of equity need a fixed lot, so they are offered only when sizing by lots
  const units: Unit[] = sizeBy === 'lots' ? ['price', 'pips', 'money', 'equity_pct'] : ['price', 'pips'];
  useEffect(() => { if (!units.includes(slUnit)) setSlUnit('price'); if (![...units, 'r'].includes(tpUnit)) setTpUnit('price'); }, [sizeBy]);

  const entryRef = type === 'market' ? (quote ? (side === 'buy' ? quote.ask : quote.bid) : null) : (Number(price) || null);
  const needEntry = levelsNeedEntry(sl, slUnit, tp, tpUnit);
  // market entry with SL/TP in pips, money, % or R: convert at an anchored price and redo it when the
  // quote has moved meaningfully (>= 1 pip, or 5% of the stop distance); limit/stop use the typed price
  // pip for the move threshold; until the instrument loads, one pip is guessed from the quote's digits
  const pip = inst?.pip_size ?? (quote ? 10 ** -(Math.max(2, (String(quote.bid).split('.')[1] || '').length) - 1) : 0);
  const anchorId = `${accountId}|${symbol}|${side}`;
  const anchorOk = !!anchor && anchor.id === anchorId;
  useEffect(() => {
    if (type !== 'market' || !needEntry || entryRef == null) { if (anchor && (type !== 'market' || !needEntry)) setAnchor(null); return; }
    if (!anchor || !anchorOk || entryMovedMeaningfully(anchor.entry, entryRef, pip, levels.sl)) setAnchor({ entry: entryRef, n: ++anchorSeq.current, id: anchorId });
  }, [type, needEntry, entryRef, pip, levels.sl, anchorId]);
  const convEntry = type === 'market' ? (needEntry ? (anchorOk ? anchor!.entry : null) : entryRef) : entryRef;
  const entryKey = type === 'market' ? (needEntry ? `mkt#${anchorOk ? anchor!.n : 0}` : 'mkt') : `px:${price}`;
  const levelsKey = levelsInputKey({ account: accountId, symbol, sl, slUnit, tp, tpUnit, side, lots, entryKey });
  const levelsFresh = levels.key === levelsKey;
  // turn SL/TP given in pips / money / % / R into prices (at convEntry); the answer is tagged with
  // the inputs it was made for, so a slow answer can never be shown or sent for newer inputs
  useEffect(() => {
    let dead = false;
    const myKey = levelsKey;
    const entry = convEntry;
    const conv = async (val: string, unit: Unit, role: 'sl' | 'tp', slPrice: number | null): Promise<number | null> => {
      const v = Number(val);
      if (val.trim() === '' || !(v > 0)) return null;
      if (unit === 'price') return v;
      if (entry == null) throw new Error('no price yet');
      if (unit === 'r') {
        if (slPrice == null) throw new Error('TP in R needs a stop loss');
        return Number((entry + (side === 'buy' ? 1 : -1) * Math.abs(entry - slPrice) * v).toFixed(digitsRef.current));
      }
      const r = await api<{ price: number }>('/level_price', { json: { account_id: accountId, symbol, side, entry, kind: unit, value: v, volume: Number(lots) || 0, role } });
      return r.price;
    };
    (async () => {
      try {
        const s = await conv(sl, slUnit, 'sl', null);
        const t = await conv(tp, tpUnit, 'tp', s);
        if (!dead) setLevels({ sl: s, tp: t, key: myKey });
      } catch (e: any) { if (!dead) setLevels({ sl: null, tp: null, err: e.message, key: myKey }); }
    })();
    return () => { dead = true; };
  }, [levelsKey, convEntry == null]);

  const req = useMemo(() => {
    const base: any = { account_id: accountId, symbol, side, type, price: type === 'market' ? null : (Number(price) || null), sl: levels.sl, tp: levels.tp };
    if (sizeBy === 'lots') base.volume = Number(lots) || undefined; else base.risk_pct = Number(riskPct) || undefined;
    return base;
  }, [accountId, symbol, side, type, price, levels, sizeBy, lots, riskPct]);

  // live risk preview, debounced; stale answers are dropped
  // the converted levels' input key is part of the request key: a pending or stale conversion is a
  // different request, so nothing is previewed or sent until the levels match the inputs on screen
  const reqKey = JSON.stringify(req) + `#${levels.key}#${levelsFresh ? 'fresh' : 'stale'}`;

  // Instant local preview (UX-01): lot/risk/margin from the last quote + instrument specs,
  // computed synchronously on the keystroke. Preview only — it never enables Send; the server
  // decision for these exact inputs (forKey === reqKey) is the authority and replaces it.
  const specs: PreviewSpecs | null = inst ? { ...inst.instrument, pip_size: inst.pip_size } : null;
  const equity = account?.equity ?? inst?.equity ?? null;
  const localLevel = (val: string, unit: Unit, role: 'sl' | 'tp', slPrice: number | null): number | null => {
    const v = Number(val);
    if (!specs || val.trim() === '' || !(v > 0) || entryRef == null) return null;
    if (unit === 'r') {
      if (slPrice == null) return null;
      return Number((entryRef + (side === 'buy' ? 1 : -1) * Math.abs(entryRef - slPrice) * v).toFixed(inst?.instrument.digits ?? 5));
    }
    return localLevelPrice({ side, entry: entryRef, kind: unit, value: v, volume: Number(lots) || 0, equity: equity ?? 0, role, specs });
  };
  const localSl = localLevel(sl, slUnit, 'sl', null);
  const localTp = localLevel(tp, tpUnit, 'tp', localSl);
  const local = specs && sl.trim() !== '' ? localPreview({
    side, entry: entryRef, sl: localSl, tp: localTp, sizeBy,
    lots: Number(lots) || 0, riskPct: Number(riskPct) || 0,
    maxRiskPct: account?.risk.risk_per_trade_pct ?? null,
    equity, leverage: account?.leverage ?? inst?.leverage ?? null, specs,
  }) : null;
  const serverFresh = !!decision && forKey === reqKey && levelsFresh;
  // 1 s clock so a frozen feed flips the local preview to "stale" even with no new ticks
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNowMs(Date.now()), 1000); return () => clearInterval(t); }, []);
  const quoteAge = quoteStaleness(quote?.time_ms, nowMs);

  useEffect(() => {
    // never show or send a server lot computed for different inputs; the local preview above
    // fills the gap instantly (greyed, "checking…") instead of the old blank box
    setDecision(null); setExtra(null);
    if (!levelsFresh || !accountId || (type !== 'market' && !req.price) || (sizeBy === 'lots' && !req.volume)) return;
    const my = ++seq.current;
    const t = setTimeout(async () => {
      try {
        const d = await api<Decision>('/orders/preview', { json: { ...req, client_order_id: 'preview-00000000' } });
        if (my !== seq.current) return;
        setDecision(d); setForKey(reqKey);
        if (d.volume > 0 && req.sl && d.entry_price) {
          const p = await api('/plan', { json: { account_id: accountId, symbol, side, entry: d.entry_price, sl: req.sl, volume: d.volume } }).catch(() => null);
          if (p?.ok && my === seq.current) setExtra({ margin: p.margin, pip_value: p.pip_value, sl_pips: p.sl_pips });
        }
      } catch (e: any) {
        if (my === seq.current) { setDecision({ allowed: false, volume: 0, entry_price: null, risk_money: 0, risk_pct: 0, reward_risk: null, reasons: [e.message], warnings: [] }); setForKey(reqKey); }
      }
    }, SERVER_PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [reqKey, accountId, type]);

  async function send() {
    if (!decision?.allowed || busy || sending.current || forKey !== reqKey || !levelsFresh) return;
    // the quote may have moved since the levels were converted: never send levels made for an old price
    if (type === 'market' && needEntry && (!anchor || !anchorOk || entryRef == null || entryMovedMeaningfully(anchor.entry, entryRef, pip, levels.sl))) {
      toast('Price moved: SL/TP are being recalculated, check and press again', 'info');
      return;
    }
    sending.current = true;
    try {
      if (account?.kind === 'live' && !confirm(`LIVE account ${account.name}: ${side.toUpperCase()} ${decision.volume} ${symbol}, risk ${decision.risk_money} (${decision.risk_pct}%). Send?`)) return;
      setBusy(true);
      // size by risk at the live price, but never above the lot the trader saw (it can only size down)
      const body = sizeBy === 'risk' ? { ...req, max_volume: decision.volume } : req;
      const r = await api('/orders', { json: { ...body, client_order_id: newOrderId(), t_ui_ms: Date.now() } });
      if (r.ok) {
        const msg = `${side.toUpperCase()} ${r.decision.volume} ${symbol} ${r.status} at ${r.result.fill_price ?? req.price}`;
        toast(msg, 'good'); notify('fill', msg, 'good');
      } else if (r.status === 'unknown') toast(`Outcome unknown (${r.message}). Check Positions before sending again; new orders stay blocked until it is resolved.`, 'bad');
      else toast(`Not sent: ${[...(r.decision?.reasons || []), r.result?.message, r.message].filter(Boolean).join('; ') || 'rejected'}`, 'bad');
    } catch (e: any) {
      toast(`Order error: ${e.message}`, 'bad');
    } finally {
      setBusy(false);
      sending.current = false;
    }
  }

  const frame = account?.kind === 'live' ? 'ticket live' : account?.kind === 'prop' ? 'ticket prop' : 'ticket demo';
  const digits = inst?.instrument.digits ?? (quote ? Math.max(2, (String(quote.bid).split('.')[1] || '').length) : 2);
  const digitsRef = useRef(digits);
  digitsRef.current = digits;
  const step = (setter: (v: string) => void, cur: string, unit: Unit, dir: 1 | -1, base?: number | null) => {
    const inc = unit === 'price' ? (inst?.pip_size ?? 10 ** -digits) : unit === 'pips' ? 1 : unit === 'r' ? 0.5 : unit === 'money' ? 5 : 0.1;
    const start = Number(cur) || (unit === 'price' ? (base ?? 0) : 0);
    const v = Math.max(0, start + dir * inc);
    setter(unit === 'price' ? v.toFixed(digits) : String(Math.round(v * 100) / 100));
  };
  const lotStep = inst?.instrument.lot_step ?? 0.01;
  const spread = quote ? quote.ask - quote.bid : null;
  return (
    <div className={frame}>
      <div className="ticket-head">
        <span className="sym">{symbol}</span>
        <span className="acct" style={{ color: account?.color }}>{account?.name ?? 'no account'} · {account?.kind}</span>
      </div>
      <div className="seg small">
        <button className={mode === 'regular' ? 'on' : ''} onClick={() => setMode('regular')}>Regular form</button>
        <button className={mode === 'oneclick' ? 'on' : ''} onClick={() => setMode('oneclick')}>One-click</button>
        <button className={mode === 'hotkeys' ? 'on' : ''} onClick={() => setMode('hotkeys')}>Hotkeys</button>
      </div>
      <div className="quotes">
        <button className={`q sell ${side === 'sell' ? 'on' : ''}`} onClick={() => setSide('sell')}>SELL<b>{quote ? quote.bid.toFixed(digits) : '—'}</b></button>
        <span className="spread" title="spread">{spread != null ? `${spread.toFixed(digits)}${inst ? ` · ${(spread / inst.pip_size).toFixed(1)} pips` : ''}` : ''}</span>
        <button className={`q buy ${side === 'buy' ? 'on' : ''}`} onClick={() => setSide('buy')}>BUY<b>{quote ? quote.ask.toFixed(digits) : '—'}</b></button>
      </div>
      {mode === 'hotkeys' ? <HotkeySettings /> : mode === 'oneclick' ? <OneClickSettings /> : (
        <>
          <div className="seg">
            {(['market', 'limit', 'stop'] as OType[]).map((t) => (
              <button key={t} className={type === t ? 'on' : ''} onClick={() => setType(t)}>{t}</button>
            ))}
          </div>
          {type !== 'market' && (
            <Field label="Price" value={price} onChange={setPrice}
              onStep={(d) => step(setPrice, price, 'price', d, quote ? (side === 'buy' ? quote.ask : quote.bid) : null)} />
          )}
          <div className="seg small">
            <button className={sizeBy === 'risk' ? 'on' : ''} onClick={() => setSizeBy('risk')}>Size by risk %</button>
            <button className={sizeBy === 'lots' ? 'on' : ''} onClick={() => setSizeBy('lots')}>Fixed lots</button>
          </div>
          {sizeBy === 'risk'
            ? <Field label="Risk %" value={riskPct} onChange={setRiskPct} onStep={(d) => setRiskPct(String(Math.max(0.05, Math.round(((Number(riskPct) || 0) + d * 0.25) * 100) / 100)))} />
            : <Field label="Lots" value={lots} onChange={setLots} onStep={(d) => setLots(Math.max(lotStep, Math.round(((Number(lots) || 0) + d * lotStep) / lotStep) * lotStep).toFixed(2))} />}
          <Field label="Stop loss" value={sl} onChange={setSl} placeholder="required" unit={slUnit} units={units} onUnit={setSlUnit}
            hint={slUnit !== 'price' ? (levelsFresh && levels.sl ? levels.sl.toFixed(digits) : localSl ? `~${localSl.toFixed(digits)}` : undefined) : undefined}
            onStep={(d) => step(setSl, sl, slUnit, d, entryRef)} />
          <Field label="Take profit" value={tp} onChange={setTp} unit={tpUnit} units={[...units, 'r']} onUnit={setTpUnit}
            hint={tpUnit !== 'price' ? (levelsFresh && levels.tp ? levels.tp.toFixed(digits) : localTp ? `~${localTp.toFixed(digits)}` : undefined) : undefined}
            onStep={(d) => step(setTp, tp, tpUnit, d, entryRef)} />
          <div className="preview">
            {levelsFresh && levels.err && <div className="bad">✕ {levels.err}</div>}
            {serverFresh && decision ? (
              <>
                <div>Lot <b>{decision.volume || '—'}</b> · Risk <b>{decision.risk_money}</b> ({decision.risk_pct}%){decision.reward_risk != null && <> · R:R <b>{decision.reward_risk}</b></>}</div>
                {extra
                  ? <div className="muted">Margin ≈ {extra.margin} · pip {extra.pip_value} · SL {extra.sl_pips} pips</div>
                  : local?.ok && <div className="muted">Margin ≈ {local.margin ?? '—'} · pip {local.pipValue} · SL {local.slPips} pips</div>}
                {local?.ok && localVsServer(local, decision) === 'differs' && decision.volume > 0 &&
                  <div className="muted">Server size differs from the instant estimate — server numbers shown</div>}
                {decision.reasons.map((r) => <div key={r} className="bad">✕ {r}</div>)}
                {decision.warnings.map((w) => <div key={w} className="warn">! {w}</div>)}
              </>
            ) : local?.ok ? (
              <div className="muted" aria-live="off">
                <div>Lot <b>~{local.volume}</b> · Risk <b>~{local.riskMoney}</b> ({local.riskPct}%){local.rewardRisk != null && <> · R:R <b>{local.rewardRisk}</b></>}</div>
                <div>Margin ≈ {local.margin ?? '—'} · pip {local.pipValue} · SL {local.slPips} pips</div>
                {local.cappedRiskPct && <div className="warn">! sized at the {account?.risk.risk_per_trade_pct}% per-trade ceiling</div>}
                {quoteAge.stale
                  ? <div className="warn">! stale price{Number.isFinite(quoteAge.ageMs) ? ` (${Math.round(quoteAge.ageMs / 1000)}s old)` : ''} — estimate only, checking…</div>
                  : quoteAge.warn
                    ? <div className="warn">! last price {(quoteAge.ageMs / 1000).toFixed(1)}s old — checking…</div>
                    : <div>checking…</div>}
              </div>
            ) : local && !local.ok && specs ? (
              <div className="muted">{local.problem}{levelsFresh ? '' : ' · checking…'}</div>
            ) : <div className="muted">Enter a stop loss to see size and risk</div>}
          </div>
          <button className={`send ${side}`} disabled={!decision?.allowed || busy || forKey !== reqKey || !levelsFresh} onClick={send}>
            {busy ? 'Sending…' : !levelsFresh ? 'Converting SL / TP…' : `${side === 'buy' ? 'Buy' : 'Sell'} ${decision?.volume || (local?.ok ? `~${local.volume}` : '')} ${symbol}`}
          </button>
        </>
      )}
    </div>
  );
}

function Field({ label, value, onChange, onStep, placeholder, unit, units, onUnit, hint }: {
  label: string; value: string; onChange: (v: string) => void; onStep: (d: 1 | -1) => void; placeholder?: string;
  unit?: Unit; units?: Unit[]; onUnit?: (u: Unit) => void; hint?: string;
}) {
  return (
    <label className="field">
      <span>{label}{hint && <small className="muted"> = {hint}</small>}</span>
      <span className="field-in">
        <input inputMode="decimal" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
        {units && onUnit && (
          <select value={unit} onChange={(e) => onUnit(e.target.value as Unit)} aria-label={`${label} unit`}>
            {units.map((u) => <option key={u} value={u}>{UNIT_LABEL[u]}</option>)}
          </select>
        )}
        <button type="button" aria-label={`${label} down`} onClick={() => onStep(-1)}>−</button>
        <button type="button" aria-label={`${label} up`} onClick={() => onStep(1)}>+</button>
      </span>
    </label>
  );
}
