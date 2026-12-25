import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react';
import { DockviewReact, type DockviewApi, type DockviewReadyEvent, type IDockviewPanelProps } from 'dockview-react';
import 'dockview-react/dist/styles/dockview.css';
import { TopBar } from './panels/TopBar';
import { McpGuardBanner } from './panels/McpGuardBanner';
import { ChartPanel } from './panels/ChartPanel';
import { OrderTicket } from './panels/OrderTicket';
import { Positions } from './panels/Positions';
import { AI_PANEL_KEY, aiWidthFromPointer, parseAiPanel, serializeAiPanel, toggleAiPanel, type AiPanelState } from './panels/aiPanel.ts';
// Code-split panels: heavy or non-critical panels load on first open, never
// on the chart/order first-paint path. Chart, ticket, positions and watchlist
// stay eager (the default workspace shows them immediately). AI chat was
// already split this way; the rest follow the same pattern. In Electron the
// chunks are local files, so first open is a disk read, not a network wait.
const lazyPanel = <K extends string>(load: () => Promise<Record<K, React.ComponentType<any>>>, key: K) =>
  lazy(() => load().then((m) => ({ default: m[key] })));
const AIChat = lazyPanel(() => import('./panels/AIChat'), 'AIChat');
const SaraPanel = lazyPanel(() => import('./panels/SaraPanel'), 'SaraPanel');
const Journal = lazyPanel(() => import('./panels/Journal'), 'Journal');
const Alerts = lazyPanel(() => import('./panels/Alerts'), 'Alerts');
const StrategyTester = lazyPanel(() => import('./panels/StrategyTester'), 'StrategyTester');
const Calendar = lazyPanel(() => import('./panels/MarketPanels'), 'Calendar');
const News = lazyPanel(() => import('./panels/MarketPanels'), 'News');
const Screener = lazyPanel(() => import('./panels/MarketPanels'), 'Screener');
const Strength = lazyPanel(() => import('./panels/MarketPanels'), 'Strength');
const CryptoDerivs = lazyPanel(() => import('./panels/MarketPanels'), 'CryptoDerivs');
const OnChain = lazyPanel(() => import('./panels/OnChain'), 'OnChain');
const Technicals = lazyPanel(() => import('./panels/Technicals'), 'Technicals');
const Calculator = lazyPanel(() => import('./panels/Calculator'), 'Calculator');
const OptionsPnl = lazyPanel(() => import('./panels/OptionsPnl'), 'OptionsPnl');
const OrderFlowPanel = lazyPanel(() => import('./orderflow/OrderFlow'), 'OrderFlowPanel');
const MultiVenuePanel = lazyPanel(() => import('./orderflow/MultiVenue'), 'MultiVenuePanel');
const PropTracker = lazyPanel(() => import('./panels/PropTracker'), 'PropTracker');
const Copier = lazyPanel(() => import('./panels/Copier'), 'Copier');
const DataManager = lazyPanel(() => import('./panels/DataManager'), 'DataManager');
const PineTiles = lazyPanel(() => import('./panels/PineTiles'), 'PineTiles');
const SignalsDesk = lazyPanel(() => import('./panels/SignalsDesk'), 'SignalsDesk');
import { Watchlist } from './panels/Watchlist';
// First-run tour only: never on the first-paint path for returning users
// (2026-12-25 perf: entry chunk was 400.6/400 KiB budget).
const OnboardingTour = lazyPanel(() => import('./panels/OnboardingTour'), 'OnboardingTour');
// Ctrl+K only: chunk loads on first open; the eager key host below keeps
// the shortcut live from first paint (2026-12-25 perf: entry over budget).
const CommandBar = lazyPanel(() => import('./panels/CommandBar'), 'CommandBar');
import { StatusBar, useGlobalKeys } from './panels/AppChrome';
const ShortcutsSheet = lazyPanel(() => import('./panels/ShortcutsSheet'), 'ShortcutsSheet');
import { TradeHotkeysHost } from './panels/TradeHotkeys';
import { actionToast, dismissToast, answerRemote, useApp } from './lib/store';
import { registerAutosaveFlush } from './lib/autosave';
import { BottomChevron, BottomPanelBar } from './panels/BottomPanelBar';
import { RightRail } from './panels/RightRail';
import { clampRightWidth, parseRightPanel, rightTargetWidth, serializeRightPanel, toggleRightPanel, RIGHT_RAIL_WIDTH, type RightPanelState } from './panels/rightPanel';
import { ErrorBoundary } from './panels/ErrorBoundary';
import { BOTTOM_COLLAPSED_HEIGHT, bottomTargetHeight, clampBottomHeight, parseBottomPanel, serializeBottomPanel, tilesMigrationRef, toggleBottomPanel, type BottomPanelState } from './panels/bottomPanel';

