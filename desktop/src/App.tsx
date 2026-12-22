import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type IDockviewPanelProps } from 'dockview-react';
import 'dockview-react/dist/styles/dockview.css';
import { TopBar } from './panels/TopBar';
import { ChartPanel } from './panels/ChartPanel';
import { OrderTicket } from './panels/OrderTicket';
import { Positions } from './panels/Positions';
import { Journal } from './panels/Journal';
import { AI_PANEL_KEY, aiWidthFromPointer, parseAiPanel, serializeAiPanel, toggleAiPanel, type AiPanelState } from './panels/aiPanel.ts';
// AI chat is code-split and mounted only on first open: it must never cost the
// chart/order path a byte or a render before Boss asks for it.
const AIChat = lazy(() => import('./panels/AIChat').then((m) => ({ default: m.AIChat })));
import { Watchlist } from './panels/Watchlist';
import { CommandBar } from './panels/CommandBar';
import { Alerts } from './panels/Alerts';
import { StrategyTester } from './panels/StrategyTester';
import { Calendar, CryptoDerivs, News, Screener, Strength } from './panels/MarketPanels';
import { Technicals } from './panels/Technicals';
import { Calculator } from './panels/Calculator';
import { ShortcutsSheet, StatusBar, useGlobalKeys } from './panels/AppChrome';
import { TradeHotkeysHost } from './panels/TradeHotkeys';
import { OrderFlowPanel } from './orderflow/OrderFlow';
import { MultiVenuePanel } from './orderflow/MultiVenue';
import { PropTracker } from './panels/PropTracker';
import { Copier } from './panels/Copier';
import { DataManager } from './panels/DataManager';
import { answerRemote, useApp } from './lib/store';

const components: Record<string, React.FC<IDockviewPanelProps>> = {
  chart: () => <ChartPanel />,
  grid4: () => <ChartPanel layout="4" />,
  ticket: () => <OrderTicket />,
  positions: () => <Positions />,
  journal: () => <Journal />,
  // kept registered only so a pre-2026-12-22 saved layout still parses; load() removes it (AI lives left now)
  ai: () => <Suspense fallback={null}><AIChat /></Suspense>,
  watchlist: () => <Watchlist />,
  calendar: () => <Calendar />,
  news: () => <News />,
  backtest: () => <StrategyTester />,
  alerts: () => <Alerts />,
  screener: () => <Screener />,
  strength: () => <Strength />,
  orderflow: () => <OrderFlowPanel />,
  venues: () => <MultiVenuePanel />,
  derivs: () => <CryptoDerivs />,
  technicals: () => <Technicals />,
  calculator: () => <Calculator />,
  prop: () => <PropTracker />,
  copier: () => <Copier />,
  data: () => <DataManager />,
};

