import { Fragment, useEffect, useRef, useState } from 'react';
import { api, apiStream, onEvent as onEngineEvent, type EngineEvent } from '../lib/api';
import { getState, notify, setState, toast, useApp } from '../lib/store';
import { AISettings } from './AISettings';
import { StaleNote, loadError } from './PanelState';
import { asArray, asRecord, unreadable } from '../lib/payload';
import { McpConnect } from './McpConnect';
import { pendingView, type PendingAction } from './aiPending.ts';
import { servedByNote } from './aiProviderPresets.ts';
import { QUANT_KEY, chatTitle, greeting, parseQuant, preparePayload, searchChats, serializeQuant, setupContext, slashMatches, upsertChat, quantPrompt, quantPrompt2, parseChartCommand, type QuantFlow, type QuantFlow2, type QuantState } from './aiQuant.ts';
import './ai.css';
import { Icon } from './Icon';

interface RouteUse { cost_usd: number; model_calls: number; provider?: string; model?: string }
interface Usage { tokens_in: number; tokens_out: number; cost_usd: number; priced: boolean; model_calls: number; providers: string[]; day_spend_usd?: number; month_spend_usd?: number; deep?: boolean; cache_read?: number; cache_write?: number; cache_saved_usd?: number; route?: string; routes?: Record<string, RouteUse>; route_notes?: string[]; served_by?: { provider: string; label: string; via: string }[] }
/** Where a number in an answer came from (the grounding check's match): a tool call and its audit row, his message, or his knowledge. */
export interface SourceMark { raw: string; value: number; source: { kind: string; name?: string; call?: number; audit_id?: number } }
interface NewsItem { title: string; source: string; time: string; currency: string; event: string; direction: string; impact: string }
interface ProviderOption { id: string; label?: string; model?: string; key_ref?: string; has_key?: boolean }
/** A saved analysis as streamed back on the 'analysis' event (engine save_analysis record). */
interface AnalysisData { id?: number; symbol?: string; timeframe?: string; bias?: string; confidence?: number | null;
  horizon_bars?: number; invalidation?: number | null; ref_price?: number | null; levels?: number[]; summary?: string }
/** One audit-log row (GET /ai/audit/{id}): the tool call a grounded number came from. */
interface AuditRow { id: number; name: string; time_ms: number; args?: Record<string, unknown> | null; result?: unknown }
interface Bar { open: number; high: number; low: number; close: number }
/** Deep-analysis cost estimate (GET /ai/deep/estimate) shown before the run is confirmed. */
interface DeepEstimate { label: string; model?: string; route_note?: string; model_calls_est: number;
  tokens_in_est: number; tokens_out_est: number; priced: boolean; cost_usd_est: number; basis: string;
  daily_budget_usd?: number; today_usd?: number }
interface BriefItem { id: number; created_ms: number; status: string; trigger: string; watchlist: string;
  delivered?: string; error?: string }
interface BriefOpen { text?: string; error?: string; unverified?: string }
/** An AI trade proposal from the store: propose-only, Boss confirms in the ticket (never an order tool). */
interface Proposal { id: string | number; account_id?: string; account_kind?: string; account_name?: string;
  side: string; symbol: string; order_type: string; entry?: number | null; sl?: number; tp?: number | null;
  rationale?: string;
  decision: { allowed: boolean; volume: number; risk_money: number; risk_pct: number;
    reward_risk?: number | null; reasons: string[] } }
/** Minimal Web Speech shape (not in the TS DOM lib) for the mic button. */
interface VoiceResultEvent { results: ArrayLike<ArrayLike<{ transcript: string }>> }
interface VoiceRecognition { lang: string; interimResults: boolean;
  onresult: ((e: VoiceResultEvent) => void) | null; onerror: (() => void) | null; start: () => void }
type VoiceRecognitionCtor = new () => VoiceRecognition;
/** Plain error text for a toast/label: the thrown message when there is one (api() throws Error). */
const errMsg = (e: unknown) => { const m = (e as { message?: unknown } | null)?.message; return m ? String(m) : String(e); };
interface Msg {
  role: 'user' | 'ai' | 'tool' | 'error' | 'note' | 'analysis' | 'pending' | 'deep' | 'news';
  text: string;
  unverified?: string[];
  marks?: SourceMark[];
  news?: NewsItem[];
  usage?: Usage;
  analysis?: AnalysisData;
  action?: PendingAction;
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
  const cached = u.cache_read ? ` (${u.cache_read.toLocaleString()} cached)` : '';
  const tok = `${u.tokens_in.toLocaleString()} in${cached} · ${u.tokens_out.toLocaleString()} out`;
  if (!u.priced) return `${tok} · no cost (local/subscription or no price set)`;
  const saved = u.cache_saved_usd && u.cache_saved_usd > 0 ? ` · cache saved $${u.cache_saved_usd < 0.01 ? u.cache_saved_usd.toFixed(4) : u.cache_saved_usd.toFixed(3)}` : '';
  return `${tok} · $${u.cost_usd < 0.01 ? u.cost_usd.toFixed(4) : u.cost_usd.toFixed(3)}${saved}`;
}
/** Hover text of the cost line: the model of each kind of work in this answer (chat, news reader, summary, ...). */
export function routesTitle(u: Usage) {
  const r = u.routes || {};
  return Object.entries(r).map(([k, v]) => `${k}: ${v.provider || ''}${v.model ? ` · ${v.model}` : ''} (${v.model_calls} call${v.model_calls === 1 ? '' : 's'}${v.cost_usd ? `, $${v.cost_usd.toFixed(4)}` : ''})`).join(' · ');
}
/** Hover text of a number's source mark. */
export function sourceLabel(m: SourceMark) {
  const s = m.source || ({} as SourceMark['source']);
  if (s.kind === 'tool') return `${m.raw}: from the ${s.name} tool result${s.call != null ? ` (call ${s.call + 1} of this chat)` : ''}${s.audit_id ? ' · click to open it' : ''}`;
  if (s.kind === 'message') return `${m.raw}: from your own message`;
  if (s.kind === 'knowledge') return `${m.raw}: from your knowledge base, memory or instructions`;
  if (s.kind === 'deep_pass') return `${m.raw}: from a tool result of the deep-analysis passes`;
  return `${m.raw}: found in this chat's sources`;
}
const tfLabel = (tf: string) => (tf === '60' ? 'H1' : tf === '240' ? 'H4' : tf === 'D' ? 'D1' : tf === 'W' ? 'W1' : /^\d+$/.test(tf) ? `M${tf}` : tf);