// Fallback fills the panel so a first-open chunk load never shifts layout.
const panelFallback = <div className="muted" style={{ padding: 12, height: '100%', boxSizing: 'border-box' }}>Loading…</div>;
const split = (C: React.ComponentType<any>): React.FC<IDockviewPanelProps> =>
  () => <Suspense fallback={panelFallback}><C /></Suspense>;

// Every dock panel sits behind an error boundary (robustness audit
// 2026-12-23): a malformed engine payload stops that panel with a calm
// Retry card instead of blanking the whole terminal.
const PANEL_NAMES: Record<string, string> = {
  chart: 'Chart', grid4: 'Charts', ticket: 'Order', positions: 'Positions',
  journal: 'Journal', ai: 'AI', watchlist: 'Watchlist', calendar: 'Calendar',
  news: 'News', backtest: 'Strategy tester', alerts: 'Alerts', screener: 'Screener',
  strength: 'Strength', orderflow: 'Order flow', venues: 'Multi-venue',
  derivs: 'Crypto derivatives', onchain: 'BTC on-chain', technicals: 'Technicals', calculator: 'Calculator',
  prop: 'Prop firm', copier: 'Copier', data: 'Data manager', tiles: 'Tiles', options: 'Options P&L', pine: 'Pine Editor',
  signalsdesk: 'Signals',
};
const guarded = (id: string, C: React.FC<IDockviewPanelProps>): React.FC<IDockviewPanelProps> =>
  (props) => <ErrorBoundary name={PANEL_NAMES[id] ?? id}><C {...props} /></ErrorBoundary>;