// Preset layouts. The user's own arrangement of each workspace is saved and restored.
function preset(api: DockviewApi, ws: string) {
  api.clear();
  if (ws === 'market') {
    // Bloomberg-style: dense, many live panels at once
    api.addPanel({ id: 'grid4', component: 'grid4', title: 'Charts' });
    api.addPanel({ id: 'watchlist', component: 'watchlist', title: 'Watchlist', position: { referencePanel: 'grid4', direction: 'left' }, initialWidth: 340 });
    api.addPanel({ id: 'strength', component: 'strength', title: 'Strength', position: { referencePanel: 'watchlist', direction: 'below' }, initialHeight: 320 });
    api.addPanel({ id: 'calendar', component: 'calendar', title: 'Calendar', position: { referencePanel: 'grid4', direction: 'below' }, initialHeight: 260 });
    api.addPanel({ id: 'screener', component: 'screener', title: 'Screener', position: { referencePanel: 'calendar', direction: 'right' } });
    api.addPanel({ id: 'derivs', component: 'derivs', title: 'Crypto derivatives', position: { referencePanel: 'screener', direction: 'within' } });
    api.addPanel({ id: 'news', component: 'news', title: 'News', position: { referencePanel: 'grid4', direction: 'right' }, initialWidth: 360 });
    api.addPanel({ id: 'alerts', component: 'alerts', title: 'Alerts', position: { referencePanel: 'news', direction: 'within' } });
    api.getPanel('news')?.api.setActive();
    return;
  }
  if (ws === 'quant') {
    api.addPanel({ id: 'backtest', component: 'backtest', title: 'Strategy tester' });
    api.addPanel({ id: 'chart', component: 'chart', title: 'Chart', position: { referencePanel: 'backtest', direction: 'right' } });
    api.addPanel({ id: 'screener', component: 'screener', title: 'Screener', position: { referencePanel: 'backtest', direction: 'below' }, initialHeight: 260 });
    api.addPanel({ id: 'journal', component: 'journal', title: 'Journal', position: { referencePanel: 'screener', direction: 'within' } });
    api.addPanel({ id: 'data', component: 'data', title: 'Data manager', position: { referencePanel: 'screener', direction: 'within' } });
    api.getPanel('screener')?.api.setActive();
    return;
  }
  if (ws === 'tech') {
    // Pravex-style analysis desk: technicals summary, the trade calculator and the chart side by side
    api.addPanel({ id: 'technicals', component: 'technicals', title: 'Technicals' });
    api.addPanel({ id: 'chart', component: 'chart', title: 'Chart', position: { referencePanel: 'technicals', direction: 'right' } });
    api.addPanel({ id: 'calculator', component: 'calculator', title: 'Calculator', position: { referencePanel: 'chart', direction: 'right' }, initialWidth: 560 });
    api.addPanel({ id: 'ticket', component: 'ticket', title: 'Order', position: { referencePanel: 'calculator', direction: 'within' } });
    api.addPanel({ id: 'positions', component: 'positions', title: 'Positions', position: { referencePanel: 'chart', direction: 'below' }, initialHeight: 220 });
    api.getPanel('calculator')?.api.setActive();
    return;
  }
  if (ws === 'flow') {
    // ATAS-style: order flow front and centre, the ticket and positions beside it
    api.addPanel({ id: 'orderflow', component: 'orderflow', title: 'Order flow' });
    api.addPanel({ id: 'chart', component: 'chart', title: 'Chart', position: { referencePanel: 'orderflow', direction: 'right' }, initialWidth: 520 });
    api.addPanel({ id: 'ticket', component: 'ticket', title: 'Order', position: { referencePanel: 'chart', direction: 'below' }, initialHeight: 360 });
    api.addPanel({ id: 'positions', component: 'positions', title: 'Positions', position: { referencePanel: 'ticket', direction: 'within' } });
    api.addPanel({ id: 'derivs', component: 'derivs', title: 'Crypto derivatives', position: { referencePanel: 'orderflow', direction: 'below' }, initialHeight: 220 });
    api.addPanel({ id: 'venues', component: 'venues', title: 'Multi-venue', position: { referencePanel: 'derivs', direction: 'within' } });
    api.getPanel('derivs')?.api.setActive();
    api.getPanel('ticket')?.api.setActive();
    return;
  }
  api.addPanel({ id: 'chart', component: 'chart', title: 'Chart' });
  api.addPanel({ id: 'ticket', component: 'ticket', title: 'Order', position: { referencePanel: 'chart', direction: 'right' }, initialWidth: 300 });
  api.addPanel({ id: 'watchlist', component: 'watchlist', title: 'Watchlist', position: { referencePanel: 'ticket', direction: 'within' } });
  api.addPanel({ id: 'alerts', component: 'alerts', title: 'Alerts', position: { referencePanel: 'ticket', direction: 'within' } });
  api.addPanel({ id: 'calculator', component: 'calculator', title: 'Calculator', position: { referencePanel: 'ticket', direction: 'within' } });
  api.addPanel({ id: 'positions', component: 'positions', title: 'Positions', position: { referencePanel: 'chart', direction: 'below' }, initialHeight: 220 });
  api.addPanel({ id: 'journal', component: 'journal', title: 'Journal', position: { referencePanel: 'positions', direction: 'within' } });
  api.addPanel({ id: 'backtest', component: 'backtest', title: 'Strategy tester', position: { referencePanel: 'positions', direction: 'within' } });
  api.addPanel({ id: 'prop', component: 'prop', title: 'Prop firm', position: { referencePanel: 'positions', direction: 'within' } });
  api.addPanel({ id: 'copier', component: 'copier', title: 'Copier', position: { referencePanel: 'positions', direction: 'within' } });
  api.getPanel('ticket')?.api.setActive();
  api.getPanel('positions')?.api.setActive();
}

