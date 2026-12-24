import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, onEvent } from '../lib/api';
import { getState, setState, toast, useApp } from '../lib/store';
import { setChartSymbol } from '../lib/chartBridge';
import {
  SARA_HISTORY_KEY, contextChip, mergeMessages, messageTick, newClientId,
  optimisticMessage, parseHistory, proposalPrepare, serializeHistory, statusLabel,
  type SaraAttachment, type SaraMessage, type SaraStatus,
} from './saraBridge.ts';
import './sara.css';

/* Premium chat rendering (Boss 2026-12-24: Claude/ChatGPT-grade, no errors).
   Sara's replies render rich text — headings, lists, tables, code blocks,
   bold, links — built as React nodes only (never innerHTML, so a reply can
   never inject markup). Boss's own bubbles stay literal. Parsed nodes are
   cached per message so the 1s history poll never re-parses old replies:
   no lag, no blinking, no React state per tick. */

const richCache = new Map<string, { text: string; node: ReactNode }>();

function inline(text: string, keyBase: string): ReactNode[] {
  const parts = text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s)]+)/g);
  return parts.filter((p) => p !== '').map((p, i) => {
    const k = `${keyBase}-${i}`;
    if (p.startsWith('`') && p.endsWith('`')) return <code key={k} className="sara-icode">{p.slice(1, -1)}</code>;
    if (p.startsWith('**') && p.endsWith('**')) return <strong key={k}>{p.slice(2, -2)}</strong>;
    if (p.startsWith('*') && p.endsWith('*') && p.length > 2) return <em key={k}>{p.slice(1, -1)}</em>;
    const link = p.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (link) return <a key={k} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a>;
    if (/^https?:\/\//.test(p)) return <a key={k} href={p} target="_blank" rel="noreferrer">{p}</a>;
    return p;
  });
}

function richText(text: string): ReactNode {
  const lines = text.split('\n');
  const out: ReactNode[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (!para.length) return;
    const k = `p${out.length}`;
    out.push(<p key={k} className="sara-p">{para.flatMap((l, i) => [...(i ? ['\n'] : []), ...inline(l, `${k}-${i}`)])}</p>);
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      flushPara();
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { body.push(lines[i]); i++; }
      out.push(
        <div key={`c${out.length}`} className="sara-codewrap">
          {fence[1] && <div className="sara-codelang">{fence[1]}</div>}
          <pre className="sara-code">{body.join('\n')}</pre>
        </div>);
      continue;
    }
    // table: a | row | followed by a |---|---| separator
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      flushPara();
      const cells = (l: string) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(cells(lines[i])); i++; }
      i--;
      const k = `t${out.length}`;
      out.push(
        <div key={k} className="sara-tablewrap"><table className="sara-table">
          <thead><tr>{head.map((h, j) => <th key={j}>{inline(h, `${k}h${j}`)}</th>)}</tr></thead>
          <tbody>{rows.map((r, ri) => (
            <tr key={ri}>{head.map((_, j) => <td key={j}>{inline(r[j] ?? '', `${k}-${ri}-${j}`)}</td>)}</tr>))}
          </tbody>
        </table></div>);
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      flushPara();
      const k = `h${out.length}`;
      out.push(heading[1].length === 1
        ? <h3 key={k} className="sara-h">{inline(heading[2], k)}</h3>
        : <h4 key={k} className="sara-h">{inline(heading[2], k)}</h4>);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flushPara(); out.push(<hr key={`r${out.length}`} className="sara-hr" />); continue; }
    const bullet = line.match(/^\s*[-*•]\s+(.*)$/);
    const numbered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (bullet || numbered) {
      flushPara();
      const items: string[] = [(bullet ?? numbered)![1]];
      const re = bullet ? /^\s*[-*•]\s+(.*)$/ : /^\s*\d+[.)]\s+(.*)$/;
      while (i + 1 < lines.length && re.test(lines[i + 1])) { i++; items.push(lines[i].match(re)![1]); }
      const k = `l${out.length}`;
      const lis = items.map((it, j) => <li key={j}>{inline(it, `${k}-${j}`)}</li>);
      out.push(bullet ? <ul key={k} className="sara-list-ul">{lis}</ul> : <ol key={k} className="sara-list-ul">{lis}</ol>);
      continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) {
      flushPara();
      const k = `q${out.length}`;
      out.push(<blockquote key={k} className="sara-quote">{inline(quote[1], k)}</blockquote>);
      continue;
    }
    if (!line.trim()) { flushPara(); continue; }
    para.push(line);
  }
  flushPara();
  return <>{out}</>;
}

function richMessage(m: SaraMessage): ReactNode {
  const hit = richCache.get(m.client_id);
  if (hit && hit.text === m.text) return hit.node;
  const node = richText(m.text);
  if (richCache.size > 300) richCache.delete(richCache.keys().next().value as string);
  richCache.set(m.client_id, { text: m.text, node });
  return node;
}

function greeting(hour: number): string {
  if (hour < 5) return 'Good night, Boss';
  if (hour < 12) return 'Good morning, Boss';
  if (hour < 17) return 'Good afternoon, Boss';
  return 'Good evening, Boss';
}

