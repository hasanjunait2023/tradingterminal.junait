// Setup checklist and in-app help. The checklist opens by itself until he dismisses it (stored), and from the
// app menu or Ctrl+K; it only reads (GET /setup/checklist) and each item's button opens the panel that fixes it.
// Help pages are Markdown files bundled from src/help/, rendered without any HTML (lib/helpMarkdown.ts).
import { useEffect, useMemo, useRef, useState } from 'react';
import type { IDockviewHeaderActionsProps } from 'dockview-react';
import { api } from '../lib/api';
import { toast } from '../lib/store';
import { HELP_TOPICS, helpTopicFor, pageTitle, parseMarkdown, renderBlocks } from '../lib/helpMarkdown';
import { DISMISS_KEY, actionLabel, shouldAutoOpen, sortItems, statusLabel, statusTone, summaryLine, type CheckAction, type Checklist } from './checklistRules';
import './help.css';

const PAGES: Record<string, string> = Object.fromEntries(
  Object.entries(import.meta.glob('../help/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>)
    .map(([path, text]) => [path.replace(/^.*\/([a-z0-9-]+)\.md$/, '$1'), text]),
);

export const openHelp = (topic = 'index') => window.dispatchEvent(new CustomEvent('tt:help', { detail: { topic } }));
export const openChecklist = () => window.dispatchEvent(new CustomEvent('tt:checklist'));

/** Opens a settings place. Settings and AI settings are dialogs of their own panels: they listen for these events. */
function runAction(a: CheckAction, close: () => void) {
  if (a.panel === 'help') { close(); openHelp(a.section); return; }
  close();
  if (a.panel === 'ai_settings') {
    window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'ai', title: 'AI' } }));
    setTimeout(() => window.dispatchEvent(new CustomEvent('tt:open-ai-settings', { detail: { tab: a.section } })), 120);
    return;
  }
  window.dispatchEvent(new CustomEvent('tt:open-settings', { detail: { section: a.section } }));
  // bring the section's heading into view once the dialog is drawn
  setTimeout(() => {
    const hs = [...document.querySelectorAll<HTMLElement>('.modal h3, .modal h4')];
    const want = a.section.toLowerCase();
    hs.find((x) => (x.textContent || '').trim().toLowerCase().startsWith(want))?.scrollIntoView({ block: 'start' });
  }, 250);
}

/** Mounted once in App: listens for tt:help / tt:checklist and opens the checklist at the first start. */
export function HelpHost() {
  const [topic, setTopic] = useState<string | null>(null);
  const [check, setCheck] = useState(() => shouldAutoOpen(localStorage.getItem(DISMISS_KEY)));
  useEffect(() => {
    const h = (e: Event) => setTopic(((e as CustomEvent).detail?.topic as string) || 'index');
    const c = () => setCheck(true);
    window.addEventListener('tt:help', h);
    window.addEventListener('tt:checklist', c);
    return () => { window.removeEventListener('tt:help', h); window.removeEventListener('tt:checklist', c); };
  }, []);
  return (
    <>
      {check && <ChecklistModal onClose={() => setCheck(false)} />}
      {topic && <HelpModal topic={topic} setTopic={setTopic} onClose={() => setTopic(null)} />}
    </>
  );
}

function useEscape(fn: () => void) {
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') fn(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [fn]);
}