export function App() {
  const [workspace, setWorkspace] = useState(() => new URLSearchParams(location.search).get('workspace') || localStorage.getItem('tt.ws') || 'chart');
  const apiRef = useRef<DockviewApi | null>(null);
  const toasts = useApp((s) => s.toasts);
  const remotePending = useApp((s) => s.remotePending);
  const narrow = useNarrow();
  const theme = useApp((s) => s.theme);

  const load = useCallback((ws: string) => {
    const api = apiRef.current;
    if (!api) return;
    const saved = localStorage.getItem(`tt.layout.${ws}`);
    try {
      if (saved) api.fromJSON(JSON.parse(saved)); else preset(api, ws);
    } catch { preset(api, ws); }
    // AI moved to its own left panel (2026-12-22): drop it from any saved dock layout
    const stray = api.getPanel('ai');
    if (stray) api.removePanel(stray);
  }, []);

  const onReady = (e: DockviewReadyEvent) => {
    apiRef.current = e.api;
    // open a panel that a saved layout does not have yet (command bar: "Open …")
    window.addEventListener('tt:open-panel', (ev: any) => { const { id, title } = ev.detail || {}; if (id === 'ai') { setAi((a) => (a.open ? a : { ...a, open: true })); return; } if (!components[id]) return; const p = e.api.getPanel(id); if (p) p.api.setActive(); else e.api.addPanel({ id, component: id, title }); });
    load(workspace);
    e.api.onDidLayoutChange(() => localStorage.setItem(`tt.layout.${workspaceRef.current}`, JSON.stringify(e.api.toJSON())));
  };
  const workspaceRef = useRef(workspace);
  useEffect(() => { workspaceRef.current = workspace; localStorage.setItem('tt.ws', workspace); }, [workspace]);

  const switchWs = useCallback((w: string) => { if (w !== workspaceRef.current) { setWorkspace(w); queueMicrotask(() => load(w)); } }, [load]);
  const [shortcuts, setShortcuts] = useState(false);
  const [ai, setAi] = useState<AiPanelState>(() => parseAiPanel(localStorage.getItem(AI_PANEL_KEY)));
  const [aiMounted, setAiMounted] = useState(false); // lazy: first open mounts (and code-splits) the chat
  useEffect(() => { localStorage.setItem(AI_PANEL_KEY, serializeAiPanel(ai)); if (ai.open) setAiMounted(true); }, [ai]);
  const openShortcuts = useCallback(() => setShortcuts(true), []);
  useGlobalKeys(switchWs, openShortcuts);
  const resetLayout = () => { localStorage.removeItem(`tt.layout.${workspace}`); if (apiRef.current) preset(apiRef.current, workspace); };

  return (
    <div className={`app ${narrow ? 'narrow' : ''}`}>
      <TopBar workspace={workspace} onWorkspace={switchWs} onShortcuts={openShortcuts} />
      {narrow ? <MobileView /> : (
        <div className="shell">
          <LeftAiPanel state={ai} mounted={aiMounted} onToggle={() => setAi(toggleAiPanel)}
            onResize={(w) => setAi((a) => ({ ...a, width: w }))} />
          <div className="dock">
            <DockviewReact className={theme === 'light' ? 'dockview-theme-light' : 'dockview-theme-abyss'} components={components} onReady={onReady} />
          </div>
        </div>
      )}
      {!narrow && <StatusBar />}
      <CommandBar onWorkspace={switchWs} onResetLayout={resetLayout} />
      <TradeHotkeysHost />
      {shortcuts && <ShortcutsSheet onClose={() => setShortcuts(false)} />}
      {remotePending.map((d) => (
        <div key={d.id} className="remote-ask">
          <b>New remote sign-in</b> {d.name.slice(0, 80)} from {d.ip} at {new Date(d.at).toLocaleTimeString()}.
          Approve only if you are signing in right now (expires in 10 minutes).
          <button className="primary" onClick={() => answerRemote(d.id, true)}>Approve</button>
          <button className="danger" onClick={() => answerRemote(d.id, false)}>Refuse</button>
        </div>
      ))}
      <div className="toasts">{toasts.map((t) => <div key={t.id} className={`toast ${t.tone}`}>{t.text}</div>)}</div>
      {narrow && <a className="vela-mark" href="https://github.com/LuxAlgo/Vela" target="_blank" rel="noreferrer">Charts by Vela™ (LuxAlgo)</a>}
    </div>
  );
}

