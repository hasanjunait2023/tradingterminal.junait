import { Fragment, useEffect, useRef, useState } from 'react';
import { api, apiStream } from '../lib/api';
import { getState, setState, toast, useApp } from '../lib/store';
import { AISettings } from './AISettings';
import { pendingView, type PendingAction } from './aiPending.ts';
import './ai.css';

interface Usage { tokens_in: number; tokens_out: number; cost_usd: number; priced: boolean; model_calls: number; providers: string[]; day_spend_usd?: number; month_spend_usd?: number; deep?: boolean }
interface Msg {
  role: 'user' | 'ai' | 'tool' | 'error' | 'note' | 'analysis' | 'pending' | 'deep';
  text: string;
  unverified?: string[];
  usage?: Usage;
  analysis?: any;
  action?: any;
  status?: 'pending' | 'done' | 'dismissed' | 'busy' | 'failed';
  label?: string;
}

// "Auto" routing: market-analysis questions go to the analysis provider set in AI settings > Instructions.
const ANALYSIS_RE = /(analy[sz]|bias|setup|entry|levels?|chart|structure|liquidity|trend|বিশ্লেষণ|এনালাইসিস|সেটআপ|এন্ট্রি|দেখো|দেখ)/i;
export function routeProvider(q: string, routing: { default_provider?: string; analysis_provider?: string }, fallback: string) {
  const base = routing.default_provider || fallback;
  return routing.analysis_provider && ANALYSIS_RE.test(q) ? routing.analysis_provider : base;
}

const fmtNum = (x?: number | null, d = 2) => (x == null || !isFinite(x) ? '—' : x.toLocaleString(undefined, { maximumFractionDigits: d }));
export function fmtCost(u: Usage) {
  const tok = `${u.tokens_in.toLocaleString()} in · ${u.tokens_out.toLocaleString()} out`;
  if (!u.priced) return `${tok} · no cost (local/subscription or no price set)`;
  return `${tok} · $${u.cost_usd < 0.01 ? u.cost_usd.toFixed(4) : u.cost_usd.toFixed(3)}`;
}
const tfLabel = (tf: string) => (tf === '60' ? 'H1' : tf === '240' ? 'H4' : tf === 'D' ? 'D1' : tf === 'W' ? 'W1' : /^\d+$/.test(tf) ? `M${tf}` : tf);

/** Answer text with the numbers the grounding check could not find highlighted. */
function MarkedText({ text, marks }: { text: string; marks?: string[] }) {
  const raws = (marks || []).map((m) => m.replace(/ pips$/, '')).filter((m) => m && text.includes(m));
  if (!raws.length) return <>{text}</>;
  const esc = [...raws].sort((a, b) => b.length - a.length).map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const parts = text.split(new RegExp(`(${esc.join('|')})`, 'g'));
  return <>{parts.map((p, i) => (raws.includes(p)
    ? <mark key={i} className="ai-unverified-num" title="Not found in any tool result, knowledge or your message">{p}</mark>
    : <Fragment key={i}>{p}</Fragment>))}</>;
}

function AnalysisCard({ a }: { a: any }) {
  const bias = String(a.bias || 'neutral');
  const conf = typeof a.confidence === 'number' ? Math.round(a.confidence * 100) : null;
  return (
    <div className={`ai-card ai-analysis ${bias}`} role="group" aria-label={`Analysis card: ${a.symbol} ${bias}`}>
      <div className="ai-card-head">
        <span className={`ai-bias ${bias}`}>{bias === 'bullish' ? '▲' : bias === 'bearish' ? '▼' : '◆'} {bias}</span>
        <b>{a.symbol}</b><span className="muted">{tfLabel(String(a.timeframe))}</span>
        <span className="ai-grow" />
        <span className="muted">analysis #{a.id}</span>
      </div>
      <div className="ai-card-grid">
        <div><span>Confidence</span><b>{conf == null ? '—' : `${conf}%`}</b>{conf != null && <i className="ai-conf" aria-hidden="true"><i style={{ width: `${conf}%` }} /></i>}</div>
        <div><span>Horizon</span><b>{a.horizon_bars} bars</b></div>
        <div><span>Invalidation</span><b className="bad">{a.invalidation == null ? '—' : fmtNum(a.invalidation, 5)}</b></div>
        <div><span>Price then</span><b>{a.ref_price == null ? '—' : fmtNum(a.ref_price, 5)}</b></div>
      </div>
      {a.levels?.length > 0 && <div className="ai-levels"><span className="muted">Levels</span>{a.levels.map((l: number, i: number) => <span key={i} className="ai-level">{fmtNum(l, 5)}</span>)}</div>}
      {a.summary && <div className="ai-card-sum">{a.summary}</div>}
      <div className="muted ai-card-foot">Scored automatically after the horizon · AI settings › Analyses</div>
    </div>
  );
}

