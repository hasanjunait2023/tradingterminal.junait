import { useEffect, useRef, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { getState, setState, toast, useApp } from '../lib/store';
import { setChartSymbol } from '../lib/chartBridge';
import {
  SARA_HISTORY_KEY, contextChip, mergeMessages, messageTick, newClientId,
  optimisticMessage, parseHistory, proposalPrepare, serializeHistory, statusLabel,
  type SaraAttachment, type SaraMessage, type SaraStatus,
} from './saraBridge.ts';
import './sara.css';

/** Sara panel (left rail, below AI): message Sara like Telegram. Optimistic
 * bubble on Send, engine queues offline and flushes via the HTTPS relay,
 * replies stream in over the engine event socket + a 1s history poll.
 * Propose-only: a Sara proposal can only Prepare the ticket; Boss confirms.
 * Alerts OFF: replies update this panel only — no popup, no sound. */
export function SaraPanel() {
  const symbol = useApp((s) => s.activeSymbol);
  const timeframe = useApp((s) => s.activeTimeframe);
  const [msgs, setMsgs] = useState<SaraMessage[]>(() => parseHistory(localStorage.getItem(SARA_HISTORY_KEY)));
  const [status, setStatus] = useState<SaraStatus | null>(null);
  const [text, setText] = useState('');
  const [withContext, setWithContext] = useState(true);
  const [pendingAtt, setPendingAtt] = useState<SaraAttachment[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const stickRef = useRef(true);

  const apply = (incoming: SaraMessage[]) =>
    setMsgs((prev) => {
      const next = mergeMessages(prev, incoming);
      localStorage.setItem(SARA_HISTORY_KEY, serializeHistory(next));
      return next;
    });

  async function refresh() {
    try {
      const [h, st] = await Promise.all([
        api<{ messages: SaraMessage[] }>('/sara/history?limit=200'),
        api<SaraStatus>('/sara/status'),
      ]);
      if (Array.isArray(h.messages)) apply(h.messages);
      setStatus(st);
    } catch { /* engine not up yet; the poll retries */ }
  }

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 1000); // reply latency floor; events usually beat it
    const off = onEvent((e) => {
      if (e.type === 'sara_message' && e.message) apply([e.message as SaraMessage]);
      if (e.type === 'sara_typing') setStatus((s) => (s ? { ...s, typing: true } : s));
      if (e.type === 'engine_connected') refresh();
    });
    return () => { clearInterval(t); off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [msgs, status?.typing]);

  async function send() {
    const body = text.trim();
    if (!body && !pendingAtt.length) return;
    const st = getState();
    const context = withContext
      ? { symbol: st.activeSymbol, timeframe: st.activeTimeframe, account_id: st.activeAccount,
          account_kind: st.accounts[st.activeAccount]?.kind }
      : {};
    const cid = newClientId();
    // optimistic: bubble renders this frame, before any network round-trip
    apply([optimisticMessage(body, cid, Date.now(), context, pendingAtt)]);
    setText('');
    const atts = pendingAtt;
    setPendingAtt([]);
    try {
      const r = await api<{ message: SaraMessage; status: SaraStatus }>('/sara/send',
        { json: { text: body, context, attachments: atts, client_id: cid } });
      if (r.message) apply([r.message]);
      if (r.status) setStatus(r.status);
    } catch (e: any) {
      // stays as a queued bubble; the engine queue + relay flush deliver it later
      toast(`Sara: ${e.message} — message kept queued`, 'bad');
    }
  }

  function attach(f: File) {
    if (!f.type.startsWith('image/')) { toast('Attach an image (chart screenshot)', 'info'); return; }
    if (f.size > 2_000_000) { toast('Screenshot too large (2 MB max)', 'bad'); return; }
    const r = new FileReader();
    r.onload = () => setPendingAtt((a) => [...a.slice(-3),
      { name: f.name || 'screenshot.png', kind: 'screenshot', data_url: String(r.result) }]);
    r.readAsDataURL(f);
  }

  function prepare(m: SaraMessage) {
    const d = proposalPrepare(m.proposal);
    if (!d) return;
    setChartSymbol(d.symbol);
    setState({ activeSymbol: d.symbol });
    // OrderTicket prefills side only; Boss sets SL/TP and confirms. Never auto-order.
    window.dispatchEvent(new CustomEvent('tt-signal-prep', { detail: d }));
    toast(`Prepared ${d.side.toUpperCase()} ${d.symbol} in the order ticket — set SL/TP and confirm yourself`, 'info');
  }

  const queuedLocal = msgs.filter((m) => m.role === 'boss' && m.status === 'queued').length;
  const label = statusLabel(status, queuedLocal);
  const chip = contextChip(symbol, timeframe);

  return (
    <div className="sara">
      <div className="sara-head">
        <b>Sara</b>
        <span className={`sara-status ${label.tone}`}><i />{label.text}</span>
      </div>
      <div className="sara-list" ref={listRef}
        onScroll={(e) => { const el = e.currentTarget; stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        {msgs.length === 0 && (
          <div className="sara-empty">
            Message Sara here — same Sara as Telegram. Your chart symbol/timeframe
            rides along as context. Set the relay in Settings &gt; Sara to go live;
            until then messages queue safely on this PC.
          </div>
        )}
        {msgs.map((m) => (
          <div key={m.client_id} className={`sara-msg ${m.role}`}>
            <div className="sara-bubble">
              {(m.attachments ?? []).map((a, i) => a.data_url || a.url
                ? <img key={i} className="sara-img" src={a.data_url || a.url} alt={a.name} />
                : <div key={i} className="muted">📎 {a.name}</div>)}
              {m.text && <div className="sara-text">{m.text}{m.status === 'streaming' && <span className="sara-caret">▍</span>}</div>}
              {m.audio_url && <audio className="sara-audio" controls preload="none" src={m.audio_url} />}
              {m.proposal && proposalPrepare(m.proposal) && (
                <div className="sara-proposal">
                  <span>Proposal: <b>{m.proposal.side.toUpperCase()} {m.proposal.symbol}</b>
                    {m.proposal.sl != null && <> · SL {m.proposal.sl}</>}
                    {m.proposal.tp != null && <> · TP {m.proposal.tp}</>}
                    {m.proposal.note && <> — {m.proposal.note}</>}</span>
                  <button type="button" onClick={() => prepare(m)}>Prepare</button>
                </div>
              )}
              <div className="sara-meta">
                {m.context?.symbol && <span>{contextChip(m.context.symbol, m.context.timeframe ?? '')} · </span>}
                {new Date(m.created_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                {messageTick(m) && <span className="sara-tick"> {messageTick(m)}</span>}
              </div>
            </div>
          </div>
        ))}
        {status?.typing && <div className="sara-msg sara"><div className="sara-bubble sara-typing"><i /><i /><i /></div></div>}
      </div>
      {pendingAtt.length > 0 && (
        <div className="sara-pending">
          {pendingAtt.map((a, i) => (
            <span key={i} className="sara-chip">📎 {a.name}
              <button type="button" aria-label="Remove attachment"
                onClick={() => setPendingAtt((x) => x.filter((_, j) => j !== i))}>×</button></span>
          ))}
        </div>
      )}
      <div className="sara-composer">
        <button type="button" className={`sara-chip-btn${withContext ? ' on' : ''}`}
          title="Send chart context (symbol/timeframe) with the message"
          aria-pressed={withContext} onClick={() => setWithContext((v) => !v)}>{chip || 'context'}</button>
        <button type="button" title="Attach chart screenshot" onClick={() => fileRef.current?.click()}>📎</button>
        <input ref={fileRef} type="file" accept="image/*" hidden
          onChange={(e) => { const f = e.target.files?.[0]; if (f) attach(f); e.target.value = ''; }} />
        <textarea value={text} rows={2} placeholder="Message Sara… (Enter to send)"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <button type="button" className="primary" onClick={send} disabled={!text.trim() && !pendingAtt.length}>Send</button>
      </div>
    </div>
  );
}
