import { useEffect, useRef, useState } from 'react';
import { api, apiStream } from '../lib/api';
import { getState, setState, toast, useApp } from '../lib/store';

interface Msg { role: 'user' | 'ai' | 'tool' | 'error'; text: string }

export function AIChat() {
  const [providers, setProviders] = useState<any[]>([]);
  const [provider, setProvider] = useState(localStorage.getItem('tt.ai') || '');
  const [session, setSession] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const proposals = useApp((s) => s.proposals);
  const accountId = useApp((s) => s.activeAccount);
  const account = useApp((s) => s.accounts[s.activeAccount]);
  // a chat belongs to one account: switching accounts starts a new chat
  useEffect(() => { setSession(null); setMsgs([]); }, [accountId]);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api('/settings').then((s) => {
      setProviders(s.ai.providers);
      if (!provider) setProvider(s.ai.default_provider);
    }).catch(() => {});
  }, []);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs, proposals]);

  async function ask() {
    const q = text.trim();
    if (!q || busy) return;
    setText('');
    setBusy(true);
    setMsgs((m) => [...m, { role: 'user', text: q }]);
    const st = getState();
    try {
      for await (const ev of apiStream('/ai/chat', {
        text: q, provider_id: provider, session_id: session, account_id: st.activeAccount,
        chart: { symbol: st.activeSymbol, timeframe: st.activeTimeframe },
      })) {
        if (ev.session_id) setSession(ev.session_id);
        if (ev.type === 'text' && ev.text) setMsgs((m) => [...m, { role: 'ai', text: ev.text }]);
        if (ev.type === 'tool') setMsgs((m) => [...m, { role: 'tool', text: `⚙ ${ev.name}` }]);
        if (ev.type === 'error') setMsgs((m) => [...m, { role: 'error', text: ev.message }]);
      }
    } catch (e: any) {
      setMsgs((m) => [...m, { role: 'error', text: e.message }]);
    } finally {
      setBusy(false);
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

  return (
    <div className="ai">
      <div className="panel-bar">
        <select value={provider} onChange={(e) => { setProvider(e.target.value); localStorage.setItem('tt.ai', e.target.value); setSession(null); }}>
          {providers.map((p) => <option key={p.id} value={p.id}>{p.label || p.id}{p.key_ref && !p.has_key ? ' (no key)' : ''}</option>)}
        </select>
        <button onClick={() => { setSession(null); setMsgs([]); }}>New chat</button>
      </div>
      <div className="ai-log">
        <div className="muted">Chat for {account?.name ?? '—'} ({account?.kind}). The AI can only propose; you send.</div>
        {msgs.map((m, i) => <div key={i} className={`msg ${m.role}`}>{m.text}</div>)}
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
        <div ref={end} />
      </div>
      <div className="ai-input">
        <textarea rows={2} value={text} placeholder="জিজ্ঞেস করো: XAUUSD H4 bias কী? London entry plan দাও…" onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); } }} />
        <button className="primary" disabled={busy} onClick={ask}>{busy ? '…' : 'Ask'}</button>
      </div>
    </div>
  );
}