// Left AI panel (like Vela's): slim rail when closed, own column when open.
// Width changes are instant (one chart relayout), never an animated width —
// animating width re-lays-out the canvas every frame and reads as lag.
function LeftAiPanel({ state, mounted, onToggle, onResize }: {
  state: AiPanelState; mounted: boolean; onToggle: () => void; onResize: (w: number) => void;
}) {
  const ref = useRef<HTMLElement>(null);
  const drag = (e: React.PointerEvent) => {
    e.preventDefault();
    const left = ref.current?.getBoundingClientRect().left ?? 0;
    let raf = 0;
    const move = (ev: PointerEvent) => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => onResize(aiWidthFromPointer(ev.clientX, left)));
    };
    const up = () => { cancelAnimationFrame(raf); removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
    addEventListener('pointermove', move);
    addEventListener('pointerup', up);
  };
  return (
    <>
      <nav className="ai-rail" aria-label="AI panel">
        <button type="button" className={state.open ? 'on' : ''} aria-pressed={state.open}
          title={state.open ? 'Hide AI panel' : 'Show AI panel'} onClick={onToggle}>AI</button>
      </nav>
      {mounted && (
        <aside ref={ref} className="ai-left" style={{ width: state.width, display: state.open ? undefined : 'none' }} aria-label="AI">
          <Suspense fallback={<div className="muted" style={{ padding: 12 }}>Loading AI…</div>}>
            <AIChat />
          </Suspense>
          <div className="ai-left-grip" role="separator" aria-orientation="vertical" title="Drag to resize"
            onPointerDown={drag} onDoubleClick={() => onResize(360)} />
        </aside>
      )}
    </>
  );
}

// Phone / small screen: one panel at a time with a bottom tab bar (the PWA layout).
function MobileView() {
  const [tab, setTab] = useState('chart');
  const tabs: [string, string, React.ReactNode][] = [
    ['chart', 'Chart', <ChartPanel />], ['ticket', 'Order', <OrderTicket />], ['positions', 'Positions', <Positions />],
    ['tech', 'Technicals', <Technicals />], ['calc', 'Calc', <Calculator />],
    ['ai', 'AI', <Suspense fallback={<div className="muted" style={{ padding: 12 }}>Loading AI…</div>}><AIChat /></Suspense>], ['alerts', 'Alerts', <Alerts />], ['calendar', 'News', <Calendar />], ['journal', 'Journal', <Journal />],
  ];
  return (
    <div className="mobile">
      <div className="mobile-body">{tabs.find((t) => t[0] === tab)![2]}</div>
      <nav className="mobile-tabs">{tabs.map(([id, label]) => <button key={id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>)}</nav>
    </div>
  );
}

function useNarrow() {
  const q = '(max-width: 820px)';
  const [n, setN] = useState(() => matchMedia(q).matches);
  useEffect(() => {
    const m = matchMedia(q);
    const f = () => setN(m.matches);
    m.addEventListener('change', f);
    return () => m.removeEventListener('change', f);
  }, []);
  return n;
}
