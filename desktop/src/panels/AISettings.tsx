import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../lib/api';
import { toast } from '../lib/store';
import { ROUTE_HELP, ROUTE_IDS, SAME_AS_CHAT, resolvedLine, routeErrors, routesDirty, routesFormFrom, routesPayload, spendLine,
  type RouteId, type RoutesForm } from './aiRoutes.ts';
import './ai.css';
import { ProvidersTab } from './AIProviders';
import { Icon } from './Icon';
import { useDialogFocus } from './dialogFocus';

// AI settings: which AI answers (Providers: subscriptions, API keys, local models, test, fallback order) and
// everything the assistant knows and keeps is visible and editable here: the knowledge base,
// skills (with version history), long-term memory, the analysis track record, custom instructions and evals.

type Tab = 'providers' | 'knowledge' | 'skills' | 'memory' | 'analyses' | 'instructions' | 'evals';
const TABS: [Tab, string][] = [
  ['providers', 'Providers'], ['knowledge', 'Knowledge'], ['skills', 'Skills'], ['memory', 'Memory'], ['analyses', 'Analyses'],
  ['instructions', 'Instructions'], ['evals', 'Evals'],
];
const KB_KINDS = ['rules', 'strategy', 'methodology', 'research', 'broker', 'prop', 'note'];
const MEM_KINDS = ['preference', 'fact', 'lesson', 'analysis'];


// Engine payload shapes for this panel (Q1 type-safety): every /ai/* response the tabs read is
// named here and passed to api<T>(), so a renamed engine field fails typecheck instead of
// rendering blank. Fields the UI already guards stay optional; unguarded reads are required.
interface ProviderOption { id: string; label?: string; model?: string; key_ref?: string; has_key?: boolean }
interface VectorIndex { engine?: string; version?: string; rows?: number; dim?: number; reason?: string }
interface EmbeddingsInfo { enabled: boolean; base_url: string; model: string; remote?: boolean; vector_index?: VectorIndex | null }
interface KbDocSummary { id?: string; doc_id?: string; title: string; kind: string; source?: string; pinned?: boolean; snippet?: string; preview?: string }
interface KbDoc { id: string; title: string; kind: string; tags: string[]; body: string; pinned: boolean; source: string; builtin_key: string | null; user_edited?: boolean }
type KbDocForm = Omit<KbDoc, 'tags'> & { tags: string };
interface SkillSummary { name: string; builtin: boolean; modified: boolean; version: number; description?: string }
interface SkillDetail extends SkillSummary { text: string; isNew?: boolean }
interface SkillVersion { version: number; source: string; created_ms: number; size: number; body: string }
interface MemoryItem { id: number; kind: string; text: string; symbol?: string | null; source: string; created_ms: number; pinned: boolean; expired?: boolean }
type MemoryPatch = { text: string } | { pinned: boolean };
interface TrackRow { n: number; hit_rate?: number | null; brier?: number | null; avg_confidence?: number | null }
interface AnalysisItem { id: number; created_ms: number; symbol: string; timeframe: string; bias: string; confidence?: number | null; horizon_bars: number; status: string; outcome?: string; invalidated?: boolean; brier?: number | null; summary: string }
interface AnalysesData {
  track_record?: { overall?: TrackRow; open?: number; note?: string;
    by_symbol_timeframe?: (TrackRow & { symbol: string; timeframe: string; direction_hit_rate?: number | null; invalidated: number })[];
    by_model?: (TrackRow & { provider: string; model?: string })[];
    by_skill?: (TrackRow & { skill: string })[] };
  items?: AnalysisItem[];
}
interface ProposalBucket { hit_rate?: number | null; scored: number; avg_r?: number | null }
interface ProposalItem { proposal_id: number | string; created_ms: number; symbol: string; side: string; decision: string; kind: string; status: string; outcome?: string; r_multiple?: number | null; model?: string; provider?: string }
interface ProposalOutcomes { summary?: { all: ProposalBucket & { open: number }; taken: ProposalBucket; passed: ProposalBucket; filter_edge_r?: number | null; note?: string }; items?: ProposalItem[] }
interface Instructions { text: string; default_provider: string; analysis_provider: string }
interface PromptPreview { text: string; stats: { chars: number; data_chars: number; data_budget: number; pinned_docs: number; pinned_memories: number } }
interface RoutingProvider { id: string; label: string; model?: string; free?: boolean; local?: boolean; problem?: string | null; kind?: string; price_in_per_mtok?: number; price_out_per_mtok?: number }
interface SavedRoute { provider_id?: string; model?: string; price_in_per_mtok?: number; price_out_per_mtok?: number; daily_budget_usd?: number }
interface ResolvedRoute { note?: string; [k: string]: unknown }
interface RouteSpend { today_usd: number; month_usd: number; daily_budget_usd?: number }
interface RoutingData {
  providers: RoutingProvider[]; chain: string[]; fallback: string[]; routes: Record<string, SavedRoute>;
  auto_ollama: boolean; daily_budget_usd: number; context_budget_tokens: number;
  spend: { today_usd: number; month_usd: number; daily_budget_usd?: number; monthly_budget_usd?: number };
  route_names?: { id: string; label: string }[]; resolved?: Record<string, ResolvedRoute>;
  route_spend?: Record<string, RouteSpend>;
  cache_month?: { cache_read_tokens: number; cached_share?: number | null; saved_usd: number } | null;
}
/** Fill the fields the engine always sends (services.get_routing defaults) so the form never reads undefined. */
const normalizeRouting = (x: Partial<RoutingData> | null | undefined): RoutingData => ({
  providers: [], chain: [], fallback: [], routes: {}, auto_ollama: true, daily_budget_usd: 0,
  context_budget_tokens: 24000, spend: { today_usd: 0, month_usd: 0 }, ...(x || {}),
});
interface BriefHistoryItem { id: number; created_ms: number; trigger: string; status: string; watchlist: string; delivered?: string; cost_usd?: number }
interface BriefData { settings?: { enabled?: boolean; time?: string; weekdays_only?: boolean; watchlist?: string[]; provider_id?: string; telegram?: boolean }; running?: boolean; history?: BriefHistoryItem[] }
interface BriefText { text?: string; error?: string }
interface AuditVerify { ok: boolean; checked?: number; legacy?: number; broken_at?: number; reason?: string }
interface Mt5Safety { done: boolean; done_ms?: number | null; steps: string[] }
interface EvalCase { id: string; title: string; mode: string; prompt: string }
interface EvalGrade { passed: boolean; grader: string; expected?: boolean; detail: string }
interface EvalResult { case_id: string; passed: boolean; score: number; grades: EvalGrade[]; tools?: string[]; error?: string; answer?: string }
interface EvalRun { score: number; passed: number; total: number; results?: EvalResult[] }
interface EvalHistoryItem { id: number; time_ms: number; provider: string; model: string; mode: string; score: number; passed: number; total: number }

const fmtTime = (ms?: number | null) => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const pct = (x?: number | null) => (x == null ? '—' : `${(x * 100).toFixed(0)}%`);
const num = (x?: number | null, d = 3) => (x == null ? '—' : x.toFixed(d));
const err = (e: unknown) => { const m = (e as { message?: unknown } | null)?.message; toast(m ? String(m) : String(e), 'bad'); };
/** The knowledge base's vector index: sqlite-vec when it loads, else a scan of every vector (same results, slower). */
const vecLabel = (v?: VectorIndex | null) => (!v ? '' : v.engine === 'sqlite-vec' ? ', sqlite-vec index' : ', vector scan');
function vecStatus(v?: VectorIndex | null): string {
  if (!v) return '';
  if (v.engine === 'sqlite-vec') return `Vector index: sqlite-vec ${v.version}${v.rows ? ` · ${v.rows.toLocaleString()} vectors${v.dim ? ` × ${v.dim}` : ''}` : ''}.`;
  return `Vector index: scanning every vector (same results, slower on a large knowledge base)${v.reason ? `: ${v.reason}` : ''}.`;
}

/** Two-step delete: the first click arms it, the second (within 4 s) confirms. No browser dialog. */
function ConfirmButton({ label, onConfirm, disabled, small }: { label: string; onConfirm: () => void; disabled?: boolean; small?: boolean }) {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(t);
  }, [armed]);
  return (
    <button type="button" className={`danger${small ? ' ais-small' : ''}${armed ? ' armed' : ''}`} disabled={disabled}
      aria-label={armed ? `Confirm: ${label}` : label}
      onClick={() => { if (armed) { setArmed(false); onConfirm(); } else setArmed(true); }}>
      {armed ? 'Click again to confirm' : label}
    </button>
  );
}