const components: Record<string, React.FC<IDockviewPanelProps>> = {
  chart: guarded('chart', () => <ChartPanel />),
  grid4: guarded('grid4', () => <ChartPanel layout="4" />),
  ticket: guarded('ticket', () => <OrderTicket />),
  positions: guarded('positions', () => <Positions />),
  journal: guarded('journal', split(Journal)),
  // kept registered only so a pre-2026-12-22 saved layout still parses; load() removes it (AI lives left now)
  ai: guarded('ai', () => <Suspense fallback={null}><AIChat /></Suspense>),
  watchlist: guarded('watchlist', () => <Watchlist />),
  calendar: guarded('calendar', split(Calendar)),
  news: guarded('news', split(News)),
  backtest: guarded('backtest', split(StrategyTester)),
  alerts: guarded('alerts', split(Alerts)),
  screener: guarded('screener', split(Screener)),
  strength: guarded('strength', split(Strength)),
  orderflow: guarded('orderflow', split(OrderFlowPanel)),
  venues: guarded('venues', split(MultiVenuePanel)),
  derivs: guarded('derivs', split(CryptoDerivs)),
  onchain: guarded('onchain', split(OnChain)),
  technicals: guarded('technicals', split(Technicals)),
  calculator: guarded('calculator', split(Calculator)),
  options: guarded('options', split(OptionsPnl)),
  prop: guarded('prop', split(PropTracker)),
  copier: guarded('copier', split(Copier)),
  data: guarded('data', split(DataManager)),
  tiles: guarded('tiles', split(PineTiles)),
  pine: guarded('pine', split(StrategyTester)),
  signalsdesk: guarded('signalsdesk', split(SignalsDesk)),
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
    api.addPanel({ id: 'onchain', component: 'onchain', title: 'BTC on-chain', position: { referencePanel: 'screener', direction: 'within' }, inactive: true });
    api.addPanel({ id: 'news', component: 'news', title: 'News', position: { referencePanel: 'grid4', direction: 'right' }, initialWidth: 360 });
    api.addPanel({ id: 'alerts', component: 'alerts', title: 'Alerts', position: { referencePanel: 'news', direction: 'within' } });
    api.getPanel('news')?.api.setActive();
    return;
  }
  if (ws === 'quant') {
    api.addPanel({ id: 'backtest', component: 'backtest', title: 'Strategy tester' });
    api.addPanel({ id: 'tiles', component: 'tiles', title: 'Tiles', position: { referencePanel: 'backtest', direction: 'within' }, inactive: true });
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
  if (ws === 'signals') {
    // Signals desk (Boss 2026-12-24): signal list as the left bar, chart with
    // the selected signal's HVN/absorption overlay centre, ticket right so
    // Prepare lands beside the chart; positions below.
    api.addPanel({ id: 'signalsdesk', component: 'signalsdesk', title: 'Signals', initialWidth: 360 });
    api.addPanel({ id: 'chart', component: 'chart', title: 'Chart', position: { referencePanel: 'signalsdesk', direction: 'right' } });
    api.addPanel({ id: 'ticket', component: 'ticket', title: 'Order', position: { referencePanel: 'chart', direction: 'right' }, initialWidth: 280 });
    api.addPanel({ id: 'watchlist', component: 'watchlist', title: 'Watchlist', position: { referencePanel: 'ticket', direction: 'within' }, inactive: true });
    api.addPanel({ id: 'positions', component: 'positions', title: 'Positions', position: { referencePanel: 'chart', direction: 'below' }, initialHeight: 180 });
    api.addPanel({ id: 'journal', component: 'journal', title: 'Journal', position: { referencePanel: 'positions', direction: 'within' }, inactive: true });
    api.getPanel('ticket')?.api.setActive();
    api.getPanel('positions')?.api.setActive();
    return;
  }
  api.addPanel({ id: 'chart', component: 'chart', title: 'Chart' });
  api.addPanel({ id: 'ticket', component: 'ticket', title: 'Order', position: { referencePanel: 'chart', direction: 'right' }, initialWidth: 280 });
  api.addPanel({ id: 'watchlist', component: 'watchlist', title: 'Watchlist', position: { referencePanel: 'ticket', direction: 'within' } });
  api.addPanel({ id: 'alerts', component: 'alerts', title: 'Alerts', position: { referencePanel: 'ticket', direction: 'within' } });
  api.addPanel({ id: 'calculator', component: 'calculator', title: 'Calculator', position: { referencePanel: 'ticket', direction: 'within' } });
  api.addPanel({ id: 'options', component: 'options', title: 'Options P&L', position: { referencePanel: 'ticket', direction: 'within' } });
  api.addPanel({ id: 'positions', component: 'positions', title: 'Positions', position: { referencePanel: 'chart', direction: 'below' }, initialHeight: 180 });
  api.addPanel({ id: 'journal', component: 'journal', title: 'Journal', position: { referencePanel: 'positions', direction: 'within' } });
  api.addPanel({ id: 'backtest', component: 'backtest', title: 'Strategy tester', position: { referencePanel: 'positions', direction: 'within' } });
  api.addPanel({ id: 'prop', component: 'prop', title: 'Prop firm', position: { referencePanel: 'positions', direction: 'within' } });
  api.addPanel({ id: 'copier', component: 'copier', title: 'Copier', position: { referencePanel: 'positions', direction: 'within' } });
  api.addPanel({ id: 'tiles', component: 'tiles', title: 'Tiles', position: { referencePanel: 'positions', direction: 'within' } });
  api.getPanel('ticket')?.api.setActive();
  api.getPanel('positions')?.api.setActive();
}

/** The dock "Chart" tab is redundant beside the pair tabs (Boss 2026-12-24):
 *  when the chart group holds only the chart, tag it so CSS hides its dock
 *  tab strip; the pair-tab bar (symbol tabs + chart tools) is the chart's
 *  own header. If another panel joins the group the strip returns. */
function markSoloChartGroup(api: DockviewApi) {
  try {
    const panel: any = api.getPanel('chart');
    const group = panel?.group;
    const el: HTMLElement | undefined = group?.element ?? group?.api?.element;
    if (!el?.classList) return;
    const ids: string[] = (group.panels ?? group.model?.panels ?? []).map((p: any) => p.id);
    const solo = ids.length === 1 && ids[0] === 'chart';
    el.classList.toggle('tt-solo-chart', solo);
    el.closest?.('.dv-groupview')?.classList.toggle('tt-solo-chart', solo);
  } catch { /* dockview internals moved: tab strip simply stays */ }
}