/** Everything Confirm would store: the whole memory text, the note's title and body (Show all), the alert written out. */
function PendingDetails({ action }: { action: PendingAction }) {
  const [all, setAll] = useState(false);
  const v = pendingView(action);
  return (
    <>
      <div className="ai-card-sum ai-pending-text">{v.text}</div>
      {v.rows.length > 0 && (
        <dl className="ai-pending-rows">
          {v.rows.map(([k, val]) => <Fragment key={k}><dt>{k}</dt><dd>{val}</dd></Fragment>)}
        </dl>
      )}
      {v.body && (
        <div className="ai-pending-body">
          <pre className="ai-pending-note" aria-label="Note text that will be saved">{all ? v.body.full : v.body.preview}</pre>
          {v.body.truncated && (
            <button type="button" className="ai-link" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? 'Show less' : `Show all (${v.body.full.length} characters)`}
            </button>
          )}
        </div>
      )}
    </>
  );
}

const PENDING_TITLE: Record<string, string> = { alert: 'Create this alert?', memory: 'Remember this?', note: 'Save this note to the knowledge base?' };
const PENDING_DONE: Record<string, string> = { alert: 'Alert created', memory: 'Saved to memory', note: 'Note saved' };

export function AIChat() {
  const [providers, setProviders] = useState<any[]>([]);
  const [provider, setProvider] = useState(localStorage.getItem('tt.ai') || '');
  const [session, setSession] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [routing, setRouting] = useState<{ default_provider?: string; analysis_provider?: string }>({});
  const [fallback, setFallback] = useState('');
  const [deep, setDeep] = useState(false); // off by default; never remembered between starts
  const [deepAsk, setDeepAsk] = useState<{ q: string; pid: string; est: any } | null>(null);
  const sessionProvider = useRef('');
  const proposals = useApp((s) => s.proposals);
  const accountId = useApp((s) => s.activeAccount);
  const account = useApp((s) => s.accounts[s.activeAccount]);
  // a chat belongs to one account: switching accounts starts a new chat
  useEffect(() => { setSession(null); setMsgs([]); setDeepAsk(null); }, [accountId]);
  const end = useRef<HTMLDivElement>(null);

  function loadProviders() {
    return Promise.all([api('/settings'), api('/ai/instructions').catch(() => ({}))]).then(([s, r]) => {
      setProviders(s.ai.providers);
      setFallback(s.ai.default_provider);
      setRouting(r || {});
      if (!localStorage.getItem('tt.ai')) setProvider(r?.analysis_provider ? 'auto' : (r?.default_provider || s.ai.default_provider));
    }).catch(() => {});
  }
  useEffect(() => { loadProviders(); }, []);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs, proposals, deepAsk]);

  const push = (m: Msg) => setMsgs((xs) => [...xs, m]);
  /** Attach something to the newest AI answer of this question (warning marks, cost). */
  const patchLastAi = (patch: Partial<Msg>) => setMsgs((xs) => {
    for (let i = xs.length - 1; i >= 0; i--) {
      if (xs[i].role === 'ai') { const c = xs.slice(); c[i] = { ...c[i], ...patch }; return c; }
      if (xs[i].role === 'user') break;
    }
    return patch.usage ? [...xs, { role: 'note', text: fmtCost(patch.usage as Usage) }] : xs;
  });

  function onEvent(ev: any) {
    if (ev.type === 'text' && ev.text) push({ role: 'ai', text: ev.text });
    else if (ev.type === 'tool') push({ role: 'tool', text: `⚙ ${ev.name}${ev.stage ? ` · ${ev.stage}` : ''}` });
    else if (ev.type === 'error') push({ role: 'error', text: ev.message });
    else if (ev.type === 'grounding' && ev.stage === 'revise') push({ role: 'note', text: `Number check: ${ev.unverified.length} number(s) not found in the tool data (${ev.unverified.slice(0, 6).join(', ')}). Asking the AI to fix them…` });
    else if (ev.type === 'grounding' && ev.stage === 'final' && ev.unverified?.length) patchLastAi({ unverified: ev.unverified });
    else if (ev.type === 'usage') patchLastAi({ usage: ev });
    else if (ev.type === 'fallback') push({ role: 'note', text: `${ev.from} did not answer (${String(ev.reason || '').slice(0, 120)}). Using ${ev.label || ev.to} instead.` });
    else if (ev.type === 'analysis') push({ role: 'analysis', text: '', analysis: ev.analysis });
    else if (ev.type === 'pending_action') push({ role: 'pending', text: ev.action.summary, action: ev.action, status: 'pending' });
    else if (ev.type === 'deep_stage') push({ role: 'note', text: `Deep analysis · ${ev.label}…` });
    else if (ev.type === 'deep_report') push({ role: 'deep', text: ev.text || '(no report)', label: ev.label, unverified: ev.unverified });
  }

  function pickProvider(q: string) {
    // a chat keeps the provider it started with; Auto picks one per new chat from the first question
    return session ? sessionProvider.current : (provider === 'auto' ? routeProvider(q, routing, fallback) : provider);
  }

  async function ask() {
    const q = text.trim();
    if (!q || busy) return;
    if (deep) {
      const pid = provider === 'auto' ? (routing.analysis_provider || routing.default_provider || fallback) : provider;
      try {
        const est = await api(`/ai/deep/estimate?provider_id=${encodeURIComponent(pid)}&q=${encodeURIComponent(q)}&symbol=${encodeURIComponent(getState().activeSymbol || '')}`);
        setDeepAsk({ q, pid, est });
      } catch (e: any) { toast(e.message, 'bad'); }
      return;
    }
    setText('');
    setBusy(true);
    push({ role: 'user', text: q });
    const st = getState();
    const pid = pickProvider(q);
    if (!session) sessionProvider.current = pid;
    try {
      for await (const ev of apiStream('/ai/chat', {
        text: q, provider_id: pid, session_id: session, account_id: st.activeAccount,
        chart: { symbol: st.activeSymbol, timeframe: st.activeTimeframe },
      })) {
        if (ev.session_id) setSession(ev.session_id);
        onEvent(ev);
      }
    } catch (e: any) {
      push({ role: 'error', text: e.message });
    } finally {
      setBusy(false);
    }
  }

  async function runDeep() {
    if (!deepAsk) return;
    const { q, pid } = deepAsk;
    setDeepAsk(null); setText(''); setBusy(true);
    push({ role: 'user', text: `Deep analysis: ${q}` });
    const st = getState();
    try {
      for await (const ev of apiStream('/ai/deep', {
        text: q, provider_id: pid, account_id: st.activeAccount, chart: { symbol: st.activeSymbol, timeframe: st.activeTimeframe },
      })) onEvent(ev);
    } catch (e: any) {
      push({ role: 'error', text: e.message });
    } finally { setBusy(false); }
  }

  async function decidePending(i: number, confirmIt: boolean) {
    const m = msgs[i];
    if (!m?.action || m.status !== 'pending') return;
    const set = (status: Msg['status']) => setMsgs((xs) => xs.map((x, j) => (j === i ? { ...x, status } : x)));
    set('busy');
    try {
      await api(`/ai/pending/${m.action.id}/${confirmIt ? 'confirm' : 'dismiss'}`, { json: {} });
      set(confirmIt ? 'done' : 'dismissed');
      if (confirmIt) toast(PENDING_DONE[m.action.kind] || 'Done', 'good');
    } catch (e: any) {
      set('failed');
      toast(e.message, 'bad');
    }
  }

  async function decide(p: any, accept: boolean) {
    try {
      if (accept) {
        if (!confirm(`${(p.account_kind || '').toUpperCase()} account ${p.account_name}: send ${p.side.toUpperCase()} ${p.symbol}, about ${p.decision.volume} lot (re-sized at the live price, never above 1%)?`)) return;
        const r = await api(`/proposals/${p.id}/accept`, { json: {} });
        toast(r.ok ? `AI proposal sent: ${p.symbol}` : `Not sent: ${(r.decision?.reasons || [r.message]).join('; ')}`, r.ok ? 'good' : 'bad');
      } else {
        await api(`/proposals/${p.id}/reject`, { json: {} });
      }
    } catch (e: any) { toast(e.message, 'bad'); }
    setState({ proposals: getState().proposals.filter((x) => x.id !== p.id) });
  }

  const est = deepAsk?.est;
  return (
    <div className="ai">
      <div className="panel-bar">
        <select aria-label="AI provider" value={provider} onChange={(e) => { setProvider(e.target.value); localStorage.setItem('tt.ai', e.target.value); setSession(null); }}>
          {routing.analysis_provider && <option value="auto">Auto (analysis → {providers.find((p) => p.id === routing.analysis_provider)?.label || routing.analysis_provider})</option>}
          {providers.map((p) => <option key={p.id} value={p.id}>{p.label || p.id}{p.key_ref && !p.has_key ? ' (no key)' : ''}</option>)}
        </select>
        <div className="ai-head-actions">
          <button onClick={() => { setSession(null); setMsgs([]); setDeepAsk(null); }}>New chat</button>
          <button className="ai-settings-btn" aria-haspopup="dialog" title="Knowledge base, skills, memory, analyses, instructions and evals"
            onClick={() => setShowSettings(true)}>AI settings</button>
        </div>
      </div>
      {showSettings && <AISettings providers={providers} onClose={() => { setShowSettings(false); loadProviders(); }} />}
      <div className="ai-log">
        <div className="muted">Chat for {account?.name ?? '—'} ({account?.kind}). The AI can only propose; you send.</div>
        {msgs.map((m, i) => {
          if (m.role === 'analysis') return <AnalysisCard key={i} a={m.analysis} />;
          if (m.role === 'pending') return (
            <div key={i} className={`ai-card ai-pending ${m.status}`} role="group" aria-label="Waiting for your confirmation">
              <div className="ai-card-head"><b>{PENDING_TITLE[m.action.kind] || 'Confirm?'}</b><span className="ai-grow" />
                <span className={m.status === 'done' ? 'good' : m.status === 'failed' ? 'bad' : 'muted'}>{m.status === 'done' ? 'done' : m.status === 'dismissed' ? 'dismissed' : m.status === 'failed' ? 'failed' : 'needs your click'}</span></div>
              <PendingDetails action={m.action} />
              {(m.status === 'pending' || m.status === 'busy') && <>
                <div className="muted ai-card-foot">The AI asked for this without your own words in this message, so nothing is created until you confirm.</div>
                <div className="p-actions">
                  <button disabled={m.status === 'busy'} onClick={() => decidePending(i, false)}>Dismiss</button>
                  <button className="primary" disabled={m.status === 'busy'} onClick={() => decidePending(i, true)}>Confirm</button>
                </div>
              </>}
            </div>
          );
          if (m.role === 'deep') return (
            <details key={i} className="msg deep ai-deep-report">
              <summary>{m.label}{m.unverified?.length ? <span className="warn"> · {m.unverified.length} unverified</span> : null}</summary>
              <div><MarkedText text={m.text} marks={m.unverified} /></div>
            </details>
          );
          return (
            <div key={i} className={`msg ${m.role}`}>
              {m.role === 'ai' ? <MarkedText text={m.text} marks={m.unverified} /> : m.text}
              {m.role === 'ai' && m.unverified?.length ? (
                <div className="ai-unverified" role="note">⚠ These numbers were not found in tool results, knowledge or your message: {m.unverified.join(', ')}. Treat them as unverified.</div>
              ) : null}
              {m.role === 'ai' && m.usage ? (
                <div className="ai-usage" title={`${m.usage.model_calls} model call(s) · ${m.usage.providers.join(', ')}${m.usage.day_spend_usd != null ? ` · today $${m.usage.day_spend_usd.toFixed(3)}` : ''}${m.usage.month_spend_usd != null ? ` · this month $${m.usage.month_spend_usd.toFixed(2)}` : ''}`}>
                  {m.usage.deep ? 'Deep analysis · ' : ''}{fmtCost(m.usage)}
                </div>
              ) : null}
            </div>
          );
        })}
        {proposals.filter((p) => p.account_id === accountId).map((p) => (
          <div key={p.id} className={`proposal ${p.decision.allowed ? '' : 'blocked'}`}>
            <div className="p-head">{p.side.toUpperCase()} {p.symbol} · {p.order_type}{p.entry ? ` @ ${p.entry}` : ''} <span className={`badge ${p.account_kind}`}>{p.account_name} · {p.account_kind}</span></div>
            <div>SL {p.sl} · TP {p.tp ?? '—'} · Lot {p.decision.volume} · Risk {p.decision.risk_money} ({p.decision.risk_pct}%) · R:R {p.decision.reward_risk ?? '—'}</div>
            <div className="muted">{p.rationale}</div>
            {p.decision.reasons.map((r: string) => <div key={r} className="bad">✕ {r}</div>)}
            <div className="p-actions">
              <button onClick={() => decide(p, false)}>Reject</button>
              <button className="primary" disabled={!p.decision.allowed} onClick={() => decide(p, true)}>Accept & send</button>
            </div>
          </div>
        ))}
        {deepAsk && (
          <div className="ai-card ai-deep-confirm" role="group" aria-label="Deep analysis cost">
            <div className="ai-card-head"><b>Run deep analysis?</b><span className="ai-grow" /><span className="muted">{est.label}</span></div>
            <div className="ai-card-sum">Bull, bear and risk passes, then a judge writes the plan (read-only tools; it cannot propose or draw).
              {' '}About {est.model_calls_est} model calls, ≈ {Math.max(1, Math.round(est.tokens_in_est / 1000)).toLocaleString()}k tokens in and {Math.max(1, Math.round(est.tokens_out_est / 1000)).toLocaleString()}k out
              {est.priced ? <> · estimated <b>${est.cost_usd_est.toFixed(3)}</b></> : <> · no cost on this provider</>}.</div>
            <div className="muted ai-card-foot">Estimate from the {est.basis}; the real cost is shown when it finishes.{est.daily_budget_usd ? ` Today: $${(est.today_usd || 0).toFixed(3)} of $${est.daily_budget_usd}.` : ''}</div>
            <div className="p-actions">
              <button onClick={() => setDeepAsk(null)}>Cancel</button>
              <button className="primary" onClick={runDeep}>Run deep analysis</button>
            </div>
          </div>
        )}
        <div ref={end} />
      </div>
      <div className="ai-input">
        <button type="button" className={`ai-deep-toggle${deep ? ' on' : ''}`} aria-pressed={deep} disabled={busy}
          title="Deep analysis: bull, bear and risk passes plus a judge. About 4x the cost of a normal answer; the estimate is shown before it runs."
          onClick={() => { setDeep(!deep); setDeepAsk(null); }}>Deep</button>
        <textarea rows={2} value={text} placeholder={deep ? 'Deep analysis: যেমন XAUUSD H4 থেকে London plan' : 'জিজ্ঞেস করো: XAUUSD H4 bias কী? London entry plan দাও…'} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); } }} />
        <button className="primary" disabled={busy} onClick={ask}>{busy ? '…' : deep ? 'Estimate' : 'Ask'}</button>
      </div>
    </div>
  );
}