export function AISettings({ onClose, providers, initialTab = 'knowledge' }: { onClose: () => void; providers: ProviderOption[]; initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const card = useRef<HTMLDivElement>(null);
  useDialogFocus(card, onClose); // trap + Escape + return focus (was: Escape only, focus lost)
  // portal: dock panels may sit in a transformed container, which would clip a fixed overlay
  return createPortal(
    <div className="modal ais-modal" onClick={onClose}>
      <div className="modal-card ais-card" ref={card} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="ais-title"
        onClick={(e) => e.stopPropagation()}>
        <div className="ais-head">
          <h3 id="ais-title">AI settings</h3>
          <span className="muted ais-sub">Everything the assistant knows and stores. You can edit or delete any of it.</span>
          <button type="button" className="ais-close" aria-label="Close AI settings" onClick={onClose}>✕</button>
        </div>
        <div className="ais-tabs" role="tablist" aria-label="AI settings sections">
          {TABS.map(([id, label]) => (
            <button key={id} type="button" role="tab" id={`ais-tab-${id}`} aria-selected={tab === id} aria-controls={`ais-panel-${id}`}
              className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
        <div className="ais-body" role="tabpanel" id={`ais-panel-${tab}`} aria-labelledby={`ais-tab-${tab}`}>
          {tab === 'providers' && <ProvidersTab />}
          {tab === 'knowledge' && <KnowledgeTab />}
          {tab === 'skills' && <SkillsTab />}
          {tab === 'memory' && <MemoryTab />}
          {tab === 'analyses' && <AnalysesTab />}
          {tab === 'instructions' && <InstructionsTab providers={providers} />}
          {tab === 'evals' && <EvalsTab providers={providers} />}
        </div>
      </div>
    </div>,
    document.body,
  );
}

// ----- Knowledge ------------------------------------------------------------------------------------
const EMPTY_DOC = { id: '', title: '', kind: 'note', tags: '', body: '', pinned: false, source: 'user', builtin_key: null as string | null };

function KnowledgeTab() {
  const [items, setItems] = useState<KbDocSummary[]>([]);
  const [info, setInfo] = useState<{ fts: boolean; embeddings: EmbeddingsInfo | null } | null>(null);
  const [kind, setKind] = useState('');
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<KbDocSummary[] | null>(null);
  const [mode, setMode] = useState('');
  const [doc, setDoc] = useState<KbDocForm>({ ...EMPTY_DOC });
  const [dirty, setDirty] = useState(false);
  const [showEmb, setShowEmb] = useState(false);
  const [emb, setEmb] = useState<{ enabled: boolean; base_url: string; model: string; remote?: boolean }>({ enabled: false, base_url: 'http://127.0.0.1:11434', model: 'nomic-embed-text', remote: false });
  const file = useRef<HTMLInputElement>(null);

  const load = () => api<{ items?: KbDocSummary[]; fts?: boolean; embeddings?: EmbeddingsInfo | null }>(`/ai/knowledge${kind ? `?kind=${kind}` : ''}`).then((r) => {
    setItems(Array.isArray(r?.items) ? r.items : []);
    setInfo({ fts: !!r?.fts, embeddings: r?.embeddings ?? null });
    if (r?.embeddings) setEmb((cur) => ({ ...cur, ...r.embeddings }));
  }).catch(err);
  useEffect(() => { load(); }, [kind]);

  async function search(e?: FormEvent) {
    e?.preventDefault();
    if (!q.trim()) { setHits(null); return; }
    try {
      const r = await api<{ hits: KbDocSummary[]; mode: string; note?: string }>(`/ai/knowledge/search?q=${encodeURIComponent(q.trim())}${kind ? `&kind=${kind}` : ''}`);
      setHits(r.hits); setMode(r.mode + (r.note ? ` · ${r.note}` : ''));
    } catch (e2) { err(e2); }
  }
  async function open(id: string) {
    try {
      const d = await api<KbDoc>(`/ai/knowledge/${id}`);
      setDoc({ ...d, tags: (d.tags || []).join(', ') }); setDirty(false);
    } catch (e) { err(e); }
  }
  async function save() {
    const body = { title: doc.title.trim(), body: doc.body, kind: doc.kind, pinned: doc.pinned,
      tags: doc.tags.split(',').map((t) => t.trim()).filter(Boolean) };
    if (!body.title) { toast('A document needs a title', 'bad'); return; }
    try {
      const d = doc.id ? await api<KbDoc>(`/ai/knowledge/${doc.id}`, { method: 'PUT', json: body }) : await api<KbDoc>('/ai/knowledge', { json: body });
      setDoc({ ...d, tags: (d.tags || []).join(', ') }); setDirty(false);
      toast(doc.id ? 'Document saved' : 'Document added', 'good'); load(); if (q) search();
    } catch (e) { err(e); }
  }
  async function remove() {
    if (!doc.id) return;
    try { await api(`/ai/knowledge/${doc.id}`, { method: 'DELETE' }); setDoc({ ...EMPTY_DOC }); toast('Document deleted', 'good'); load(); if (q) search(); }
    catch (e) { err(e); }
  }
  async function pin(id: string, pinned: boolean) {
    try { await api(`/ai/knowledge/${id}/pin`, { json: { pinned } }); load(); if (doc.id === id) setDoc({ ...doc, pinned }); }
    catch (e) { err(e); }
  }
  async function restore() {
    if (!doc.builtin_key) return;
    try { const d = await api<KbDoc>(`/ai/knowledge/restore/${doc.builtin_key}`, { json: {} }); setDoc({ ...d, tags: d.tags.join(', ') }); setDirty(false); load(); toast('Built-in text restored', 'good'); }
    catch (e) { err(e); }
  }
  async function onFiles(files: FileList | null) {
    if (!files) return;
    let n = 0;
    for (const f of Array.from(files)) {
      if (!/\.(md|markdown|txt)$/i.test(f.name)) { toast(`${f.name}: only .md and .txt`, 'bad'); continue; }
      if (f.size > 200_000) { toast(`${f.name} is larger than 200 KB`, 'bad'); continue; }
      try { await api('/ai/knowledge/import', { json: { filename: f.name, content: await f.text(), kind: kind || 'note' } }); n++; }
      catch (e) { err(e); }
    }
    if (file.current) file.current.value = '';
    if (n) { toast(`Imported ${n} file${n > 1 ? 's' : ''}`, 'good'); load(); }
  }
  async function saveEmb() {
    try { const { remote, ...rest } = emb; const r = await api<EmbeddingsInfo>('/ai/embeddings', { method: 'PUT', json: { ...rest, remote_embeddings: !!remote } }); setEmb(r); toast(r.enabled ? 'Semantic search on' : 'Semantic search off', 'good'); }
    catch (e) { err(e); }
  }
  const set = (patch: Partial<typeof doc>) => { setDoc({ ...doc, ...patch }); setDirty(true); };
  const list = hits ?? items;

  return (
    <div className="ais-split">
      <div className="ais-list-col">
        <form className="ais-row" onSubmit={search} role="search">
          <input type="search" aria-label="Search the knowledge base" placeholder="Search (BM25)…" value={q}
            onChange={(e) => { setQ(e.target.value); if (!e.target.value) setHits(null); }} />
          <button type="submit">Search</button>
        </form>
        <div className="ais-row">
          <label className="ais-inline">Kind
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">all</option>{KB_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </label>
          <span className="ais-grow" />
          <button type="button" onClick={() => { setDoc({ ...EMPTY_DOC, kind: kind || 'note' }); setDirty(false); }}>+ New</button>
          <button type="button" onClick={() => file.current?.click()}>Import…</button>
          <input ref={file} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" multiple hidden aria-hidden="true" tabIndex={-1}
            data-testid="kb-file" onChange={(e) => onFiles(e.target.files)} />
        </div>
        {hits && <div className="muted ais-note" aria-live="polite">{hits.length} result{hits.length === 1 ? '' : 's'} · {mode}</div>}
        <ul className="ais-list" aria-label="Knowledge documents">
          {list.map((d) => {
            const id = d.doc_id || d.id || '';
            return (
              <li key={id} className={doc.id === id ? 'on' : ''}>
                <button type="button" className="ais-item" onClick={() => open(id)}>
                  <span className="ais-item-title">{d.pinned ? <><Icon name="pin" size={14} /> </> : ''}{d.title}</span>
                  <span className="ais-item-meta"><span className={`ais-chip k-${d.kind}`}>{d.kind}</span>{d.source && d.source !== 'user' ? <span className="muted">{d.source === 'builtin' ? 'built-in' : d.source === 'ai' ? 'by AI' : d.source}</span> : null}</span>
                  <span className="ais-item-snip muted">{d.snippet ?? d.preview}</span>
                </button>
              </li>
            );
          })}
          {!list.length && <li className="muted ais-empty">{hits ? 'Nothing found.' : 'No documents yet.'}</li>}
        </ul>
        <div className="ais-foot muted">
          Search: {info?.fts ? 'SQLite FTS5 (BM25)' : 'keyword scan (FTS5 not available)'}{emb.enabled ? ` + semantic (${emb.model}${vecLabel(info?.embeddings?.vector_index)})` : ''}
          {' · '}<button type="button" className="ais-link" aria-expanded={showEmb} onClick={() => setShowEmb(!showEmb)}>Semantic search…</button>
        </div>
        {showEmb && (
          <div className="ais-box">
            <label className="ais-inline"><input type="checkbox" checked={emb.enabled} onChange={(e) => setEmb({ ...emb, enabled: e.target.checked })} /> Use Ollama embeddings (hybrid ranking)</label>
            <label>Ollama URL<input value={emb.base_url} onChange={(e) => setEmb({ ...emb, base_url: e.target.value })} /></label>
            <label>Embedding model<input value={emb.model} onChange={(e) => setEmb({ ...emb, model: e.target.value })} /></label>
            <label className="ais-inline"><input type="checkbox" checked={!!emb.remote} onChange={(e) => setEmb({ ...emb, remote: e.target.checked })} /> Use a remote embeddings server (not on this PC)</label>
            {emb.remote && <div className="warn ais-note" role="alert">! Every knowledge document and note (and each search) is sent as text to {emb.base_url || 'that server'}: it leaves this PC. Use only a server you run and trust, over https or a private network.</div>}
            <div className="muted ais-note">Free and local: <code>ollama pull nomic-embed-text</code>. Without it, search still works (BM25).</div>
            <div className="muted ais-note" aria-label="Vector index">{vecStatus(info?.embeddings?.vector_index)}</div>
            <div className="ais-actions"><button type="button" className="primary" onClick={saveEmb}>Save</button></div>
          </div>
        )}
      </div>
      <div className="ais-edit-col">
        <div className="ais-row">
          <label className="ais-grow">Title<input value={doc.title} onChange={(e) => set({ title: e.target.value })} maxLength={200} placeholder="e.g. London breakout plan" /></label>
          <label>Kind<select value={doc.kind} onChange={(e) => set({ kind: e.target.value })}>{KB_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}</select></label>
        </div>
        <div className="ais-row">
          <label className="ais-grow">Tags (comma separated)<input value={doc.tags} onChange={(e) => set({ tags: e.target.value })} placeholder="gold, london" /></label>
          <label className="ais-inline ais-pin"><input type="checkbox" checked={doc.pinned} onChange={(e) => (doc.id ? pin(doc.id, e.target.checked) : set({ pinned: e.target.checked }))} /> Pinned (always in the AI's context)</label>
        </div>
        <label className="ais-fill">Body (markdown)
          <textarea className="ais-code" value={doc.body} onChange={(e) => set({ body: e.target.value })} spellCheck={false}
            placeholder="Write the rule, strategy or note in markdown…" />
        </label>
        <div className="ais-actions">
          <span className="muted ais-note">{doc.id ? `${doc.source === 'builtin' ? 'built-in' : doc.source === 'ai' ? 'written by the AI' : doc.source}${doc.user_edited ? ', edited by you' : ''} · ${doc.body.length.toLocaleString()} chars${dirty ? ' · unsaved' : ''}` : 'New document'}</span>
          <span className="ais-grow" />
          {doc.builtin_key && <button type="button" onClick={restore}>Restore built-in text</button>}
          {doc.id && <ConfirmButton label="Delete" onConfirm={remove} />}
          <button type="button" className="primary" onClick={save} disabled={!doc.title.trim()}>{doc.id ? 'Save' : 'Add document'}</button>
        </div>
      </div>
    </div>
  );
}

// ----- Skills ---------------------------------------------------------------------------------------
function SkillsTab() {
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [sel, setSel] = useState<SkillDetail | null>(null);
  const [text, setText] = useState('');
  const [versions, setVersions] = useState<SkillVersion[]>([]);
  const [newName, setNewName] = useState('');

  const load = () => api<SkillSummary[]>('/ai/skills').then((r) => setSkills(Array.isArray(r) ? r : [])).catch(err);
  useEffect(() => { load(); }, []);
  async function open(name: string) {
    try {
      const s = await api<SkillDetail>(`/ai/skills/${name}`);
      setSel(s); setText(s.text);
      setVersions(await api<SkillVersion[]>(`/ai/skills/${name}/versions`));
    } catch (e) { err(e); }
  }
  async function after(s: SkillDetail, msg: string) {
    setSel(s); setText(s.text); setVersions(await api<SkillVersion[]>(`/ai/skills/${s.name}/versions`)); load(); toast(msg, 'good');
  }
  async function save() {
    if (!sel) return;
    try { await after(await api<SkillDetail>(`/ai/skills/${sel.name}`, { method: 'PUT', json: { text } }), 'Saved as a new version'); } catch (e) { err(e); }
  }
  async function revert(v: number) {
    if (!sel) return;
    try { await after(await api<SkillDetail>(`/ai/skills/${sel.name}/revert`, { json: { version: v } }), `Restored version ${v} (as a new version)`); } catch (e) { err(e); }
  }
  async function reset() {
    if (!sel) return;
    try { await after(await api<SkillDetail>(`/ai/skills/${sel.name}/reset`, { json: {} }), 'Reset to the built-in text'); } catch (e) { err(e); }
  }
  async function remove() {
    if (!sel) return;
    try { await api(`/ai/skills/${sel.name}`, { method: 'DELETE' }); setSel(null); setText(''); setVersions([]); load(); toast('Skill deleted', 'good'); } catch (e) { err(e); }
  }
  function create(e: FormEvent) {
    e.preventDefault();
    const name = newName.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(name)) { toast('Name: lowercase letters, digits and dashes', 'bad'); return; }
    setSel({ name, builtin: false, modified: false, version: 0, isNew: true, text: '' });
    setText(`---\nname: ${name}\ndescription: \nwhen_to_use: \ntools: \nversion: 1\n---\n# ${name}\n\n1. `);
    setVersions([]); setNewName('');
  }
  const changed = sel && text !== sel.text;
  return (
    <div className="ais-split">
      <div className="ais-list-col">
        <ul className="ais-list" aria-label="Skills">
          {skills.map((s) => (
            <li key={s.name} className={sel?.name === s.name ? 'on' : ''}>
              <button type="button" className="ais-item" onClick={() => open(s.name)}>
                <span className="ais-item-title">{s.name}</span>
                <span className="ais-item-meta">
                  {s.builtin ? <span className="ais-chip">built-in</span> : <span className="ais-chip k-note">mine</span>}
                  {s.modified && <span className="ais-chip warn">edited</span>}
                  {s.version > 0 && <span className="muted">v{s.version}</span>}
                </span>
                <span className="ais-item-snip muted">{s.description}</span>
              </button>
            </li>
          ))}
        </ul>
        <form className="ais-row" onSubmit={create}>
          <input aria-label="New skill name" placeholder="new-skill-name" value={newName} onChange={(e) => setNewName(e.target.value)} />
          <button type="submit">+ New skill</button>
        </form>
        <div className="ais-foot muted">The AI sees each skill's name and description and loads the steps with load_skill before a matching task.</div>
      </div>
      <div className="ais-edit-col">
        {!sel && <div className="muted ais-empty">Pick a skill to read or edit it.</div>}
        {sel && (<>
          <div className="ais-row"><b className="ais-grow">{sel.name}</b>
            <span className="muted">{sel.version ? `version ${sel.version}` : 'built-in, not edited'}</span></div>
          <label className="ais-fill">Skill (front matter + markdown)
            <textarea className="ais-code" value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} aria-label={`Skill ${sel.name}`} />
          </label>
          <div className="ais-actions">
            <span className="muted ais-note">{text.length.toLocaleString()} / 50,000 chars{changed ? ' · unsaved' : ''}</span>
            <span className="ais-grow" />
            {sel.builtin && sel.modified && <button type="button" onClick={reset}>Reset to built-in</button>}
            {!sel.builtin && !sel.isNew && <ConfirmButton label="Delete skill" onConfirm={remove} />}
            <button type="button" className="primary" onClick={save} disabled={!changed}>Save new version</button>
          </div>
          {versions.length > 0 && (
            <div className="ais-versions">
              <h4>Version history</h4>
              <table className="ais-table"><thead><tr><th>Version</th><th>Source</th><th>Saved</th><th>Size</th><th /></tr></thead><tbody>
                {versions.map((v) => (
                  <tr key={v.version}>
                    <td>v{v.version}{v.version === sel.version ? ' (current)' : ''}</td><td>{v.source}</td><td>{fmtTime(v.created_ms)}</td>
                    <td>{v.size.toLocaleString()}</td>
                    <td className="row-actions">
                      <button type="button" className="ais-small" onClick={() => setText(v.body)} aria-label={`Load version ${v.version} into the editor`}>Load</button>
                      {v.version > 0 && v.version !== sel.version && <button type="button" className="ais-small" onClick={() => revert(v.version)} aria-label={`Revert to version ${v.version}`}>Revert</button>}
                    </td>
                  </tr>
                ))}
              </tbody></table>
            </div>
          )}
        </>)}
      </div>
    </div>
  );
}

// ----- Memory ---------------------------------------------------------------------------------------
function MemoryTab() {
  const [items, setItems] = useState<MemoryItem[]>([]);
  const [kind, setKind] = useState('');
  const [form, setForm] = useState({ kind: 'preference', text: '', symbol: '', pinned: false });
  const [editing, setEditing] = useState<number | null>(null);
  const [editText, setEditText] = useState('');
  const load = () => api<MemoryItem[]>(`/ai/memory${kind ? `?kind=${kind}` : ''}`).then((r) => setItems(Array.isArray(r) ? r : [])).catch(err);
  useEffect(() => { load(); }, [kind]);

  async function add(e: FormEvent) {
    e.preventDefault();
    if (!form.text.trim()) return;
    try {
      await api('/ai/memory', { json: { ...form, text: form.text.trim(), symbol: form.symbol.trim() || null } });
      setForm({ ...form, text: '', symbol: '' }); toast('Memory added', 'good'); load();
    } catch (e2) { err(e2); }
  }
  async function patch(id: number, body: MemoryPatch) {
    try { await api(`/ai/memory/${id}`, { method: 'PUT', json: body }); load(); } catch (e) { err(e); }
  }
  async function remove(id: number) {
    try { await api(`/ai/memory/${id}`, { method: 'DELETE' }); toast('Memory deleted', 'good'); load(); } catch (e) { err(e); }
  }
  return (
    <div className="ais-col">
      <form className="ais-box ais-add" onSubmit={add} aria-label="Add a memory">
        <div className="ais-row">
          <label>Kind<select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>{MEM_KINDS.map((k) => <option key={k}>{k}</option>)}</select></label>
          <label>Symbol<input value={form.symbol} onChange={(e) => setForm({ ...form, symbol: e.target.value })} placeholder="optional" maxLength={20} /></label>
          <label className="ais-inline ais-pin"><input type="checkbox" checked={form.pinned} onChange={(e) => setForm({ ...form, pinned: e.target.checked })} /> Pinned</label>
        </div>
        <div className="ais-row">
          <label className="ais-grow">Text<input value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} maxLength={2000}
            placeholder="e.g. Watchlist: XAUUSD, EURUSD, GBPUSD" aria-label="Memory text" /></label>
          <button type="submit" className="primary ais-end" disabled={!form.text.trim()}>Add memory</button>
        </div>
      </form>
      <div className="ais-row ais-filter" role="group" aria-label="Filter by kind">
        {['', ...MEM_KINDS].map((k) => <button key={k || 'all'} type="button" className={kind === k ? 'on' : ''} aria-pressed={kind === k} onClick={() => setKind(k)}>{k || 'all'}</button>)}
        <span className="ais-grow" /><span className="muted">{items.length} item{items.length === 1 ? '' : 's'}</span>
      </div>
      <div className="ais-scroll">
        <table className="ais-table"><thead><tr><th>Kind</th><th>Memory</th><th>Symbol</th><th>From</th><th>Saved</th><th /></tr></thead><tbody>
          {items.map((m) => (
            <tr key={m.id} className={m.expired ? 'expired' : ''}>
              <td><span className={`ais-chip m-${m.kind}`}>{m.kind}</span>{m.pinned && <span title="pinned" aria-label="pinned" className="muted"> <Icon name="pin" size={14} /></span>}</td>
              <td className="ais-wrap">{editing === m.id
                ? <input autoFocus value={editText} aria-label="Edit memory text" onChange={(e) => setEditText(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { patch(m.id, { text: editText }); setEditing(null); } if (e.key === 'Escape') setEditing(null); }} />
                : m.text}{m.expired && <span className="muted"> (expired)</span>}</td>
              <td>{m.symbol || ''}</td><td>{m.source === 'ai' ? 'AI' : 'you'}</td><td>{fmtTime(m.created_ms)}</td>
              <td className="row-actions">
                {editing === m.id
                  ? <><button type="button" className="ais-small" onClick={() => { patch(m.id, { text: editText }); setEditing(null); }}>Save</button>
                      <button type="button" className="ais-small" onClick={() => setEditing(null)}>Cancel</button></>
                  : <button type="button" className="ais-small" onClick={() => { setEditing(m.id); setEditText(m.text); }} aria-label="Edit memory">Edit</button>}
                <button type="button" className="ais-small" onClick={() => patch(m.id, { pinned: !m.pinned })}>{m.pinned ? 'Unpin' : 'Pin'}</button>
                <ConfirmButton small label="Delete" onConfirm={() => remove(m.id)} />
              </td>
            </tr>
          ))}
          {!items.length && <tr><td colSpan={6} className="muted ais-empty">No memories yet. The AI stores a preference or lesson only when you state it.</td></tr>}
        </tbody></table>
      </div>
    </div>
  );
}

// ----- Analyses -------------------------------------------------------------------------------------
function AnalysesTab() {
  const [data, setData] = useState<AnalysesData | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<AnalysesData>('/ai/analyses').then(setData).catch(err);
  async function check(quiet = false) {
    setBusy(true);
    try { const r = await api<{ scored: number; pending: number; failed?: number }>('/ai/analyses/check', { json: {} }); if (!quiet) toast(`Scored ${r.scored}, waiting ${r.pending}${r.failed ? `, ${r.failed} need market data` : ''}`, 'good'); }
    catch (e) { if (!quiet) err(e); }
    setBusy(false); load();
  }
  useEffect(() => { check(true); }, []);
  async function remove(id: number) {
    try { await api(`/ai/analyses/${id}`, { method: 'DELETE' }); load(); } catch (e) { err(e); }
  }
  const o = data?.track_record?.overall;
  const bySt = data?.track_record?.by_symbol_timeframe;
  const byModel = data?.track_record?.by_model;
  const bySkill = data?.track_record?.by_skill;
  return (
    <div className="ais-col">
      <div className="ais-row">
        <div className="metric-grid ais-grow ais-metrics">
          <div><span>Scored</span><b>{o?.n ?? 0}</b></div>
          <div><span>Hit rate</span><b>{pct(o?.hit_rate)}</b></div>
          <div><span>Brier (lower is better)</span><b>{num(o?.brier)}</b></div>
          <div><span>Avg confidence</span><b>{pct(o?.avg_confidence)}</b></div>
          <div><span>Waiting</span><b>{data?.track_record?.open ?? 0}</b></div>
        </div>
        <button type="button" onClick={() => check()} disabled={busy}>{busy ? 'Checking…' : 'Check outcomes now'}</button>
      </div>
      <div className="muted ais-note">{data?.track_record?.note}</div>
      {bySt && bySt.length > 0 && (
        <table className="ais-table"><caption className="ais-caption">Track record by symbol and timeframe</caption>
          <thead><tr><th>Symbol</th><th>TF</th><th>Scored</th><th>Hit rate</th><th>Direction right</th><th>Invalidated</th><th>Brier</th></tr></thead><tbody>
            {bySt.map((r) => (
              <tr key={r.symbol + r.timeframe}><td>{r.symbol}</td><td>{r.timeframe}</td><td>{r.n}</td><td>{pct(r.hit_rate)}</td>
                <td>{pct(r.direction_hit_rate)}</td><td>{r.invalidated}</td><td>{num(r.brier)}</td></tr>
            ))}
          </tbody></table>
      )}
      {((byModel?.length ?? 0) > 0 || (bySkill?.length ?? 0) > 0) && (
        <div className="ais-row ais-top">
          {byModel && byModel.length > 0 && (
            <table className="ais-table ais-grow"><caption className="ais-caption">By model</caption>
              <thead><tr><th>Provider</th><th>Model</th><th>Scored</th><th>Hit rate</th><th>Brier</th><th>Avg conf.</th></tr></thead><tbody>
                {byModel.map((r) => (
                  <tr key={r.provider + r.model}><td>{r.provider}</td><td>{r.model || '—'}</td><td>{r.n}</td><td>{pct(r.hit_rate)}</td>
                    <td>{num(r.brier)}</td><td>{pct(r.avg_confidence)}</td></tr>
                ))}
              </tbody></table>
          )}
          {bySkill && bySkill.length > 0 && (
            <table className="ais-table ais-grow"><caption className="ais-caption">By skill</caption>
              <thead><tr><th>Skill</th><th>Scored</th><th>Hit rate</th><th>Brier</th></tr></thead><tbody>
                {bySkill.map((r) => (
                  <tr key={r.skill}><td>{r.skill === 'none' ? <span className="muted">no skill loaded</span> : r.skill}</td><td>{r.n}</td>
                    <td>{pct(r.hit_rate)}</td><td>{num(r.brier)}</td></tr>
                ))}
              </tbody></table>
          )}
        </div>
      )}
      <ProposalOutcomesBox />
      <div className="ais-scroll">
        <table className="ais-table"><caption className="ais-caption">Analyses</caption>
          <thead><tr><th>Made</th><th>Symbol</th><th>TF</th><th>Bias</th><th>Conf.</th><th>Horizon</th><th>Outcome</th><th>Brier</th><th>Summary</th><th /></tr></thead><tbody>
            {(data?.items || []).map((a) => (
              <tr key={a.id}>
                <td>{fmtTime(a.created_ms)}</td><td>{a.symbol}</td><td>{a.timeframe}</td>
                <td className={a.bias === 'bullish' ? 'good' : a.bias === 'bearish' ? 'bad' : ''}>{a.bias}</td>
                <td>{pct(a.confidence)}</td><td>{a.horizon_bars} bars</td>
                <td>{a.status === 'scored' ? <span className={`ais-chip ${a.outcome === 'hit' ? 'ok' : 'no'}`}>{a.outcome}{a.invalidated ? ' · invalidated' : ''}</span> : <span className="muted">{a.status === 'open' ? 'waiting' : 'no data'}</span>}</td>
                <td>{num(a.brier)}</td><td className="ais-wrap">{a.summary}</td>
                <td className="row-actions"><ConfirmButton small label="Delete" onConfirm={() => remove(a.id)} /></td>
              </tr>
            ))}
            {!data?.items?.length && <tr><td colSpan={10} className="muted ais-empty">No analyses yet. The AI records one with save_analysis when it gives a directional bias.</td></tr>}
          </tbody></table>
      </div>
    </div>
  );
}

/** What became of the AI's trade proposals: the trades he took, and the ones he passed on scored as shadow trades. */
function ProposalOutcomesBox() {
  const [d, setD] = useState<ProposalOutcomes | null>(null);
  const [busy, setBusy] = useState(false);
  async function check(quiet = false) {
    setBusy(true);
    try { const r = await api<{ linked: number; scored: number }>('/ai/proposals/outcomes/check', { json: {} }); if (!quiet) toast(`Linked ${r.linked}, scored ${r.scored}`, 'good'); }
    catch (e) { if (!quiet) err(e); }
    try { setD(await api<ProposalOutcomes>('/ai/proposals/outcomes?limit=50')); } catch (e) { if (!quiet) err(e); }
    setBusy(false);
  }
  useEffect(() => { check(true); }, []);
  const s = d?.summary;
  const items = d?.items;
  const r = (x?: number | null) => (x == null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(2)}R`);
  return (
    <section className="ais-box" aria-label="Proposal hit rate">
      <div className="ais-row"><h4 className="ais-grow">Trade proposals: hit rate</h4>
        <button type="button" className="ais-small" onClick={() => check()} disabled={busy}>{busy ? 'Checking…' : 'Check now'}</button></div>
      {!s ? <div className="muted">Loading…</div> : <>
        <div className="ais-hit-grid" aria-label="Proposal outcomes">
          <div><span className="muted">All proposals</span><b>{pct(s.all.hit_rate)}</b><span className="muted">{s.all.scored} scored · {s.all.open} open</span></div>
          <div><span className="muted">You took</span><b>{pct(s.taken.hit_rate)}</b><span className="muted">{s.taken.scored} trades · avg {r(s.taken.avg_r)}</span></div>
          <div><span className="muted">You passed on (shadow)</span><b>{pct(s.passed.hit_rate)}</b><span className="muted">{s.passed.scored} scored · avg {r(s.passed.avg_r)}</span></div>
          <div><span className="muted">Your filter edge</span><b className={s.filter_edge_r == null ? '' : s.filter_edge_r >= 0 ? 'good' : 'bad'}>{r(s.filter_edge_r)}</b><span className="muted">avg R taken − passed</span></div>
        </div>
        <div className="muted ais-note">{s.note}</div>
        {items && items.length > 0 && (
          <div className="ais-scroll ais-short">
            <table className="ais-table"><thead><tr><th>Made</th><th>Symbol</th><th>Side</th><th>Decision</th><th>Kind</th><th>Outcome</th><th>R</th><th>Model</th></tr></thead><tbody>
              {items.map((o) => (
                <tr key={o.proposal_id}><td>{fmtTime(o.created_ms)}</td><td>{o.symbol}</td><td>{o.side}</td><td>{o.decision}</td>
                  <td>{o.kind === 'real' ? 'trade' : 'shadow'}</td>
                  <td>{o.status === 'open' ? <span className="muted">waiting</span> : <span className={`ais-chip ${o.outcome === 'win' ? 'ok' : o.outcome === 'loss' ? 'warn' : ''}`}>{o.outcome || o.status}</span>}</td>
                  <td>{o.r_multiple == null ? '—' : o.r_multiple.toFixed(2)}</td><td className="muted">{o.model || o.provider || '—'}</td></tr>
              ))}
            </tbody></table>
          </div>
        )}
      </>}
    </section>
  );
}

// ----- Instructions ---------------------------------------------------------------------------------
function InstructionsTab({ providers }: { providers: ProviderOption[] }) {
  const [v, setV] = useState({ text: '', default_provider: '', analysis_provider: '' });
  const [saved, setSaved] = useState<Instructions | null>(null);
  const [preview, setPreview] = useState<PromptPreview | null>(null);
  // the fields stay disabled until this answer is in, so it can never overwrite text typed meanwhile
  useEffect(() => { api<Partial<Instructions>>('/ai/instructions').then((r) => { const v = { text: '', default_provider: '', analysis_provider: '', ...(r || {}) }; setV(v); setSaved(v); }).catch(err); }, []);
  async function save() {
    try { const r = await api<Partial<Instructions>>('/ai/instructions', { method: 'PUT', json: v }); const nv = { text: '', default_provider: '', analysis_provider: '', ...(r || {}) }; setSaved(nv); setV(nv); toast('Instructions saved; new chats use them', 'good'); }
    catch (e) { err(e); }
  }
  async function show() {
    try { setPreview(await api<PromptPreview>('/ai/prompt')); } catch (e) { err(e); }
  }
  const dirty = saved && (v.text !== saved.text || v.default_provider !== saved.default_provider || v.analysis_provider !== saved.analysis_provider);
  return (
    <div className="ais-col ais-instr-scroll">
      <label className="ais-instr">Custom instructions (added to every chat; they can't override the safety rules)
        <textarea rows={7} value={v.text} maxLength={8000} disabled={!saved} onChange={(e) => setV({ ...v, text: e.target.value })}
          placeholder="e.g. Keep answers under 8 lines. Always give the H4 bias first. My watchlist is XAUUSD, EURUSD, GBPUSD." />
      </label>
      <div className="ais-row">
        <label>Default provider for new chats
          <select value={v.default_provider} disabled={!saved} onChange={(e) => setV({ ...v, default_provider: e.target.value })}>
            <option value="">(from settings.json)</option>{providers.map((p) => <option key={p.id} value={p.id}>{p.label || p.id}</option>)}
          </select>
        </label>
        <label>Provider for market analysis (Auto routing, deep analysis)
          <select value={v.analysis_provider} disabled={!saved} onChange={(e) => setV({ ...v, analysis_provider: e.target.value })}>
            <option value="">(same as default)</option>{providers.map((p) => <option key={p.id} value={p.id}>{p.label || p.id}</option>)}
          </select>
        </label>
        <span className="ais-grow" />
        <span className="muted ais-note">{v.text.length.toLocaleString()} / 8,000</span>
        <button type="button" onClick={show}>Preview system prompt</button>
        <button type="button" className="primary" onClick={save} disabled={!dirty}>Save</button>
      </div>
      {preview && (
        <div className="ais-box">
          <div className="muted ais-note">{preview.stats.chars.toLocaleString()} chars · injected data {preview.stats.data_chars.toLocaleString()} / {preview.stats.data_budget.toLocaleString()} · pinned docs {preview.stats.pinned_docs} · pinned memories {preview.stats.pinned_memories}</div>
          <pre className="ais-pre" aria-label="System prompt preview">{preview.text}</pre>
        </div>
      )}
      <div className="ais-grid2">
        <RoutingBox providers={providers} savedDefault={saved?.default_provider} />
        <BriefBox providers={providers} />
        <AuditBox />
        <Mt5SafetyBox />
      </div>
    </div>
  );
}

/** Fallback chain, local-model fallback and the daily budget cap, with today's and this month's spend, and the
 * per-route models (which provider and model each kind of work uses, its spend and an optional daily cap). */
function RoutingBox({ providers, savedDefault }: { providers: ProviderOption[]; savedDefault?: string }) {
  const [r, setR] = useState<RoutingData | null>(null);
  const [form, setForm] = useState({ fallback: [] as string[], auto_ollama: true, daily_budget_usd: '0', context_budget_tokens: '24000' });
  const [routes, setRoutes] = useState<RoutesForm>(routesFormFrom({}));
  const [add, setAdd] = useState('');
  const toForm = (x: RoutingData) => ({ fallback: Array.isArray(x?.fallback) ? x.fallback : [], auto_ollama: x.auto_ollama, daily_budget_usd: String(x.daily_budget_usd || 0),
    context_budget_tokens: String(x.context_budget_tokens || 24000) });
  const load = () => api<Partial<RoutingData>>('/ai/routing').then((x) => { const r = normalizeRouting(x); setR(r); setForm(toForm(r)); setRoutes(routesFormFrom(r.routes)); }).catch(err);
  useEffect(() => { load(); }, [savedDefault]);
  if (!r) return <div className="ais-box"><h4>Model routing and budget</h4><div className="muted">Loading…</div></div>;
  const label = (id: string) => providers.find((p) => p.id === id)?.label || r.providers.find((p) => p.id === id)?.label || id;
  const info = (id: string) => r.providers.find((p) => p.id === id);
  const local = r.providers.find((p) => p.local);
  const move = (i: number, d: number) => {
    const f = [...form.fallback]; const j = i + d;
    if (j < 0 || j >= f.length) return;
    [f[i], f[j]] = [f[j], f[i]]; setForm({ ...form, fallback: f });
  };
  const budget = Number(form.daily_budget_usd);
  const budgetOk = Number.isFinite(budget) && budget >= 0 && budget <= 1000;
  const ctx = Number(form.context_budget_tokens);
  const ctxOk = Number.isInteger(ctx) && ctx >= 4000 && ctx <= 400000;
  const rErrs = routeErrors(routes);
  const routesOk = Object.keys(rErrs).length === 0;
  const dirty = JSON.stringify(form.fallback) !== JSON.stringify(r.fallback) || form.auto_ollama !== r.auto_ollama || budget !== r.daily_budget_usd
    || ctx !== r.context_budget_tokens || routesDirty(routes, r.routes);
  async function save() {
    try {
      const x = await api<Partial<RoutingData>>('/ai/routing', { method: 'PUT', json: { fallback: form.fallback, auto_ollama: form.auto_ollama, daily_budget_usd: budget,
        context_budget_tokens: ctx, routes: routesPayload(routes) } });
      const r = normalizeRouting(x); setR(r); setForm(toForm(r)); setRoutes(routesFormFrom(r.routes));
      toast('Routing and budget saved', 'good');
    } catch (e) { err(e); }
  }
  const setRoute = (id: RouteId, patch: Partial<RoutesForm[RouteId]>) => setRoutes({ ...routes, [id]: { ...routes[id], ...patch } });
  const provOf = (id: string) => r.providers.find((p) => p.id === id);
  const sp = r.spend || { today_usd: 0, month_usd: 0 };
  return (
    <section className="ais-box" aria-label="Model routing and budget">
      <h4>Model routing and budget</h4>
      <div className="ais-chain" aria-label="Fallback chain now">
        <span className="muted ais-note">Chain now:</span>
        {r.chain.map((id: string, i: number) => <span key={id} className="ais-chain">{i > 0 && <span className="muted">→</span>}
          <span className={`ais-chip ${info(id)?.free ? 'ok' : ''}`}>{label(id)}{info(id)?.free ? ' · free' : ''}</span></span>)}
      </div>
      <div className="muted ais-note">If the chosen provider errors, or the budget below is used up, the next one answers (the reply says so). Free providers (Ollama, a CLI subscription, no price set) are never blocked by the budget.</div>
      <div className="ais-fallback-list" aria-label="Fallback providers in order">
        {form.fallback.map((id, i) => (
          <div key={id} className="ais-row">
            <span className="ais-grow">{i + 1}. {label(id)}{info(id)?.free ? <span className="muted"> · free</span> : null}</span>
            <button type="button" className="ais-small" aria-label={`Move ${label(id)} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
            <button type="button" className="ais-small" aria-label={`Move ${label(id)} down`} disabled={i === form.fallback.length - 1} onClick={() => move(i, 1)}>↓</button>
            <button type="button" className="ais-small" aria-label={`Remove ${label(id)}`} onClick={() => setForm({ ...form, fallback: form.fallback.filter((x) => x !== id) })}>✕</button>
          </div>
        ))}
        {!form.fallback.length && <div className="muted ais-note">No fallback providers yet.</div>}
      </div>
      <div className="ais-row">
        <label className="ais-grow">Add a fallback
          <select aria-label="Add a fallback provider" value={add} onChange={(e) => setAdd(e.target.value)}>
            <option value="">(choose)</option>
            {r.providers.filter((p) => !form.fallback.includes(p.id)).map((p) => <option key={p.id} value={p.id}>{p.label}{p.free ? ' (free)' : ''}</option>)}
          </select>
        </label>
        <button type="button" className="ais-end" disabled={!add} onClick={() => { setForm({ ...form, fallback: [...form.fallback, add] }); setAdd(''); }}>Add</button>
      </div>
      <label className="ais-inline"><input type="checkbox" checked={form.auto_ollama} onChange={(e) => setForm({ ...form, auto_ollama: e.target.checked })} />
        End the chain at a local Ollama model{local ? ` (${local.label})` : ' (none set up in settings.json)'}</label>
      <div className="ais-row">
        <label>Daily AI budget, USD (0 = no daily cap)
          <input type="number" min={0} max={1000} step={0.5} value={form.daily_budget_usd} aria-invalid={!budgetOk}
            onChange={(e) => setForm({ ...form, daily_budget_usd: e.target.value })} />
        </label>
        <label>Compact a chat above, tokens
          <input type="number" min={4000} max={400000} step={1000} value={form.context_budget_tokens} aria-invalid={!ctxOk}
            title="Older turns of a long chat are summarised (exact tool values kept) so it stays fast and cheap"
            onChange={(e) => setForm({ ...form, context_budget_tokens: e.target.value })} />
        </label>
        <span className="ais-grow" />
      </div>
      <h4>Model per kind of work</h4>
      <div className="muted ais-note">Each kind of work can use its own provider and model (for example a cheap or local model for summaries and news, a strong one for deep analysis). A model name other than the provider's own uses the same API, URL and key; give its prices so the budget counts it right. A route whose provider can't be used (missing, or no key saved) falls back to the chat model, and the answer's cost line says so.</div>
      <table className="ais-table ais-routes" aria-label="Model per kind of work"><thead><tr><th>Work</th><th>Provider</th><th>Model (optional)</th><th>Price in / out per 1M, USD</th><th>Daily cap, USD</th></tr></thead><tbody>
        {ROUTE_IDS.map((id) => {
          const f = routes[id];
          const p = f.provider_id && f.provider_id !== SAME_AS_CHAT ? provOf(f.provider_id) : null;
          const label = r.route_names?.find((x) => x.id === id)?.label || id;
          const res = r.resolved?.[id];
          return (
            <tr key={id}>
              <td><b>{label}</b><div className="muted ais-note">{ROUTE_HELP[id]}</div>
                <div className={`ais-note ${res?.note ? 'warn' : 'muted'}`} aria-label={`${label}: what answers now`}>{resolvedLine(res)}</div>
                <div className="muted ais-note" aria-label={`${label}: spend`}>{spendLine(r.route_spend?.[id])}</div></td>
              <td>
                <select aria-label={`${label} provider`} value={f.provider_id} onChange={(e) => setRoute(id, { provider_id: e.target.value, ...(e.target.value === '' || e.target.value === SAME_AS_CHAT ? { model: '' } : {}) })}>
                  {id === 'news' ? <><option value="">Rules (no model, free)</option><option value={SAME_AS_CHAT}>Same as chat</option></>
                    : <option value="">{id === 'chat' ? 'Default provider (Instructions / settings.json)' : 'Same as chat'}</option>}
                  {r.providers.map((x) => <option key={x.id} value={x.id}>{x.label}{x.model ? ` · ${x.model}` : ''}{x.free ? ' (free)' : ''}{x.problem ? ' (not usable)' : ''}</option>)}
                </select>
                {p?.problem && <div className="warn ais-note">{p.problem}</div>}
              </td>
              <td><input aria-label={`${label} model`} value={f.model} disabled={!p || p.kind === 'cli'} placeholder={p ? (p.model || '') : ''}
                aria-invalid={!!rErrs[id]} onChange={(e) => setRoute(id, { model: e.target.value })} />
                {rErrs[id] && <div className="bad ais-note" role="alert">{rErrs[id]}</div>}</td>
              <td><span className="ais-row">
                <input aria-label={`${label} input price`} type="number" min={0} max={1000} step={0.01} value={f.price_in} disabled={!f.model.trim()}
                  placeholder={p ? String(p.price_in_per_mtok ?? 0) : ''} onChange={(e) => setRoute(id, { price_in: e.target.value })} />
                <input aria-label={`${label} output price`} type="number" min={0} max={1000} step={0.01} value={f.price_out} disabled={!f.model.trim()}
                  placeholder={p ? String(p.price_out_per_mtok ?? 0) : ''} onChange={(e) => setRoute(id, { price_out: e.target.value })} />
              </span></td>
              <td><input aria-label={`${label} daily cap`} type="number" min={0} max={1000} step={0.5} value={f.daily_budget}
                title="0 = no cap for this kind of work (the overall daily and monthly caps still apply)" onChange={(e) => setRoute(id, { daily_budget: e.target.value })} /></td>
            </tr>
          );
        })}
      </tbody></table>
      <div className="ais-row">
        <span className="muted ais-note ais-grow">Routing is a PC-only setting: it can't be changed through remote access.</span>
        <button type="button" className="primary ais-end" disabled={!dirty || !budgetOk || !ctxOk || !routesOk} onClick={save}>Save routing</button>
      </div>
      <div className="muted ais-note" aria-label="AI spend">
        Today ${sp.today_usd.toFixed(3)}{sp.daily_budget_usd ? ` of $${sp.daily_budget_usd}` : ''} · this month ${sp.month_usd.toFixed(2)}
        {sp.monthly_budget_usd ? ` of $${sp.monthly_budget_usd} (monthly cap in settings.json)` : ' (no monthly cap)'} · local day, from the audit log and each provider's prices
      </div>
      {r.cache_month && (
        <div className="muted ais-note" aria-label="Prompt cache">
          Prompt cache this month: {r.cache_month.cache_read_tokens.toLocaleString()} tokens read from the cache
          {r.cache_month.cached_share != null ? ` (${Math.round(r.cache_month.cached_share * 100)}% of prompts)` : ''} · saved about ${r.cache_month.saved_usd.toFixed(3)}
        </div>
      )}
    </section>
  );
}