/** Answer text: numbers the grounding check could not find are highlighted; numbers it matched carry a small source
 * mark (hover says which tool result, his message or his knowledge; a tool's mark opens that result from the audit log). */
function MarkedText({ text, marks, sources, onSource }: { text: string; marks?: string[]; sources?: SourceMark[]; onSource?: (m: SourceMark) => void }) {
  const bad = (marks || []).map((m) => m.replace(/ pips$/, '')).filter((m) => m && text.includes(m));
  const src = new Map<string, SourceMark>();
  for (const m of sources || []) {
    const raw = m.raw.replace(/ pips$/, '');
    if (raw && text.includes(raw) && !bad.includes(raw) && !src.has(raw)) src.set(raw, m);
  }
  const raws = [...bad, ...src.keys()];
  if (!raws.length) return <>{text}</>;
  const esc = [...raws].sort((a, b) => b.length - a.length).map((r) => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const parts = text.split(new RegExp(`((?<![\\d.,])(?:${esc.join('|')})(?![\\d]))`, 'g'));
  return <>{parts.map((p, i) => {
    if (bad.includes(p)) return <mark key={i} className="ai-unverified-num" title="Not found in any tool result, knowledge or your message">{p}</mark>;
    const m = src.get(p);
    if (m) {
      const open = m.source?.kind === 'tool' && m.source.audit_id && onSource ? () => onSource(m) : undefined;
      return <span key={i} className={`ai-src-num ${m.source?.kind || ''}`} title={sourceLabel(m)} aria-label={sourceLabel(m)}
        role={open ? 'button' : undefined} tabIndex={open ? 0 : undefined} onClick={open}
        onKeyDown={open ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } } : undefined}>
        {p}<sup className="ai-src-mark" aria-hidden="true">{m.source?.kind === 'tool' ? '⁺' : '·'}</sup></span>;
    }
    return <Fragment key={i}>{p}</Fragment>;
  })}</>;
}

/** The tool result a number came from, read back from the audit log. */
function SourceView({ view, onClose }: { view: { mark: SourceMark; row?: AuditRow; error?: string }; onClose: () => void }) {
  const r = view.row;
  return (
    <div className="ai-card ai-source" role="dialog" aria-label="Source of a number">
      <div className="ai-card-head"><b>Source of {view.mark.raw}</b><span className="ai-grow" />
        <button type="button" className="ai-link" onClick={onClose} aria-label="Close source">Close</button></div>
      {view.error ? <div className="bad">{view.error}</div> : !r ? <div className="muted">Loading…</div> : <>
        <div className="muted">{r.name} · audit row #{r.id} · {new Date(r.time_ms).toLocaleString()}</div>
        {r.args && Object.keys(r.args).length > 0 && <div className="ai-source-args"><span className="muted">Called with</span> <code>{JSON.stringify(r.args)}</code></div>}
        <pre className="ai-source-json">{typeof r.result === 'string' ? r.result : JSON.stringify(r.result, null, 2)}</pre>
      </>}
    </div>
  );
}