export function App() {
  const [workspace, setWorkspace] = useState(() => new URLSearchParams(location.search).get('workspace') || localStorage.getItem('tt.ws') || 'chart');
  // bottom panel (Positions/Journal/Strategy tester) minimize: Boss's order 2026-12-22
  const [bottom, setBottom] = useState<BottomPanelState>(() => parseBottomPanel(localStorage.getItem('tt.bottomPanel')));
  const bottomRef = useRef(bottom);
  const [hasBottom, setHasBottom] = useState(false);
  // right panel (Order/Watchlist/…) minimize to an icon rail (Boss 2026-12-24)
  const [right, setRight] = useState<RightPanelState>(() => parseRightPanel(localStorage.getItem('tt.rightPanel')));
  const rightRef = useRef(right);
  const [hasRight, setHasRight] = useState(false);
  const animatingRef = useRef(false);
  const suppressRemoveRef = useRef(true); // layout load/preset removes panels silently; user closes get Undo
  const apiRef = useRef<DockviewApi | null>(null);
  const toasts = useApp((s) => s.toasts);
  const remotePending = useApp((s) => s.remotePending);
  const narrow = useNarrow();
  const theme = useApp((s) => s.theme);

  const load = useCallback((ws: string) => {
    const api = apiRef.current;
    if (!api) return;
    suppressRemoveRef.current = true;
    const saved = localStorage.getItem(`tt.layout.${ws}`);
    let restored = false;
    try {
      if (saved) { api.fromJSON(JSON.parse(saved)); restored = true; } else preset(api, ws);
    } catch { preset(api, ws); }
    // AI moved to its own left panel (2026-12-22): drop it from any saved dock layout
    const stray = api.getPanel('ai');
    if (stray) api.removePanel(stray);
    // Tiles tab (2026-12-24): a layout saved before it existed never gains it from
    // the preset, so add it once into the bottom group (positions, else the quant
    // strategy tester), inactive so the restored tab stays front. Once only per
    // workspace: closing the tab afterwards sticks instead of resurrecting.
    if (restored && !localStorage.getItem(`tt.layout.tilesMigrated.${ws}`)) {
      const ref = tilesMigrationRef(api.panels.map((p) => p.id));
      if (ref) api.addPanel({ id: 'tiles', component: 'tiles', title: 'Tiles', position: { referencePanel: ref, direction: 'within' }, inactive: true });
      if (ref || api.getPanel('tiles')) localStorage.setItem(`tt.layout.tilesMigrated.${ws}`, '1');
    }
    // user panel closes from here on offer Undo (deleted panels recoverable)
    setTimeout(() => { suppressRemoveRef.current = false; }, 600);
  }, []);

  const bottomGroup = useCallback(() => {
    const api = apiRef.current;
    const panel = api?.getPanel('positions') || api?.getPanel('journal') || api?.getPanel('backtest');
    return panel ? { api: api!, panel, group: (panel as any).group } : null;
  }, []);

  const applyBottom = useCallback((st: BottomPanelState, animate: boolean) => {
    const found = bottomGroup();
    setHasBottom(!!found);
    if (!found) return;
    // Fully minimized (Boss 2026-12-24): hide the dock group entirely so no
    // empty space remains — chart takes the height, slim bar reopens it.
    // (setSize to 38px left dockview minimum-height empty content behind.)
    const groupPanels: any[] = found.group?.panels ?? found.group?.model?.panels ?? [found.panel];
    if (st.collapsed) {
      for (const gp of groupPanels) gp.api?.setVisible?.(false);
      return;
    }
    for (const gp of groupPanels) gp.api?.setVisible?.(true);
    const target = bottomTargetHeight(st);
    const gapi = found.group?.api;
    if (!gapi?.setSize) return;
    const from = gapi.boundingBox?.height ?? (found.panel.api as any).height ?? target;
    if (!animate || Math.abs(from - target) < 2) { gapi.setSize({ height: target }); return; }
    animatingRef.current = true;
    const t0 = performance.now();
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 180);
      const eased = 1 - Math.pow(1 - k, 3);
      gapi.setSize({ height: Math.round(from + (target - from) * eased) });
      if (k < 1) requestAnimationFrame(step); else animatingRef.current = false;
    };
    requestAnimationFrame(step);
  }, [bottomGroup]);

  const saveBottom = useCallback((st: BottomPanelState) => {
    bottomRef.current = st;
    setBottom(st);
    localStorage.setItem('tt.bottomPanel', serializeBottomPanel(st));
    window.dispatchEvent(new CustomEvent('tt:bottom-state', { detail: { collapsed: st.collapsed } }));
  }, []);

  const toggleBottom = useCallback(() => {
    const found = bottomGroup();
    const live = found?.group?.api?.boundingBox?.height ?? (found?.panel.api as any)?.height;
    const next = toggleBottomPanel(bottomRef.current, live);
    saveBottom(next);
    applyBottom(next, true);
  }, [applyBottom, bottomGroup, saveBottom]);

  const rightGroup = useCallback(() => {
    const api = apiRef.current;
    const panel = api?.getPanel('ticket') || api?.getPanel('watchlist');
    return panel ? { api: api!, panel, group: (panel as any).group } : null;
  }, []);

  const applyRight = useCallback((st: RightPanelState) => {
    const found = rightGroup();
    setHasRight(!!found);
    // instant width change (one chart relayout), never an animated width
    found?.group?.api?.setSize?.({ width: rightTargetWidth(st) });
  }, [rightGroup]);

  const saveRight = useCallback((st: RightPanelState) => {
    rightRef.current = st;
    setRight(st);
    localStorage.setItem('tt.rightPanel', serializeRightPanel(st));
    window.dispatchEvent(new CustomEvent('tt:right-state', { detail: { collapsed: st.collapsed } }));
  }, []);

  const toggleRight = useCallback((tab?: string) => {
    const found = rightGroup();
    const live = found?.group?.api?.boundingBox?.width ?? (found?.panel.api as any)?.width;
    const next = tab && rightRef.current.collapsed
      ? { ...rightRef.current, collapsed: false }
      : toggleRightPanel(rightRef.current, live);
    saveRight(next);
    applyRight(next);
    if (tab) found?.api.getPanel(tab)?.api.setActive();
  }, [applyRight, rightGroup, saveRight]);

  useEffect(() => {
    const f = () => toggleBottom();
    window.addEventListener('tt:toggle-bottom', f);
    const k = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.altKey && e.key.toLowerCase() === 'b') { e.preventDefault(); toggleBottom(); }
      if (e.altKey && e.key.toLowerCase() === 'o') { e.preventDefault(); toggleRight(); }
    };
    const fr = (ev: Event) => {
      const d = (ev as CustomEvent).detail;
      // expandOnly (Signals Prepare): reveal the ticket, never collapse it
      if (d?.expandOnly) {
        if (rightRef.current.collapsed) toggleRight(d.tab);
        else if (d.tab) apiRef.current?.getPanel(d.tab)?.api.setActive();
        return;
      }
      toggleRight();
    };
    window.addEventListener('tt:toggle-right', fr);
    window.addEventListener('keydown', k);
    return () => { window.removeEventListener('tt:toggle-bottom', f); window.removeEventListener('tt:toggle-right', fr); window.removeEventListener('keydown', k); };
  }, [toggleBottom, toggleRight]);

  const onReady = (e: DockviewReadyEvent) => {
    apiRef.current = e.api;
    // open a panel that a saved layout does not have yet (command bar: "Open …")
    window.addEventListener('tt:open-panel', (ev: any) => { const { id, title } = ev.detail || {}; if (id === 'ai') { setSaraOpen(false); setAi((a) => (a.open ? a : { ...a, open: true })); return; } if (id === 'sara') { setAi((a) => ({ ...a, open: false })); setSaraOpen(true); return; } if (!components[id]) return; const p = e.api.getPanel(id); if (p) { p.api.setActive(); if (id === 'pine' && bottomRef.current.collapsed) toggleBottom(); } else { const ref = id === 'pine' ? (e.api.getPanel('positions') || e.api.getPanel('backtest')) : null; e.api.addPanel({ id, component: id, title, ...(ref ? { position: { referencePanel: ref.id, direction: 'within' as const } } : {}) }); if (id === 'pine' && bottomRef.current.collapsed) toggleBottom(); } });
    e.api.onDidRemovePanel((panel: any) => {
      const id = panel?.id as string;
      if (suppressRemoveRef.current || !id || !components[id] || id === 'ai') return;
      const title = PANEL_NAMES[id] ?? id;
      actionToast(`${title} panel closed`, 'Undo', () => {
        if (e.api.getPanel(id)) return;
        const bottomIds = ['positions', 'journal', 'backtest', 'prop', 'copier', 'tiles', 'pine'];
        const rightIds = ['ticket', 'watchlist', 'alerts', 'calculator', 'options'];
        const ref = bottomIds.includes(id)
          ? (e.api.getPanel('positions') || e.api.getPanel('journal'))
          : rightIds.includes(id)
            ? (e.api.getPanel('ticket') || e.api.getPanel('watchlist'))
            : null;
        e.api.addPanel({ id, component: id, title, ...(ref ? { position: { referencePanel: ref.id, direction: 'within' as const } } : {}) });
        e.api.getPanel(id)?.api.setActive();
      });
    });
    load(workspace);
    requestAnimationFrame(() => {
      const st = bottomRef.current;
      e.api.getPanel(st.tab)?.api.setActive();
      applyBottom(st, false);
      applyRight(rightRef.current);
      markSoloChartGroup(e.api);
    });
    let layoutTimer: ReturnType<typeof setTimeout> | undefined;
    registerAutosaveFlush(() => { try { localStorage.setItem(`tt.layout.${workspaceRef.current}`, JSON.stringify(e.api.toJSON())); } catch { /* storage full: keep app alive */ } });
    e.api.onDidLayoutChange(() => {
      // Debounced: drag-resize fires per frame; persisting + setState each frame
      // re-renders App and writes localStorage continuously (Boss no-lag rule).
      clearTimeout(layoutTimer);
      layoutTimer = setTimeout(() => {
        localStorage.setItem(`tt.layout.${workspaceRef.current}`, JSON.stringify(e.api.toJSON()));
        // drag-resize is dockview-native; remember the height (not while collapsing/animating)
        if (!animatingRef.current && !bottomRef.current.collapsed) {
          const found = bottomGroup();
          const h = found?.group?.api?.boundingBox?.height;
          if (h && h > BOTTOM_COLLAPSED_HEIGHT + 20 && clampBottomHeight(h) !== bottomRef.current.height) {
            saveBottom({ ...bottomRef.current, height: clampBottomHeight(h) });
          }
          setHasBottom((prev) => (prev === !!found ? prev : !!found));
          const rfound = rightGroup();
          setHasRight((prev) => (prev === !!rfound ? prev : !!rfound));
          if (rfound && !rightRef.current.collapsed) {
            const w = rfound.group?.api?.boundingBox?.width;
            if (w && w > RIGHT_RAIL_WIDTH + 40 && clampRightWidth(w) !== rightRef.current.width) {
              saveRight({ ...rightRef.current, width: clampRightWidth(w) });
            }
          }
          markSoloChartGroup(e.api);
        }
      }, 250);
    });
    e.api.onDidActivePanelChange((ev: any) => {
      const id = ev?.panel?.id;
      if (id && ['positions', 'journal', 'backtest', 'prop', 'copier', 'tiles'].includes(id) && id !== bottomRef.current.tab) {
        saveBottom({ ...bottomRef.current, tab: id });
      }
    });
  };
  const workspaceRef = useRef(workspace);
  useEffect(() => { workspaceRef.current = workspace; localStorage.setItem('tt.ws', workspace); }, [workspace]);

  const switchWs = useCallback((w: string) => { if (w !== workspaceRef.current) { setWorkspace(w); queueMicrotask(() => { load(w); requestAnimationFrame(() => applyBottom(bottomRef.current, false)); }); } }, [load, applyBottom]);
  const [shortcuts, setShortcuts] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdMounted, setCmdMounted] = useState(false); // lazy: first Ctrl+K mounts (and code-splits) the command bar
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault(); setCmdMounted(true); setCmdOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const [ai, setAi] = useState<AiPanelState>(() => parseAiPanel(localStorage.getItem(AI_PANEL_KEY)));
  const [aiMounted, setAiMounted] = useState(false); // lazy: first open mounts (and code-splits) the chat
  // Sara panel shares the left column, button below AI (Boss 2026-12-24); one open at a time
  const [saraOpen, setSaraOpen] = useState(() => localStorage.getItem('tt.saraPanel.v1') === 'open');
  const [saraMounted, setSaraMounted] = useState(false);
  useEffect(() => { if (saraOpen) setSaraMounted(true); localStorage.setItem('tt.saraPanel.v1', saraOpen ? 'open' : 'closed'); }, [saraOpen]);
  useEffect(() => { if (ai.open) setAiMounted(true); const t = setTimeout(() => localStorage.setItem(AI_PANEL_KEY, serializeAiPanel(ai)), 250); return () => clearTimeout(t); }, [ai]); // debounced: resize drag must not write per frame
  const openShortcuts = useCallback(() => setShortcuts(true), []);
  useGlobalKeys(switchWs, openShortcuts);
  const resetLayout = useCallback(() => {
    if (!confirm('Restore the default layout for this workspace? Your current panel arrangement for this workspace is replaced. Panels and data are not deleted — closed panels can be re-added from Menu → Add panel.')) return;
    suppressRemoveRef.current = true;
    localStorage.removeItem(`tt.layout.${workspaceRef.current}`);
    localStorage.removeItem(`tt.layout.tilesMigrated.${workspaceRef.current}`);
    saveRight({ ...rightRef.current, collapsed: false });
    saveBottom({ ...bottomRef.current, collapsed: false });
    if (apiRef.current) preset(apiRef.current, workspaceRef.current);
    requestAnimationFrame(() => { applyBottom(bottomRef.current, false); applyRight(rightRef.current); if (apiRef.current) markSoloChartGroup(apiRef.current); });
    setTimeout(() => { suppressRemoveRef.current = false; }, 600);
  }, [applyBottom, applyRight, saveBottom, saveRight]);
  useEffect(() => {
    const f = () => resetLayout();
    window.addEventListener('tt:reset-layout', f);
    return () => window.removeEventListener('tt:reset-layout', f);
  }, [resetLayout]);

  return (
    <div className={`app ${narrow ? 'narrow' : ''}`}>
      <TopBar workspace={workspace} onWorkspace={switchWs} onShortcuts={openShortcuts} />
      <McpGuardBanner />
      {narrow ? <MobileView /> : (
        <div className="shell">
          <LeftAiPanel state={ai} mounted={aiMounted} saraOpen={saraOpen} saraMounted={saraMounted}
            onToggle={() => { setSaraOpen(false); setAi(toggleAiPanel); }}
            onToggleSara={() => { if (!saraOpen) setAi((a) => ({ ...a, open: false })); setSaraOpen((v) => !v); }}
            onResize={(w) => setAi((a) => ({ ...a, width: w }))} />
          <div className={`dock${right.collapsed && hasRight ? ' right-collapsed' : ''}`}>
            <DockviewReact className={theme === 'light' ? 'dockview-theme-light' : 'dockview-theme-abyss'} components={components} onReady={onReady} rightHeaderActionsComponent={BottomChevron} />
            {right.collapsed && hasRight && <RightRail onOpen={(tab) => toggleRight(tab)} />}
          </div>
        </div>
      )}
      {!narrow && hasBottom && bottom.collapsed && <BottomPanelBar onExpand={toggleBottom} />}
      {!narrow && <StatusBar />}
      {cmdMounted && <Suspense fallback={null}><CommandBar onWorkspace={switchWs} onResetLayout={resetLayout} open={cmdOpen} onClose={() => setCmdOpen(false)} /></Suspense>}
      <TradeHotkeysHost />
      {shortcuts && <Suspense fallback={null}><ShortcutsSheet onClose={() => setShortcuts(false)} /></Suspense>}
      <Suspense fallback={null}><OnboardingTour /></Suspense>
      {remotePending.map((d) => (
        <div key={d.id} className="remote-ask">
          <b>New remote sign-in</b> {d.name.slice(0, 80)} from {d.ip} at {new Date(d.at).toLocaleTimeString()}.
          Approve only if you are signing in right now (expires in 10 minutes).
          <button className="primary" onClick={() => answerRemote(d.id, true)}>Approve</button>
          <button className="danger" onClick={() => answerRemote(d.id, false)}>Refuse</button>
        </div>
      ))}
      <div className="toasts">{toasts.map((t) => (
        <div key={t.id} className={`toast ${t.tone}${t.critical ? ' critical' : ''}`} role={t.critical ? 'alert' : 'status'}>
          <span>{t.text}</span>
          {t.action && <button className="toast-action" onClick={() => { t.action!.run(); dismissToast(t.id); }}>{t.action.label}</button>}
          {(t.critical || t.action) && <button className="x toast-x" aria-label="Dismiss" title="Dismiss" onClick={() => dismissToast(t.id)}>×</button>}
        </div>))}</div>
      {narrow && <a className="vela-mark" href="https://github.com/LuxAlgo/Vela" target="_blank" rel="noreferrer">Charts by Vela™ (LuxAlgo)</a>}
    </div>
  );
}