function ChecklistModal({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<Checklist | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEscape(useMemo(() => () => closeRef.current(), []));
  const load = async (fresh = false) => {
    setBusy(true);
    try { setData(await api<Checklist>(`/setup/checklist${fresh ? '?fresh=true' : ''}`)); setErr(''); } catch (e: any) { setErr(e.message || 'engine not reachable'); } finally { setBusy(false); }
  };
  useEffect(() => { load(); }, []);
  const dismiss = () => { localStorage.setItem(DISMISS_KEY, '1'); onClose(); };
  async function telegramTest() {
    setSending(true);
    try { const r = await api<{ ok: boolean; detail: string }>('/setup/telegram-test', { json: {} }); toast(`Telegram: ${r.detail}`, r.ok ? 'good' : 'bad'); }
    catch (e: any) { toast(`Telegram test: ${e.message}`, 'bad'); } finally { setSending(false); }
  }
  const items = data ? sortItems(data.items) : [];
  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card wide checklist" role="dialog" aria-modal="true" aria-labelledby="cl-h" onClick={(e) => e.stopPropagation()}>
        <div className="panel-bar"><b id="cl-h">Setup checklist</b><span className="muted cl-sum" data-testid="cl-summary">{err ? 'Engine not reachable' : summaryLine(data)}</span>
          <button aria-label="Close" onClick={onClose}>✕</button></div>
        <p className="muted cl-lead">Read-only checks. Nothing here changes a setting: each button opens the place where you change it yourself.
          <span lang="bn"> শুধু চেক করে, নিজে কিছু বদলায় না।</span></p>
        {err && <p className="bad">{err}</p>}
        <ul className="cl-list">
          {items.map((it) => (
            <li key={it.id} className={`cl-item ${it.status}`} data-id={it.id}>
              <span className={`chip ${statusTone(it.status)}`}>{statusLabel(it.status)}</span>
              <div className="cl-main">
                <b>{it.title}</b>
                <div className="cl-detail">{it.detail}</div>
                <div className="cl-hint">{it.hint_en}</div>
                <div className="cl-hint" lang="bn">{it.hint_bn}</div>
              </div>
              <div className="cl-acts">
                {it.id === 'telegram' && it.test && <button onClick={telegramTest} disabled={sending}>{sending ? 'Sending…' : 'Send test'}</button>}
                {it.action && <button onClick={() => runAction(it.action!, onClose)}>{actionLabel(it.action)}</button>}
              </div>
            </li>
          ))}
        </ul>
        <div className="modal-actions">
          <button onClick={() => openHelp('index')}>Help</button>
          <button disabled={busy} onClick={() => load(true)}>{busy ? 'Checking…' : 'Check again'}</button>
          <button className="primary" onClick={dismiss}>Done, don't show at start</button>
        </div>
      </div>
    </div>
  );
}

function HelpModal({ topic, setTopic, onClose }: { topic: string; setTopic: (t: string) => void; onClose: () => void }) {
  const md = PAGES[topic] ?? PAGES.index ?? '# Help\n\nNo help pages were bundled.';
  const blocks = useMemo(() => parseMarkdown(md), [md]);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => { body.current?.scrollTo?.(0, 0); }, [topic]);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEscape(useMemo(() => () => closeRef.current(), []));
  return (
    <div className="modal" onClick={onClose}>
      <div className="modal-card wide help-card" role="dialog" aria-modal="true" aria-labelledby="help-h" onClick={(e) => e.stopPropagation()}>
        <div className="panel-bar"><b id="help-h">{pageTitle(blocks)}</b><button aria-label="Close" onClick={onClose}>✕</button></div>
        <div className="help-wrap">
          <nav className="help-nav" aria-label="Help pages">
            {HELP_TOPICS.map(([k, label]) => <button key={k} className={k === topic ? 'on' : ''} aria-current={k === topic ? 'page' : undefined} onClick={() => setTopic(k)}>{label}</button>)}
            <button onClick={() => { onClose(); openChecklist(); }}>Setup checklist</button>
          </nav>
          <div className="help-page" ref={body} data-testid="help-page">{renderBlocks(blocks, setTopic)}</div>
        </div>
      </div>
    </div>
  );
}

/** Dockview group header action: a ? that opens the active panel's help page. */
export function PanelHelpButton(props: IDockviewHeaderActionsProps) {
  const id = props.activePanel?.id;
  if (!id) return null;
  return (
    <div className="dv-help">
      <button className="dv-help-btn" aria-label={`Help for ${props.activePanel?.title ?? id}`} title="Help for this panel" onClick={() => openHelp(helpTopicFor(id))}>?</button>
    </div>
  );
}