const DIR_ICON: Record<string, string> = { bullish: '▲', bearish: '▼', neutral: '◆', unclear: '?' };
/** Headlines for his eyes only: the model got only the checked fields (currency, event, direction, impact). */
function NewsCard({ items }: { items: NewsItem[] }) {
  return (
    <div className="ai-card ai-news" role="group" aria-label="News headlines">
      <div className="ai-card-head"><b>Headlines</b><span className="ai-grow" /><span className="muted">the AI saw only the fields on the right</span></div>
      <ul className="ai-news-list">
        {items.map((n, i) => (
          <li key={i}>
            <span className="ai-news-title">{n.title}</span>
            <span className="ai-news-meta">
              <span className={`ai-bias ${n.direction}`}>{DIR_ICON[n.direction] || '?'} {n.currency}</span>
              <span className="ais-chip">{n.event.replace('_', ' ')}</span>
              <span className={`ais-chip ${n.impact === 'high' ? 'warn' : ''}`}>{n.impact}</span>
              <span className="muted">{n.source}{n.time ? ` · ${n.time.slice(11, 16)} UTC` : ''}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AnalysisCard({ a }: { a: AnalysisData }) {
  const levels = a.levels || [];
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
      {levels.length > 0 && <div className="ai-levels"><span className="muted">Levels</span>{levels.map((l, i) => <span key={i} className="ai-level">{fmtNum(l, 5)}</span>)}</div>}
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

function MiniChart() {
  const ref = useRef<HTMLCanvasElement>(null);
  const [label, setLabel] = useState('');
  async function draw() {
    const st = getState();
    try {
      const rows = await api<Bar[]>(`/bars?${new URLSearchParams({ account_id: st.activeAccount, symbol: st.activeSymbol, timeframe: st.activeTimeframe, limit: '80' })}`);
      const c = ref.current; if (!c || !rows.length) { setLabel('No bars yet'); return; }
      const g = c.getContext('2d'); if (!g) return;
      const W = c.width = c.clientWidth * 2, H = c.height = 240;
      const hi = Math.max(...rows.map((r) => r.high)), lo = Math.min(...rows.map((r) => r.low));
      const Y = (v: number) => H - ((v - lo) / Math.max(hi - lo, 1e-9)) * (H - 16) - 8;
      const w = W / rows.length;
      g.clearRect(0, 0, W, H);
      rows.forEach((r, i) => { const up = r.close >= r.open; g.strokeStyle = g.fillStyle = up ? '#26a69a' : '#ef5350';
        g.beginPath(); g.moveTo(i * w + w / 2, Y(r.high)); g.lineTo(i * w + w / 2, Y(r.low)); g.stroke();
        g.fillRect(i * w + 1, Y(Math.max(r.open, r.close)), Math.max(w - 2, 1), Math.max(Math.abs(Y(r.open) - Y(r.close)), 2)); });
      setLabel(`${st.activeSymbol} ${st.activeTimeframe} · last ${rows[rows.length - 1].close}`);
    } catch (e) { setLabel(errMsg(e)); }
  }
  useEffect(() => { draw(); }, []);
  return <div className="aiq-mini"><canvas ref={ref} aria-label="Live mini chart" />
    <div className="aiq-mini-bar"><span className="muted">{label}</span><button type="button" className="ai-link" onClick={draw}>Refresh</button></div></div>;
}

export function AIChat() {
  const [providers, setProviders] = useState<ProviderOption[]>([]);
  const [provider, setProvider] = useState(localStorage.getItem('tt.ai') || '');
  const [session, setSession] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showMcp, setShowMcp] = useState(false);
  const [routing, setRouting] = useState<{ default_provider?: string; analysis_provider?: string }>({});
  const [fallback, setFallback] = useState('');
  const [deep, setDeep] = useState(false); // off by default; never remembered between starts
  const [deepAsk, setDeepAsk] = useState<{ q: string; pid: string; est: DeepEstimate } | null>(null);
  const [srcView, setSrcView] = useState<{ mark: SourceMark; row?: AuditRow; error?: string } | null>(null);
  const [briefs, setBriefs] = useState<BriefItem[] | null>(null); // the morning-brief panel (null = closed)
  const [briefNew, setBriefNew] = useState(0);
  const [briefOpen, setBriefOpen] = useState<BriefOpen | null>(null);
  const sessionProvider = useRef('');
  const [tab, setTab] = useState<'chat' | 'all' | 'quant'>('chat');
  const [pendingImage, setPendingImage] = useState<string | null>(null);
  const [quantDetail, setQuantDetail] = useState('');
  const [quant, setQuant] = useState<QuantState>(() => parseQuant(localStorage.getItem(QUANT_KEY)));
  const [chatId, setChatId] = useState<string | null>(null);
  const [folder, setFolder] = useState('');
  const [search, setSearch] = useState('');
  const [setupOpen, setSetupOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => { // More menu: Escape / outside click closes, like every other menu
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenuOpen(false); };
    const onDoc = (e: MouseEvent) => { if (!(e.target as HTMLElement).closest('.aiq-menuwrap')) setMenuOpen(false); };
    document.addEventListener('keydown', onKey); document.addEventListener('mousedown', onDoc);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDoc); };
  }, [menuOpen]);
  const fileRef = useRef<HTMLInputElement>(null);
  const saveQuant = (next: QuantState) => { setQuant(next); localStorage.setItem(QUANT_KEY, serializeQuant(next)); };
  const proposals = useApp((s) => s.proposals);
  const accountId = useApp((s) => s.activeAccount);
  const accountName = useApp((s) => s.accounts[s.activeAccount]?.name);
  const accountKind = useApp((s) => s.accounts[s.activeAccount]?.kind);
  // a chat belongs to one account: switching accounts starts a new chat
  useEffect(() => { setSession(null); setMsgs([]); setDeepAsk(null); setChatId(null); setTab('chat'); }, [accountId]);
  const end = useRef<HTMLDivElement>(null);

  const [provErr, setProvErr] = useState('');
  function loadProviders() {
    return Promise.all([api('/settings'),
      api('/ai/instructions').then((r) => ({ r, err: '' })).catch((e) => ({ r: {}, err: loadError('AI model routing', e) })),
    ]).then(([s, { r, err: routingErr }]) => {
      const providers = asArray(s?.ai?.providers);
      if (!providers) { setProvErr(unreadable('AI providers')); return; }
      setProviders(providers);
      setFallback(typeof s.ai.default_provider === 'string' ? s.ai.default_provider : '');
      setRouting(asRecord(r) ?? {});
      // no choice saved yet: the chat route (AI settings > Model routing), or Auto when an analysis provider is set
      if (!localStorage.getItem('tt.ai')) setProvider(r?.analysis_provider ? 'auto' : '');
      // routing failure is shown, not silently treated as "no routing saved"
      setProvErr(routingErr ? `${routingErr} Model routing below may be missing; providers themselves loaded.` : '');
    }).catch((e) => setProvErr(loadError('AI providers', e)));
  }
  useEffect(() => { loadProviders(); }, []);
  // a scheduled morning brief arrives as an engine event: the bell counts it and the notification centre lists it
  useEffect(() => onEngineEvent((e) => {
    if (e.type !== 'ai_brief') return;
    setBriefNew((n) => n + 1);
    notify('info', `Morning brief ready${e.brief?.watchlist?.length ? ` (${e.brief.watchlist.join(', ')})` : ''}`, 'info');
  }), []);
  async function openBriefs() {
    setBriefNew(0);
    try { const h = asArray((await api('/ai/brief?limit=10'))?.history);
      if (h) setBriefs(h); else toast(unreadable('Morning briefs'), 'bad');
    } catch (err) { toast(errMsg(err), 'bad'); }
  }
  async function showBrief(id: number) {
    try { setBriefOpen(await api(`/ai/briefs/${id}`)); } catch (err) { toast(errMsg(err), 'bad'); }
  }
  async function openSource(mark: SourceMark) {
    setSrcView({ mark });
    try { setSrcView({ mark, row: await api(`/ai/audit/${mark.source.audit_id}`) }); }
    catch (err) { setSrcView({ mark, error: errMsg(err) }); }
  }
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs, proposals, deepAsk]);
  useEffect(() => {
    const keep = msgs.filter((m) => m.role === 'user' || m.role === 'ai').map((m) => ({ role: m.role, text: m.text }));
    if (!keep.length) return;
    const id = chatId || `q${Date.now()}`;
    if (!chatId) setChatId(id);
    setQuant((prev) => {
      const old = prev.chats.find((c) => c.id === id);
      const next = upsertChat(prev, { id, title: old?.title || chatTitle(keep.find((m) => m.role === 'user')?.text || ''),
        folder: old?.folder ?? folder, accountId, sessionId: session, provider: sessionProvider.current, updated: Date.now(), msgs: keep });
      localStorage.setItem(QUANT_KEY, serializeQuant(next));
      return next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [msgs, session]);

  const push = (m: Msg) => setMsgs((xs) => [...xs, m]);
  /** Attach something to the newest AI answer of this question (warning marks, cost). */
  const patchLastAi = (patch: Partial<Msg>) => setMsgs((xs) => {
    for (let i = xs.length - 1; i >= 0; i--) {
      if (xs[i].role === 'ai') { const c = xs.slice(); c[i] = { ...c[i], ...patch }; return c; }
      if (xs[i].role === 'user') break;
    }
    return patch.usage ? [...xs, { role: 'note', text: fmtCost(patch.usage as Usage) }] : xs;
  });

  function onEvent(ev: EngineEvent) {
    if (ev.type === 'text' && ev.text) push({ role: 'ai', text: ev.text });
    else if (ev.type === 'tool') push({ role: 'tool', text: `Tool: ${ev.name}${ev.stage ? ` · ${ev.stage}` : ''}` });
    else if (ev.type === 'error') push({ role: 'error', text: ev.message });
    else if (ev.type === 'grounding' && ev.stage === 'revise') push({ role: 'note', text: `Number check: ${ev.unverified.length} number(s) not found in the tool data (${ev.unverified.slice(0, 6).join(', ')}). Asking the AI to fix them…` });
    else if (ev.type === 'grounding' && ev.stage === 'final') patchLastAi({ unverified: ev.unverified?.length ? ev.unverified : undefined, marks: ev.marks || [] });
    else if (ev.type === 'news' && ev.items?.length) push({ role: 'news', text: '', news: ev.items });
    else if (ev.type === 'compaction') push({ role: 'note', text: `The earlier part of this chat was summarised to keep it fast (${ev.removed_messages} messages, about ${Math.round(ev.tokens_before / 1000)}k → ${Math.round(ev.tokens_after / 1000)}k tokens; ${ev.facts} exact tool values kept).` });
    else if (ev.type === 'usage') {
      const u = ev as unknown as Usage; // the usage event carries the Usage fields beside its type
      patchLastAi({ usage: u });
      for (const n of u.route_notes || []) push({ role: 'note', text: `Model routing: ${String(n).slice(0, 240)}` });
      const served = servedByNote(u);
      if (served) push({ role: 'note', text: served });
    }
    else if (ev.type === 'fallback') push({ role: 'note', text: `${ev.from} did not answer (${String(ev.reason || '').slice(0, 120)}). Using ${ev.label || ev.to} instead.` });
    else if (ev.type === 'tool_format') push({ role: 'note', text: `The model's tool call could not be read (${(ev.errors || []).slice(0, 2).join('; ')}). Asking it to send it again…` });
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
    const cmd = parseChartCommand(q);
    if (cmd) {
      if (cmd.symbol) setState({ activeSymbol: cmd.symbol });
      if (cmd.timeframe) setState({ activeTimeframe: cmd.timeframe });
      setText(''); push({ role: 'note', text: `Chart → ${cmd.symbol || getState().activeSymbol} ${cmd.timeframe || getState().activeTimeframe}` });
      return;
    }
    if (deep) {
      // the engine picks the deep route's model; "same as chat" there means the provider picked in this chat
      const pid = provider === 'auto' || provider === '' ? '' : provider;
      try {
        const est = await api(`/ai/deep/estimate?chat_provider_id=${encodeURIComponent(pid)}&q=${encodeURIComponent(q)}&symbol=${encodeURIComponent(getState().activeSymbol || '')}`);
        setDeepAsk({ q, pid, est });
      } catch (e) { toast(errMsg(e), 'bad'); }
      return;
    }
    setText(''); setPendingImage(null);
    setBusy(true);
    push({ role: 'user', text: q });
    const st = getState();
    const pid = pickProvider(q);
    if (!session) sessionProvider.current = pid;
    try {
      for await (const ev of apiStream('/ai/chat', {
        text: setupContext(quant.setup) + q, image_b64: pendingImage || undefined, provider_id: pid, session_id: session, account_id: st.activeAccount,
        chart: { symbol: st.activeSymbol, timeframe: st.activeTimeframe },
      })) {
        if (ev.session_id) setSession(ev.session_id);
        onEvent(ev);
      }
    } catch (e) {
      push({ role: 'error', text: errMsg(e) });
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
        text: q, chat_provider_id: pid || undefined, account_id: st.activeAccount, chart: { symbol: st.activeSymbol, timeframe: st.activeTimeframe },
      })) onEvent(ev);
    } catch (e) {
      push({ role: 'error', text: errMsg(e) });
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
    } catch (e) {
      set('failed');
      toast(errMsg(e), 'bad');
    }
  }

  async function decide(p: Proposal, accept: boolean) {
    try {
      if (accept) {
        if (!confirm(`${(p.account_kind || '').toUpperCase()} account ${p.account_name}: send ${p.side.toUpperCase()} ${p.symbol}, about ${p.decision.volume} lot (re-sized at the live price, never above 1%)?`)) return;
        const r = await api(`/proposals/${p.id}/accept`, { json: {} });
        toast(r.ok ? `AI proposal sent: ${p.symbol}` : `Not sent: ${(r.decision?.reasons || [r.message]).join('; ')}`, r.ok ? 'good' : 'bad');
      } else {
        await api(`/proposals/${p.id}/reject`, { json: {} });
      }
    } catch (e) { toast(errMsg(e), 'bad'); }
    setState({ proposals: getState().proposals.filter((x) => x.id !== p.id) });
  }

  const myChats = quant.chats.filter((c) => !c.accountId || c.accountId === accountId);
  const latestChat = myChats.find((c) => c.id !== chatId);
  const empty = msgs.length === 0 && !briefs;
  function newChat() { setSession(null); setMsgs([]); setDeepAsk(null); setChatId(null); setTab('chat'); }
  function resumeChat(id: string) {
    const c = quant.chats.find((x) => x.id === id); if (!c) return;
    setChatId(c.id); setSession(c.sessionId); sessionProvider.current = c.provider || '';
    setMsgs(c.msgs.map((m) => ({ role: m.role as Msg['role'], text: m.text }))); setTab('chat');
  }
  function askTemplate(t: string) { setText(t); }
  function prepare(p: Proposal) {
    const d = preparePayload(p); if (!d) { toast('Proposal has no valid symbol/side to prepare', 'bad'); return; }
    setState({ activeSymbol: d.symbol });
    window.dispatchEvent(new CustomEvent('tt-signal-prep', { detail: d }));
    toast(`Prepared ${d.side.toUpperCase()} ${d.symbol} in the order ticket — set SL/TP and confirm yourself`, 'info');
  }
  function mic() {
    const w = window as Window & { SpeechRecognition?: VoiceRecognitionCtor; webkitSpeechRecognition?: VoiceRecognitionCtor };
    const SR = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!SR) { toast('Voice input is not available in this build — type instead', 'info'); return; }
    const r = new SR(); r.lang = 'bn-BD'; r.interimResults = false;
    r.onresult = (e) => setText((t) => `${t} ${e.results[0][0].transcript}`.trim());
    r.onerror = () => toast('Voice input failed — type instead', 'bad');
    r.start();
  }
  async function attach(f: File) {
    if (f.type.startsWith('image/')) {
      if (f.size > 3_000_000) { toast('Screenshot too large (3 MB max)', 'bad'); return; }
      const buf = new Uint8Array(await f.arrayBuffer());
      let bin = ''; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      setPendingImage(btoa(bin));
      if (!text.trim()) setText(quantPrompt('screenshot', { symbol: getState().activeSymbol, tf: getState().activeTimeframe }));
      toast('Screenshot attached — Ask to analyse', 'info'); return;
    }
    if (f.size > 200_000) { toast('Attachment too large (200 KB max, text only)', 'bad'); return; }
    const body = await f.text().catch(() => '');
    setText((t) => `${t}
[Attached ${f.name}]
${body.slice(0, 8000)}`.trim());
  }
  const est = deepAsk?.est as DeepEstimate; // only read inside the deepAsk card below
  return (
    <div className="ai">
      <div className="aiq-tabs" role="tablist" aria-label="AI chats">
        <button type="button" role="tab" aria-selected={tab === 'chat'} className={tab === 'chat' ? 'on' : ''} onClick={() => setTab('chat')}>Chat</button>
        <button type="button" role="tab" aria-selected={tab === 'all'} className={tab === 'all' ? 'on' : ''} onClick={() => setTab('all')}>All chats</button>
        <button type="button" role="tab" aria-selected={tab === 'quant'} className={tab === 'quant' ? 'on' : ''} onClick={() => setTab('quant')}>Quant</button>
        <span className="ai-grow" />
        <button type="button" className="aiq-icon" aria-label="New chat" title="New chat" onClick={newChat}>+</button>
        <button type="button" className="aiq-icon" aria-label="Morning briefs" title="Morning briefs" onClick={() => (briefs ? setBriefs(null) : openBriefs())}>
          <Icon name="bell" />{briefNew > 0 && <span className="ai-brief-badge">{briefNew}</span>}</button>
        <span className="aiq-menuwrap">
          <button type="button" className="aiq-icon" aria-label="More" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>⋮</button>
          {menuOpen && <span className="aiq-menu">
            <button type="button" onClick={() => { setMenuOpen(false); setShowSettings(true); }}>AI settings</button>
            <button type="button" onClick={() => { setMenuOpen(false); setSetupOpen(true); }}>Trade setup questions</button>
            <button type="button" onClick={() => { setMenuOpen(false); setShowMcp(!showMcp); }}>Connect AI (MCP)</button>
            <button type="button" onClick={() => { setMenuOpen(false); newChat(); }}>New chat</button>
          </span>}
        </span>
      </div>
      {provErr && <StaleNote message={`${provErr} The provider list may be empty even though providers are set up.`} onRetry={loadProviders} />}
      {showMcp && <McpConnect />}
      {showSettings && <AISettings providers={providers} onClose={() => { setShowSettings(false); loadProviders(); }} />}
      {tab === 'quant' ? (
        <div className="aiq-all aiq-quant">
          <b>Quant coding agent</b>
          <div className="muted">Prompt to code. Generated strategies go to backtest/shadow only — never live/demo execution without your word.</div>
          <textarea rows={4} aria-label="Quant detail or code" placeholder="Describe it, or paste code to fix…"
            value={quantDetail} onChange={(e) => setQuantDetail(e.target.value)} />
          {([['strategy', 'Create strategy', 'Pine code + rules + backtest settings'],
             ['indicator', 'Create indicator', 'Pine code, no repaint/lookahead'],
             ['fix', 'Fix my code', 'Bug explained + whole corrected file'],
             ['backtest', 'Backtest loop', 'Tester settings, pass/fail, next round']] as [QuantFlow, string, string][]).map(([flow, label, sub]) => (
            <button key={flow} type="button" className="aiq-flow" onClick={() => {
              setText(quantPrompt(flow, { symbol: getState().activeSymbol, tf: getState().activeTimeframe }, quantDetail));
              setTab('chat'); }}>
              <b>{label}</b><span className="muted">{sub}</span></button>))}
          <button type="button" className="aiq-flow" onClick={() => fileRef.current?.click()}>
            <b>Screenshot analysis</b><span className="muted">Attach a chart screenshot — vision model reads it</span></button>
          <input ref={fileRef} type="file" accept=".txt,.md,.json,.csv,.png,.jpg,.jpeg,.webp" hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) { attach(f); setTab('chat'); } e.target.value = ''; }} />
          {pendingImage && <div className="muted">Screenshot attached — go to Chat and press Ask.</div>}
          <MiniChart />
          {([['markup', 'Chart reading + markup', 'Levels to draw, exact prices'],
             ['validate', 'Validate code', 'Syntax, repaint, risk — PASS/FAIL'],
             ['loop', 'Autonomous backtest loop', 'Rounds until plateau, shadow only'],
             ['journal-auto', 'Journal automation', 'Tag, lesson, tomorrow rule'],
             ['watchlist-auto', 'Watchlist automation', 'Adds/removes from signals'],
             ['layout-auto', 'Layout automation', 'Session layouts, you confirm'],
             ['library-auto', 'Library automation', 'Find + rank Pine scripts'],
             ['alerts-auto', 'Alerts automation', 'Proposed only, OFF until you enable']] as [QuantFlow2, string, string][]).map(([flow, label, sub]) => (
            <button key={flow} type="button" className="aiq-flow" onClick={() => {
              setText(quantPrompt2(flow, { symbol: getState().activeSymbol, tf: getState().activeTimeframe }, quantDetail));
              setTab('chat'); }}>
              <b>{label}</b><span className="muted">{sub}</span></button>))}
          <div className="aiq-connect">
            <b>Connect external AI</b>
            <span className="muted">Claude, ChatGPT &amp; Codex connect in AI settings › Providers — keys are yours, stored in Credential Manager.</span>
            <button type="button" onClick={() => setShowSettings(true)}>Open providers</button>
          </div>
          <div className="muted">Chart control from chat: /go XAUUSD 15 · /symbol GBPUSD · /tf 60</div>
        </div>
      ) : tab === 'all' ? (
        <div className="aiq-all">
          <input type="search" aria-label="Search chats" placeholder="Search chats…" value={search} onChange={(e) => setSearch(e.target.value)} />
          <div className="aiq-folders">
            <button type="button" className={!folder ? 'on' : ''} onClick={() => setFolder('')}>All</button>
            {quant.folders.map((f) => <button key={f} type="button" className={folder === f ? 'on' : ''} onClick={() => setFolder(f)}>{f}</button>)}
            <button type="button" onClick={() => { const f = prompt('Folder name'); if (f?.trim()) saveQuant({ ...quant, folders: [...new Set([...quant.folders, f.trim()])] }); }}>+ Folder</button>
          </div>
          <ul className="aiq-chatlist">
            {searchChats(myChats.filter((c) => !folder || c.folder === folder), search).map((c) => (
              <li key={c.id} className={c.id === chatId ? 'on' : ''}>
                <button type="button" className="aiq-chat" onClick={() => resumeChat(c.id)}>
                  <b>{c.title}</b><span className="muted">{c.folder ? `${c.folder} · ` : ''}{new Date(c.updated).toLocaleString()}</span>
                </button>
                <button type="button" className="aiq-icon" aria-label={`Rename ${c.title}`} title="Rename" onClick={() => {
                  const t = prompt('Chat title', c.title); if (t?.trim()) saveQuant({ ...quant, chats: quant.chats.map((x) => x.id === c.id ? { ...x, title: t.trim() } : x) }); }}>✎</button>
                <select aria-label="Move to folder" value={c.folder} onChange={(e) => saveQuant({ ...quant, chats: quant.chats.map((x) => x.id === c.id ? { ...x, folder: e.target.value } : x) })}>
                  <option value="">No folder</option>{quant.folders.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
                <button type="button" className="aiq-icon" aria-label={`Delete ${c.title}`} title="Delete" onClick={() => saveQuant({ ...quant, chats: quant.chats.filter((x) => x.id !== c.id) })}>✕</button>
              </li>))}
            {!myChats.length && <li className="muted">No chats yet — start one in the Chat tab.</li>}
            {myChats.length > 0 && searchChats(myChats.filter((c) => !folder || c.folder === folder), search).length === 0 &&
              <li className="muted">No chat matches{search ? ` “${search}”` : ''}{folder ? ` in ${folder}` : ''}.</li>}
          </ul>
        </div>
      ) : (
      <div className="ai-log">
        {empty && (
          <div className="aiq-empty">
            
            <h2>{greeting(new Date().getHours())}</h2>
            <div className="muted">Chat for {accountName ?? '—'} ({accountKind}). The AI can only propose; you confirm.</div>
            <div className="aiq-chips">
              <button type="button" onClick={() => askTemplate(`Analyse my current chart ${getState().activeSymbol} ${getState().activeTimeframe}: bias, key levels, invalidation, and a plan. Propose only.`)}>Try <b>My chart</b></button>
              {latestChat && <button type="button" onClick={() => resumeChat(latestChat.id)}>Your latest chat<b>{latestChat.title}</b></button>}
            </div>
            {!quant.setup.done && !quant.setup.dismissed && !setupOpen && (
              <div className="aiq-setup-card">
                <span>Answer a few quick questions and AI tunes to how you trade.</span>
                <button type="button" className="ai-link" onClick={() => setSetupOpen(true)}>Set up</button>
                <button type="button" className="aiq-icon" aria-label="Dismiss setup" onClick={() => saveQuant({ ...quant, setup: { ...quant.setup, dismissed: true } })}>✕</button>
              </div>)}
            {setupOpen && (
              <form className="aiq-setup" onSubmit={(e) => { e.preventDefault(); const fd = new FormData(e.currentTarget);
                saveQuant({ ...quant, setup: { riskStyle: String(fd.get('riskStyle') || ''), sessions: String(fd.get('sessions') || ''), pairs: String(fd.get('pairs') || ''), dismissed: false, done: true } });
                setSetupOpen(false); toast('Saved — AI will tune proposals to this', 'good'); }}>
                <label>Risk style<input name="riskStyle" defaultValue={quant.setup.riskStyle} placeholder="scalp / intraday / swing" /></label>
                <label>Sessions<input name="sessions" defaultValue={quant.setup.sessions} placeholder="London, New York" /></label>
                <label>Pairs<input name="pairs" defaultValue={quant.setup.pairs} placeholder="XAUUSD, GBPUSD" /></label>
                <div className="p-actions"><button type="button" onClick={() => setSetupOpen(false)}>Cancel</button>
                <button type="submit" className="primary">Save</button></div>
              </form>)}
          </div>)}
        {briefs && (
          <div className="ai-card ai-briefs" role="group" aria-label="Morning briefs">
            <div className="ai-card-head"><b>Morning briefs</b><span className="ai-grow" /><button type="button" className="ai-link" onClick={() => { setBriefs(null); setBriefOpen(null); }}>Close</button></div>
            {!briefs.length && <div className="muted">No briefs yet. Turn on the schedule in AI settings › Routing.</div>}
            <ul className="ai-brief-list">
              {briefs.map((b) => (
                <li key={b.id}>
                  <button type="button" className="ai-link" onClick={() => showBrief(b.id)}>{new Date(b.created_ms).toLocaleString()}</button>
                  <span className={`ais-chip ${b.status === 'ok' ? 'ok' : 'warn'}`}>{b.status}</span>
                  <span className="muted">{b.trigger} · {b.watchlist}{b.delivered?.includes('telegram') ? ' · sent to Telegram' : ''}</span>
                  {b.status !== 'ok' && b.error && <div className="muted">{b.error}</div>}
                </li>
              ))}
            </ul>
            {briefOpen && <div className="ai-brief-text" aria-label="Brief text">{briefOpen.text || briefOpen.error}
              {(() => { try { const u = JSON.parse(briefOpen.unverified || '[]'); return u.length ? <div className="ai-unverified"><Icon name="alert" size={14} /> Unverified numbers: {u.join(', ')}</div> : null; } catch { return null; } })()}</div>}
          </div>
        )}
        {msgs.map((m, i) => {
          if (m.role === 'analysis') return <AnalysisCard key={i} a={m.analysis!} />;
          if (m.role === 'news') return <NewsCard key={i} items={m.news || []} />;
          if (m.role === 'pending') return (
            <div key={i} className={`ai-card ai-pending ${m.status}`} role="group" aria-label="Waiting for your confirmation">
              <div className="ai-card-head"><b>{PENDING_TITLE[m.action!.kind] || 'Confirm?'}</b><span className="ai-grow" />
                <span className={m.status === 'done' ? 'good' : m.status === 'failed' ? 'bad' : 'muted'}>{m.status === 'done' ? 'done' : m.status === 'dismissed' ? 'dismissed' : m.status === 'failed' ? 'failed' : 'needs your click'}</span></div>
              <PendingDetails action={m.action!} />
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
              {m.role === 'ai' ? <MarkedText text={m.text} marks={m.unverified} sources={m.marks} onSource={openSource} /> : m.text}
              {m.role === 'ai' && m.unverified?.length ? (
                <div className="ai-unverified" role="note"><Icon name="alert" size={14} /> These numbers were not found in tool results, knowledge or your message: {m.unverified.join(', ')}. Treat them as unverified.</div>
              ) : null}
              {m.role === 'ai' && m.usage ? (
                <div className="ai-usage" title={`${m.usage.model_calls} model call(s) · ${m.usage.providers.join(', ')}${m.usage.routes ? ` · ${routesTitle(m.usage)}` : ''}${m.usage.day_spend_usd != null ? ` · today $${m.usage.day_spend_usd.toFixed(3)}` : ''}${m.usage.month_spend_usd != null ? ` · this month $${m.usage.month_spend_usd.toFixed(2)}` : ''}`}>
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
              <button className="primary" disabled={!p.decision.allowed} onClick={() => prepare(p)}>Prepare in ticket</button>
            </div>
            <div className="muted ai-card-foot">Proposal only — Prepare fills the ticket; you set SL/TP and confirm.</div>
          </div>
        ))}
        {srcView && <SourceView view={srcView} onClose={() => setSrcView(null)} />}
        {deepAsk && (
          <div className="ai-card ai-deep-confirm" role="group" aria-label="Deep analysis cost">
            <div className="ai-card-head"><b>Run deep analysis?</b><span className="ai-grow" /><span className="muted">{est.label}{est.model ? ` · ${est.model}` : ''}</span></div>
            {est.route_note && <div className="ai-card-foot warn" role="note">Model routing: {est.route_note}</div>}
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
      </div>)}
      {tab === 'chat' && (<>
      {slashMatches(text).length > 0 && (
        <div className="aiq-slash" role="listbox" aria-label="Slash commands">
          {slashMatches(text).map((c) => (
            <button key={c.cmd} type="button" onClick={() => setText(c.template({ symbol: getState().activeSymbol, tf: getState().activeTimeframe }))}>
              <b>/{c.cmd}</b><span className="muted">{c.label}</span></button>))}
        </div>)}
      <div className="aiq-composer">
        <div className="aiq-composer-top">
          <select aria-label="Add to folder" value={folder} onChange={(e) => setFolder(e.target.value)}>
            <option value="">Add to folder</option>{quant.folders.map((f) => <option key={f} value={f}>{f}</option>)}
          </select>
          <button type="button" className="ai-link" onClick={() => setText('/')}>/ commands</button>
          <span className="ai-grow" />
          <button type="button" className={`ai-deep-toggle${deep ? ' on' : ''}`} aria-pressed={deep} disabled={busy}
            title="Deep analysis: bull, bear and risk passes plus a judge. Estimate shown before it runs."
            onClick={() => { setDeep(!deep); setDeepAsk(null); }}>Deep</button>
        </div>
        <textarea rows={3} value={text} aria-label="Message AI"
          placeholder={deep ? 'Deep analysis: যেমন XAUUSD H4 থেকে London plan' : 'জিজ্ঞেস করো: XAUUSD H4 bias কী? /chart লিখলেও হবে…'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); } }} />
        <div className="aiq-composer-bottom">
          <button type="button" className="aiq-icon" aria-label="Attach text file" title="Attach a text file" onClick={() => fileRef.current?.click()}>+</button>
          <input ref={fileRef} type="file" accept=".txt,.md,.json,.csv,.png,.jpg,.jpeg,.webp" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) attach(f); e.target.value = ''; }} />
          <select className="aiq-model" aria-label="AI provider" value={provider}
            onChange={(e) => { setProvider(e.target.value); localStorage.setItem('tt.ai', e.target.value); setSession(null); }}>
            <option value="">Chat route (AI settings)</option>
            {routing.analysis_provider && <option value="auto">Auto</option>}
            {providers.map((pr) => <option key={pr.id} value={pr.id}>{pr.label || pr.id}{pr.model ? ` · ${pr.model}` : ''}{pr.key_ref && !pr.has_key ? ' (no key)' : ''}</option>)}
          </select>
          <span className="ai-grow" />
          <button type="button" className="aiq-icon" aria-label="Voice input" title="Voice input" onClick={mic}>Mic</button>
          <button className="primary aiq-send" disabled={busy || !text.trim()} onClick={ask}>{busy ? '…' : deep ? 'Estimate' : '↑'}</button>
        </div>
      </div>
      <div className="aiq-footer">
        <button type="button" className="ai-link" onClick={() => setShowSettings(true)}>Or connect Claude, ChatGPT &amp; Codex</button>
        <span className="muted">AI can make mistakes. Check important results before you trade.</span>
      </div>
      </>)}
    </div>
  );
}