// Left AI panel (like Vela's): slim rail when closed, own column when open.
// Width changes are instant (one chart relayout), never an animated width —
// animating width re-lays-out the canvas every frame and reads as lag.
function LeftAiPanel({ state, mounted, saraOpen, saraMounted, onToggle, onToggleSara, onResize }: {
  state: AiPanelState; mounted: boolean; saraOpen: boolean; saraMounted: boolean;
  onToggle: () => void; onToggleSara: () => void; onResize: (w: number) => void;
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
      <nav className="ai-rail" aria-label="AI and Sara panels">
        <button type="button" className={state.open ? 'on' : ''} aria-pressed={state.open}
          title={state.open ? 'Hide AI panel' : 'Show AI panel'} onClick={onToggle}>AI</button>
        <button type="button" className={`rail-sara${saraOpen ? ' on' : ''}`} aria-pressed={saraOpen}
          title={saraOpen ? 'Hide Sara panel' : 'Message Sara'} onClick={onToggleSara}>Sara</button>
      </nav>
      {(mounted || saraMounted) && (
        <aside ref={ref} className="ai-left" style={{ width: state.width, display: (state.open || saraOpen) ? undefined : 'none' }} aria-label={saraOpen ? 'Sara' : 'AI'}>
          {/* both stay mounted once opened (chat state survives switching); inactive is display:none */}
          {mounted && (
            <div style={{ display: saraOpen ? 'none' : 'contents' }}>
              <ErrorBoundary name="AI">
                <Suspense fallback={<div className="muted" style={{ padding: 12 }}>Loading AI…</div>}>
                  <AIChat />
                </Suspense>
              </ErrorBoundary>
            </div>
          )}
          {saraMounted && (
            <div style={{ display: saraOpen ? 'contents' : 'none' }}>
              <ErrorBoundary name="Sara">
                <Suspense fallback={<div className="muted" style={{ padding: 12 }}>Loading Sara…</div>}>
                  <SaraPanel />
                </Suspense>
              </ErrorBoundary>
            </div>
          )}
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
    ['tech', 'Technicals', <Technicals />], ['calc', 'Calc', <Calculator />], ['options', 'Options', <OptionsPnl />],
    ['ai', 'AI', <Suspense fallback={<div className="muted" style={{ padding: 12 }}>Loading AI…</div>}><AIChat /></Suspense>],
    ['sara', 'Sara', <Suspense fallback={<div className="muted" style={{ padding: 12 }}>Loading Sara…</div>}><SaraPanel /></Suspense>],
    ['alerts', 'Alerts', <Alerts />], ['calendar', 'News', <Calendar />], ['journal', 'Journal', <Journal />],
    ['signals', 'Signals', <SignalsDesk />],
  ];
  return (
    <div className="mobile">
      <div className="mobile-body"><ErrorBoundary key={tab} name={tabs.find((t) => t[0] === tab)![1]}><Suspense fallback={panelFallback}>{tabs.find((t) => t[0] === tab)![2]}</Suspense></ErrorBoundary></div>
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