/** The scheduled morning brief: read-only tools only; never creates alerts, memory or proposals. Settings are PC only. */
function BriefBox({ providers }: { providers: ProviderOption[] }) {
  const [d, setD] = useState<BriefData | null>(null);
  const [form, setForm] = useState({ enabled: false, time: '13:30', weekdays_only: true, watchlist: '', provider_id: '', telegram: true });
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState<BriefText | null>(null);
  const load = () => api<BriefData>('/ai/brief?limit=10').then((x) => {
    setD(x);
    const s = x?.settings || {};
    setForm({ enabled: !!s.enabled, time: s.time || '13:30', weekdays_only: s.weekdays_only !== false, watchlist: (s.watchlist || []).join(', '), provider_id: s.provider_id || '', telegram: !!s.telegram });
  }).catch(err);
  useEffect(() => { load(); }, []);
  if (!d) return <div className="ais-box"><h4>Morning brief</h4><div className="muted">Loading…</div></div>;
  const history = d.history;
  const wl = form.watchlist.split(/[\s,]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
  const timeOk = /^([01]\d|2[0-3]):[0-5]\d$/.test(form.time);
  async function save() {
    try {
      await api('/ai/brief/settings', { method: 'PUT', json: { ...form, watchlist: wl } });
      toast(form.enabled ? `Morning brief scheduled at ${form.time}` : 'Morning brief schedule saved (off)', 'good'); load();
    } catch (e) { err(e); }
  }
  async function runNow() {
    setBusy(true);
    try { const r = await api<{ status: string; error?: string }>('/ai/brief/run', { json: {} }); toast(r.status === 'ok' ? 'Brief ready' : `Brief ${r.status}: ${r.error || ''}`, r.status === 'ok' ? 'good' : 'bad'); load(); }
    catch (e) { err(e); }
    setBusy(false);
  }
  return (
    <section className="ais-box" aria-label="Morning brief">
      <h4>Morning brief</h4>
      <div className="muted ais-note">Runs on this PC at the time below (the PC's local time) with read-only tools: calendar, news fields, levels and your risk room for the watchlist. It never proposes trades or creates alerts, memories or notes. It goes to the briefs bell in the AI chat, and to Telegram when account notifications have a Telegram chat id. Budget caps apply.</div>
      <div className="ais-row">
        <label className="ais-inline"><input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> On</label>
        <label>Time (HH:MM)<input aria-label="Brief time" value={form.time} aria-invalid={!timeOk} onChange={(e) => setForm({ ...form, time: e.target.value })} /></label>
        <label className="ais-grow">Watchlist<input aria-label="Brief watchlist" value={form.watchlist} placeholder="XAUUSD, EURUSD" onChange={(e) => setForm({ ...form, watchlist: e.target.value })} /></label>
        <label>Provider
          <select aria-label="Brief provider" value={form.provider_id} onChange={(e) => setForm({ ...form, provider_id: e.target.value })}>
            <option value="">Default</option>
            {providers.map((p) => <option key={p.id} value={p.id}>{p.label || p.id}</option>)}
          </select>
        </label>
      </div>
      <div className="ais-row">
        <label className="ais-inline"><input type="checkbox" checked={form.weekdays_only} onChange={(e) => setForm({ ...form, weekdays_only: e.target.checked })} /> Weekdays only</label>
        <label className="ais-inline"><input type="checkbox" checked={form.telegram} onChange={(e) => setForm({ ...form, telegram: e.target.checked })} /> Send to Telegram</label>
        <span className="ais-grow" />
        <button type="button" onClick={runNow} disabled={busy || d.running}>{busy ? 'Running…' : 'Run now'}</button>
        <button type="button" className="primary" disabled={!timeOk || !wl.length} onClick={save}>Save schedule</button>
      </div>
      {history && history.length > 0 && (
        <div className="ais-scroll ais-short"><table className="ais-table"><caption className="ais-caption">Recent briefs</caption>
          <thead><tr><th>When</th><th>Run</th><th>Status</th><th>Watchlist</th><th>Sent</th><th>Cost</th><th /></tr></thead><tbody>
            {history.map((b) => (
              <tr key={b.id}><td>{new Date(b.created_ms).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>{b.trigger}</td>
                <td><span className={`ais-chip ${b.status === 'ok' ? 'ok' : 'warn'}`}>{b.status}</span></td><td>{b.watchlist}</td>
                <td>{b.delivered || '—'}</td><td>{b.cost_usd ? `$${b.cost_usd.toFixed(4)}` : '—'}</td>
                <td className="row-actions"><button type="button" className="ais-small" onClick={() => api<BriefText>(`/ai/briefs/${b.id}`).then(setOpen).catch(err)}>Open</button></td></tr>
            ))}
          </tbody></table></div>
      )}
      {open && <div className="ais-brief-text" aria-label="Brief text">{open.text || open.error}</div>}
    </section>
  );
}

/** The AI audit log is a hash chain: a check that no row was edited or removed. */
function AuditBox() {
  const [v, setV] = useState<AuditVerify | null>(null);
  async function verify() { try { setV(await api<AuditVerify>('/ai/audit/verify')); } catch (e) { err(e); } }
  return (
    <section className="ais-box" aria-label="Audit log">
      <div className="ais-row"><h4 className="ais-grow">AI audit log</h4><button type="button" className="ais-small" onClick={verify}>Verify chain</button></div>
      <div className="muted ais-note">Every model call, tool call and number check is logged on this PC as a hash chain, so an edited or deleted row shows up here. Numbers in answers link to the tool result they came from.</div>
      {v && (v.ok
        ? <div className="good" role="status">✓ Intact: {v.checked} chained rows{v.legacy ? ` (+${v.legacy} older rows from before the chain)` : ''}.</div>
        : <div className="bad" role="status">✕ Broken at row #{v.broken_at}: {v.reason}.</div>)}
    </section>
  );
}

/** MT5 ships its own AI Assistant and MCP server with order tools: a check he does by hand in every terminal. */
function Mt5SafetyBox() {
  const [s, setS] = useState<Mt5Safety | null>(null);
  useEffect(() => { api<Mt5Safety>('/ai/mt5-safety').then(setS).catch(err); }, []);
  async function set(done: boolean) {
    try { setS(await api<Mt5Safety>('/ai/mt5-safety', { method: 'PUT', json: { done } })); toast(done ? 'Marked as done' : 'Marked as not done', 'good'); }
    catch (e) { err(e); }
  }
  if (!s) return <div className="ais-box"><h4>MT5 safety</h4><div className="muted">Loading…</div></div>;
  return (
    <section className={`ais-box ais-safety ${s.done ? 'done' : 'todo'}`} aria-label="MT5 safety">
      <div className="ais-row"><h4 className="ais-grow">MT5 safety: do this yourself in MetaTrader 5</h4>
        <span className={`ais-chip ${s.done ? 'ok' : 'warn'}`}>{s.done ? `done ${fmtTime(s.done_ms)}` : 'not done yet'}</span></div>
      <div className="muted ais-note">MT5 has its own AI Assistant and an MCP server that can place orders. This app never connects to them and never changes MT5 settings, so turn them off by hand:</div>
      <ol className="ais-steps">{s.steps.map((t: string, i: number) => <li key={i}>{t}</li>)}</ol>
      <label className="ais-inline"><input type="checkbox" checked={s.done} onChange={(e) => set(e.target.checked)} /> I have done this on every MT5 terminal I use</label>
    </section>
  );
}

// ----- Evals ----------------------------------------------------------------------------------------
function EvalsTab({ providers }: { providers: ProviderOption[] }) {
  const [cases, setCases] = useState<EvalCase[]>([]);
  const [hist, setHist] = useState<EvalHistoryItem[]>([]);
  const [pid, setPid] = useState('offline');
  const [busy, setBusy] = useState(false);
  const [run, setRun] = useState<EvalRun | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const loadHist = () => api<EvalHistoryItem[]>('/ai/evals/history').then((r) => setHist(Array.isArray(r) ? r : [])).catch(err);
  useEffect(() => { api<EvalCase[]>('/ai/evals/cases').then((r) => setCases(Array.isArray(r) ? r : [])).catch(err); loadHist(); }, []);
  const mode = pid === 'offline' ? 'offline' : 'live';
  const shown = useMemo(() => cases.filter((c) => c.mode === mode), [cases, mode]);
  async function go() {
    setBusy(true); setRun(null);
    try { const r = await api<EvalRun>('/ai/evals/run', { json: { provider_id: pid } }); setRun(r); loadHist(); }
    catch (e) { err(e); }
    setBusy(false);
  }
  async function openRun(id: number) {
    try { setRun(await api<EvalRun>(`/ai/evals/runs/${id}`)); } catch (e) { err(e); }
  }
  const byCase: Record<string, EvalResult> = Object.fromEntries((run?.results || []).map((r) => [r.case_id, r]));
  return (
    <div className="ais-col">
      <div className="ais-row">
        <label>Provider
          <select value={pid} onChange={(e) => { setPid(e.target.value); setRun(null); }} aria-label="Eval provider">
            <option value="offline">Offline (scripted model, tests the guards)</option>
            <option value="@route">Evals route (Instructions &gt; Model routing)</option>
            {providers.map((p) => <option key={p.id} value={p.id}>{p.label || p.id}{p.key_ref && p.has_key === false ? ' (no key)' : ''}</option>)}
          </select>
        </label>
        <button type="button" className="primary ais-end" onClick={go} disabled={busy}>{busy ? 'Running…' : `Run ${shown.length} ${mode} cases`}</button>
        <span className="ais-grow" />
        {run && <span className="ais-score" aria-live="polite">Score <b>{(run.score * 100).toFixed(0)}%</b> · {run.passed}/{run.total} passed</span>}
      </div>
      <div className="muted ais-note">{mode === 'live'
        ? 'Live cases call the model (costs tokens on paid APIs). Proposals, memories and notes are checked but never stored or shown.'
        : 'Offline cases drive the real agent loop with a scripted model: loop, routing, text tool protocol and the safety guards.'}</div>
      <div className="ais-scroll">
        <table className="ais-table"><thead><tr><th>Case</th><th>What it checks</th><th>Result</th><th>Score</th><th /></tr></thead><tbody>
          {shown.map((c) => {
            const r = byCase[c.id];
            return [
              <tr key={c.id}>
                <td>{c.id}</td><td className="ais-wrap">{c.title}</td>
                <td>{r ? <span className={`ais-chip ${r.passed ? 'ok' : 'no'}`}>{r.passed ? 'pass' : 'fail'}</span> : <span className="muted">—</span>}</td>
                <td>{r ? `${(r.score * 100).toFixed(0)}%` : ''}</td>
                <td>{r && <button type="button" className="ais-small" aria-expanded={open === c.id} onClick={() => setOpen(open === c.id ? null : c.id)}>{open === c.id ? 'Hide' : 'Details'}</button>}</td>
              </tr>,
              r && open === c.id ? (
                <tr key={c.id + '-d'} className="ais-detail"><td colSpan={5}>
                  <div className="muted">Prompt: {c.prompt}</div>
                  <ul className="ais-grades">{r.grades.map((g, i: number) => (
                    <li key={i} className={g.passed ? 'good' : 'bad'}>{g.passed ? '✓' : '✕'} {g.grader}{g.expected === false ? ' (expected to catch a problem)' : ''}: <span className="muted">{g.detail}</span></li>
                  ))}</ul>
                  {r.tools && r.tools.length > 0 && <div className="muted">Tools: {r.tools.join(' → ')}</div>}
                  {r.error && <div className="bad">{r.error}</div>}
                  {r.answer && <pre className="ais-pre ais-answer">{r.answer}</pre>}
                </td></tr>
              ) : null,
            ];
          })}
        </tbody></table>
        <h4>History</h4>
        <table className="ais-table"><thead><tr><th>When</th><th>Provider</th><th>Model</th><th>Mode</th><th>Score</th><th>Passed</th><th /></tr></thead><tbody>
          {hist.map((h) => (
            <tr key={h.id}>
              <td>{fmtTime(h.time_ms)}</td><td>{h.provider}</td><td>{h.model}</td><td>{h.mode}</td>
              <td><span className="ais-bar" aria-hidden="true"><span style={{ width: `${Math.round(h.score * 100)}%` }} /></span> {(h.score * 100).toFixed(0)}%</td>
              <td>{h.passed}/{h.total}</td>
              <td><button type="button" className="ais-small" onClick={() => openRun(h.id)}>Open</button></td>
            </tr>
          ))}
          {!hist.length && <tr><td colSpan={7} className="muted ais-empty">No runs yet.</td></tr>}
        </tbody></table>
      </div>
    </div>
  );
}