function dayLabel(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Sara panel (left rail, below AI): message Sara like Telegram. Optimistic
 * bubble on Send, engine queues offline and flushes via the HTTPS relay,
 * replies stream in over the engine event socket + a 1s history poll.
 * Propose-only: a Sara proposal can only Prepare the ticket; Boss confirms.
 * Alerts OFF: replies update this panel only — no popup, no sound, no focus
 * steal. Errors are plain words, never raw engine text. */
export function SaraPanel() {
  const symbol = useApp((s) => s.activeSymbol);
  const timeframe = useApp((s) => s.activeTimeframe);
  const [msgs, setMsgs] = useState<SaraMessage[]>(() => parseHistory(localStorage.getItem(SARA_HISTORY_KEY)));
  const [status, setStatus] = useState<SaraStatus | null>(null);
  const [text, setText] = useState('');
  const [withContext, setWithContext] = useState(true);
  const [pendingAtt, setPendingAtt] = useState<SaraAttachment[]>([]);
  const [showJump, setShowJump] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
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

  // composer grows with the draft, capped — panel-internal only, chart untouched
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [text]);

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
    stickRef.current = true;
    setShowJump(false);
    apply([optimisticMessage(body, cid, Date.now(), context, pendingAtt)]);
    setText('');
    const atts = pendingAtt;
    setPendingAtt([]);
    try {
      const r = await api<{ message: SaraMessage; status: SaraStatus }>('/sara/send',
        { json: { text: body, context, attachments: atts, client_id: cid } });
      if (r.message) apply([r.message]);
      if (r.status) setStatus(r.status);
    } catch {
      // stays as a queued bubble; the engine queue + relay flush deliver it later.
      // Plain words only — never a raw engine error in Boss's face.
      toast('Sara: could not reach the engine just now — your message is kept queued and will send by itself', 'info');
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

  async function copyText(m: SaraMessage) {
    try {
      await navigator.clipboard.writeText(m.text);
      toast('Copied Sara’s message', 'info');
    } catch { toast('Copy did not work here — select the text instead', 'info'); }
  }

  const queuedLocal = msgs.filter((m) => m.role === 'boss' && m.status === 'queued').length;
  const rawLabel = statusLabel(status, queuedLocal);
  // a raw relay/engine error never reaches the header — plain words instead
  const label = status?.last_error && rawLabel.text === status.last_error
    ? { text: 'relay hiccup — retrying, messages queue safely', tone: 'warn' as const }
    : rawLabel;
  const chip = contextChip(symbol, timeframe);
  const canSend = Boolean(text.trim() || pendingAtt.length);
  const suggestions = [
    `${chip || 'XAUUSD'} bias ki? Plan dao`,
    'Ajker hisab dao — terminal onujayi alada kore',
    'Open trade gulo risk check koro',
    'London session er plan dao',
  ];

  return (
    <div className="sara">
      <div className="sara-head">
        <span className="sara-avatar" aria-hidden="true">S</span>
        <span className="sara-head-text">
          <b>Sara</b>
          <span className={`sara-status ${label.tone}`} title={label.text}><i aria-hidden="true" />{label.text}</span>
        </span>
      </div>
      <div className="sara-listwrap">
        <div className="sara-list" ref={listRef} role="log" aria-live="off" aria-label="Conversation with Sara"
          onScroll={(e) => {
            const el = e.currentTarget;
            stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            setShowJump(!stickRef.current);
          }}>
          {msgs.length === 0 && (
            <div className="sara-empty">
              <span className="sara-avatar sara-avatar-lg" aria-hidden="true">S</span>
              <h2>{greeting(new Date().getHours())}</h2>
              <p>Same Sara as Telegram — ask anything. Your chart
                {chip ? <> (<b>{chip}</b>)</> : ''} rides along as context, and a
                screenshot can go with it. If the relay is offline, messages
                queue safely on this PC and send by themselves.</p>
              <div className="sara-suggest">
                {suggestions.map((s) => (
                  <button key={s} type="button"
                    onClick={() => { setText(s); inputRef.current?.focus(); }}>{s}</button>
                ))}
              </div>
            </div>
          )}
          {msgs.map((m, idx) => {
            const prev = msgs[idx - 1];
            const newDay = !prev || dayLabel(prev.created_ms) !== dayLabel(m.created_ms);
            const showHead = newDay || !prev || prev.role !== m.role;
            const tick = messageTick(m);
            return (
              <div key={m.client_id} className={`sara-msg ${m.role}`}>
                {newDay && <div className="sara-day"><span>{dayLabel(m.created_ms)}</span></div>}
                {showHead && (m.role === 'sara'
                  ? <div className="sara-who"><span className="sara-avatar sara-avatar-sm" aria-hidden="true">S</span><b>Sara</b></div>
                  : <div className="sara-who boss"><b>Boss</b></div>)}
                <div className={m.role === 'boss' ? 'sara-bubble' : 'sara-plain'}>
                  {(m.attachments ?? []).map((a, i) => a.data_url || a.url
                    ? <img key={i} className="sara-img" src={a.data_url || a.url} alt={a.name} />
                    : <div key={i} className="sara-attach-note">📎 {a.name}</div>)}
                  {m.text && (m.role === 'sara'
                    ? <div className="sara-text">{richMessage(m)}
                        {m.status === 'streaming' && <span className="sara-caret" aria-hidden="true" />}</div>
                    : <div className="sara-text sara-text-boss">{m.text}</div>)}
                  {m.audio_url && <audio className="sara-audio" controls preload="none" src={m.audio_url} />}
                  {m.proposal && proposalPrepare(m.proposal) && (
                    <div className="sara-proposal">
                      <div className="sara-proposal-head">
                        <span className={`sara-side ${m.proposal.side}`}>{m.proposal.side.toUpperCase()}</span>
                        <b>{m.proposal.symbol}</b>
                        <span className="sara-proposal-tag">Sara’s proposal</span>
                      </div>
                      {(m.proposal.sl != null || m.proposal.tp != null) && (
                        <div className="sara-proposal-grid">
                          {m.proposal.sl != null && <span>SL<b>{m.proposal.sl}</b></span>}
                          {m.proposal.tp != null && <span>TP<b>{m.proposal.tp}</b></span>}
                        </div>
                      )}
                      {m.proposal.note && <div className="sara-proposal-note">{m.proposal.note}</div>}
                      <div className="sara-proposal-foot">
                        <button type="button" className="primary" onClick={() => prepare(m)}>Prepare in ticket</button>
                        <span>Prepare only — you set SL/TP and confirm.</span>
                      </div>
                    </div>
                  )}
                  <div className="sara-meta">
                    {m.context?.symbol && <span>{contextChip(m.context.symbol, m.context.timeframe ?? '')} · </span>}
                    {new Date(m.created_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    {m.status === 'queued' && <span className="sara-queued"> · ◷ queued, will send by itself</span>}
                    {m.status === 'failed' && <span className="sara-queued"> · not delivered yet — kept in queue</span>}
                    {m.status === 'streaming' && <span> · writing…</span>}
                    {tick && m.status !== 'queued' && <span className="sara-tick"> {tick}</span>}
                    {m.role === 'sara' && m.text && m.status !== 'streaming' && (
                      <button type="button" className="sara-copy" onClick={() => copyText(m)}
                        aria-label="Copy Sara’s message" title="Copy">Copy</button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
          {status?.typing && (
            <div className="sara-msg sara">
              <div className="sara-who"><span className="sara-avatar sara-avatar-sm" aria-hidden="true">S</span><b>Sara</b></div>
              <div className="sara-plain sara-typing" aria-label="Sara is typing">
                <i aria-hidden="true" /><i aria-hidden="true" /><i aria-hidden="true" />
                <span>Sara is typing…</span>
              </div>
            </div>
          )}
        </div>
        {showJump && msgs.length > 0 && (
          <button type="button" className="sara-jump"
            onClick={() => {
              const el = listRef.current;
              if (el) el.scrollTop = el.scrollHeight;
              stickRef.current = true;
              setShowJump(false);
            }}>↓ Latest</button>
        )}
      </div>
      {queuedLocal > 0 && (
        <div className="sara-queuebar" role="note">
          <i aria-hidden="true" />
          {queuedLocal} message{queuedLocal === 1 ? '' : 's'} queued — will send by itself when the relay connects. Nothing is lost.
        </div>
      )}
      <div className="sara-composer">
        {pendingAtt.length > 0 && (
          <div className="sara-pending">
            {pendingAtt.map((a, i) => (
              <span key={i} className="sara-chip">
                {a.data_url && <img src={a.data_url} alt="" />}
                <span>{a.name}</span>
                <button type="button" aria-label={`Remove ${a.name}`}
                  onClick={() => setPendingAtt((x) => x.filter((_, j) => j !== i))}>×</button>
              </span>
            ))}
          </div>
        )}
        <textarea ref={inputRef} value={text} rows={1} aria-label="Message Sara"
          placeholder="Message Sara…"
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const f = [...e.clipboardData.files].find((x) => x.type.startsWith('image/'));
            if (f) { e.preventDefault(); attach(f); }
          }}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <div className="sara-composer-bar">
          <button type="button" className={`sara-chip-btn${withContext ? ' on' : ''}`}
            title={withContext ? 'Chart context rides along — click to send without it' : 'Send chart context (symbol/timeframe) with the message'}
            aria-pressed={withContext} onClick={() => setWithContext((v) => !v)}>{chip || 'context'}</button>
          <button type="button" className="sara-icon-btn" aria-label="Attach chart screenshot"
            title="Attach chart screenshot (or paste one)" onClick={() => fileRef.current?.click()}>📎</button>
          <input ref={fileRef} type="file" accept="image/*" hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) attach(f); e.target.value = ''; }} />
          <span className="sara-composer-spacer" />
          <span className="sara-hint" aria-hidden="true">Enter to send · Shift+Enter new line</span>
          <button type="button" className="primary sara-send" onClick={send} disabled={!canSend}
            aria-label="Send message to Sara" title="Send">↑</button>
        </div>
      </div>
    </div>
  );
}
