import { useCallback, useEffect, useRef, useState } from 'react';
import { VelaWorkspace, registerLayout } from '@luxalgo/vela/workspace';
import { createEngineProvider } from '../lib/engineProvider';
import { attachWorkspace, detachWorkspace, syncOrderLines, syncTradeLines, showTradeLines, setShowTradeLines } from '../lib/chartBridge';
import { stripTradeLinesFromDoc } from '../lib/tradeLineLabels';
import { EMPTY, getState, setState, toast, useApp, warn } from '../lib/store';
import { contract, onEvent } from '../lib/api';
import { staleDecision } from '../lib/barsGuard';
import { OneClickStrip } from './OneClick';
import { ClickPlace } from './ClickPlace';
import { ScreenshotMenu } from './ScreenshotMenu';
import { gridTradeTarget, overlayRect, type RectLike } from './gridTrade';
import { PersistGuard, VELA_PERSIST_KEY, persistWriterId } from '../lib/persistGuard';
import { ChartTabsBar } from './ChartTabsBar';
import { TOOL_GROUPS, FAV_KEY, parseFavourites, toggleFavourite, moveFavourite, toolIcon, toolLabel } from './drawingTools';
import {
  CROSSHAIR_MODE_EVENT, CROSSHAIR_MODE_KEY, applyCrosshairMode, parseCrosshairMode,
  type CrosshairMode,
} from './crosshairMode';
import {
  CUSTOM_LAYOUTS, DEFAULT_LINKS, PAIR_TAB_EVENT, activeTab, addTab, activateTab, closeTab, initialTabs,
  linkSyncKinds, linksFromSyncState, moveTab, newTab, normalizePairSymbol, openPairTab, pairTabQueue,
  parseLinksOrNull, parseTabsOrNull, patchTab, presetCells,
  seedTabsFromWorkspace, serializeTabsWithReport, tabsEnabledForLayout, workspaceBootPlan,
  type ChartTab, type LinkState, type TabsState,
} from './chartTabs';

import { PineWorkerEngine } from '@luxalgo/vela-pinets';

// Pine Script runs in a Web Worker through vela-pinets (AGPL, fine for personal use): scripts and
// strategies compute off the main thread, so the chart keeps its frame rate while they run.
// The factory must return the engine synchronously; one engine per chart cell.
// Worker file comes from scripts/extract-pine-worker.mjs, so PineTS eval stays inside the worker (see that script).
// A missing worker file makes the dev server answer with index.html and every Pine run would hang
// silently, so check it once and say how to fix it.
let workerChecked = false;
function checkPineWorker() {
  if (workerChecked) return;
  workerChecked = true;
  fetch(new URL('pine-worker.js', document.baseURI).href, { method: 'HEAD' }).then((r) => {
    if (!r.ok || (r.headers.get('content-type') || '').includes('html')) toast('Pine engine file is missing: run "npm run pine-worker" in desktop/, then reload. Pine scripts and strategies will not run until then.', 'bad');
  }).catch((e) => toast(`Pine engine file could not be checked (${e.message}) — Pine scripts may not run. Run "npm run pine-worker" in desktop/, then reload.`, 'bad'));
}
const pineEngine = () => new PineWorkerEngine({ workerUrl: new URL('pine-worker.js', document.baseURI).href } as any);

let layoutsRegistered = false;
function registerCustomLayouts() {
  if (layoutsRegistered) return;
  layoutsRegistered = true;
  for (const l of CUSTOM_LAYOUTS) {
    try {
      registerLayout({ id: l.id, label: l.label, cols: [...l.cols], rows: [...l.rows],
        areas: [...l.areas], cells: l.cells.map((id) => ({ id, area: id })) } as any);
    } catch { /* already registered */ }
  }
}

const TABS_KEY = 'tt.chartTabs.v1';
const LINKS_KEY = 'tt.chartLinks.v1';
const stripPrefix = (s: string) => (s.includes(':') ? s.split(':').pop()! : s);

interface GridTrade { cellId: string; symbol: string; rect: RectLike }

export function ChartPanel({ layout = false as false | string }) {
  const host = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const wsRef = useRef<any>(null);
  const [wsObj, setWsObj] = useState<any>(null);
  // Symbol tabs (Boss 2026-12-22) live ONLY on the main chart panel. The Charts
  // workspace mounts <ChartPanel layout="4"/> beside it: that instance keeps its
  // pre-tabs behaviour exactly and never reads/writes tab or link state, so the
  // two instances cannot clobber each other.
  const tabsEnabled = tabsEnabledForLayout(layout);
  // Multi-window drawing guard: every persisted chart document this panel
  // touches (Vela persist, tabs with their captured drawings, links,
  // favourites) goes through one guard, so this window — if it was opened
  // before another window saved newer drawings — can never overwrite them.
  // Both panels in this window share the writer id (persistGuard), so
  // main/grid behaviour inside one window is unchanged.
  const [guard] = useState(() => new PersistGuard(localStorage, persistWriterId, Date.now,
    (_key, reason) => toast(reason === 'newer-window'
      ? 'A newer window saved chart drawings — this older window will not overwrite them. Reload this window to adopt the newer drawings; edits here are kept on screen only.'
      : 'Chart drawings could not be saved (storage unavailable) — they are kept on screen only.', 'bad')));
  // Saved tabs at mount (main panel only); null = first boot with tabs, where the
  // workspace must be built exactly as before and tab 1 seeded from what Vela
  // restores — forcing layout/symbol could wipe Boss's saved chart document.
  const [boot] = useState(() => ({
    savedTabs: tabsEnabled ? parseTabsOrNull(guard.read(TABS_KEY)) : null,
    // Null = Boss never saved link toggles. Applying parseLinks(null)
    // (all-false) would switch off the sync links in his persisted Vela
    // document, so saved links are only applied when the key exists;
    // otherwise the toggles seed from the restored workspace instead.
    savedLinks: tabsEnabled ? parseLinksOrNull(guard.read(LINKS_KEY)) : null,
  }));
  const [tabs, setTabs] = useState<TabsState>(() => boot.savedTabs
    ?? initialTabs(getState().activeSymbol, getState().activeTimeframe, layout || '1'));
  const [links, setLinks] = useState<LinkState>(() => boot.savedLinks ?? { ...DEFAULT_LINKS });
  // Persist link toggles only once they are Boss's own choice (saved before,
  // or changed in the menu). Writing the seeded/default state would create
  // the key and make the next boot apply it over the restored document.
  const linksTouched = useRef(boot.savedLinks !== null);
  const tabsRef = useRef(tabs); tabsRef.current = tabs;
  const layoutId = tabsEnabled ? activeTab(tabs).layoutId : (layout || '1');
  const multi = tabsEnabled ? presetCells(layoutId) > 1 : !!layout;
  const multiRef = useRef(multi); multiRef.current = multi;
  // Grid mode (UX-05): the one-click strip + click-to-place sit on the ACTIVE cell only and
  // trade that cell's symbol, under the same arming rules as the single chart. Unfocused cells
  // show nothing; if the active cell/symbol cannot be proven, no controls render at all.
  const [grid, setGrid] = useState<GridTrade | null>(null);
  // Drawing favourites (Boss 2026-12-22): persisted by us, restored into every
  // cell; Vela flyout stars fire drawing:favorites which we save. Bar arms tools.
  const [favs, setFavs] = useState<string[]>(() => parseFavourites(guard.read(FAV_KEY)));
  const favsRef = useRef(favs); favsRef.current = favs;
  // Cursor mode (cross / horizontal-only / vertical-only): persisted by us
  // (Vela's crosshairOverride is runtime-only), applied to every cell, and
  // shared with the other chart panel in this window via a window event.
  // Changes only on Boss's pick — never per tick.
  const [crosshairMode, setCrosshairMode] = useState<CrosshairMode>(() => {
    try { return parseCrosshairMode(localStorage.getItem(CROSSHAIR_MODE_KEY)); }
    catch { return 'cross'; }
  });
  const crosshairModeRef = useRef(crosshairMode); crosshairModeRef.current = crosshairMode;
  const applyCrosshairToCells = useCallback((mode: CrosshairMode) => {
    const ws: any = wsRef.current;
    if (!ws) return;
    applyCrosshairMode(ws.chart, mode);
    try { for (const c of ws.cells?.() ?? []) applyCrosshairMode(c.chart, mode); } catch { /* single */ }
  }, []);
  const onCrosshairMode = useCallback((mode: CrosshairMode) => {
    setCrosshairMode(mode);
    try { localStorage.setItem(CROSSHAIR_MODE_KEY, mode); } catch { /* kept on screen only */ }
    applyCrosshairToCells(mode);
    window.dispatchEvent(new CustomEvent(CROSSHAIR_MODE_EVENT, { detail: mode }));
  }, [applyCrosshairToCells]);
  useEffect(() => {
    const onMode = (e: Event) => {
      const mode = parseCrosshairMode((e as CustomEvent).detail);
      if (mode !== crosshairModeRef.current) {
        setCrosshairMode(mode);
        applyCrosshairToCells(mode);
      }
    };
    window.addEventListener(CROSSHAIR_MODE_EVENT, onMode);
    return () => window.removeEventListener(CROSSHAIR_MODE_EVENT, onMode);
  }, [applyCrosshairToCells]);
  const applyFavs = useCallback((list: string[]) => {
    setFavs(list);
    guard.write(FAV_KEY, JSON.stringify(list));
    try {
      const ws: any = wsRef.current;
      ws?.chart?.drawings?.setFavorites?.(list);
      for (const c of ws?.cells?.() ?? []) c.chart?.drawings?.setFavorites?.(list);
    } catch { /* older Vela */ }
  }, [guard]);
  const readGridRef = useRef<() => void>(() => {});
  // Chart tools (Boss 2026-12-24): fullscreen, chart settings, Pine entry,
  // custom timeframe, session-break lines. Session lines default ON (his
  // order); the toggle is remembered and the indicator itself persists in
  // the chart document, so re-applying is a present-check, never a duplicate.
  const colRef = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [sessionLines, setSessionLines] = useState(() => localStorage.getItem('tt.sessionBreaks') !== '0');
  const sessionLinesRef = useRef(sessionLines); sessionLinesRef.current = sessionLines;
  useEffect(() => {
    const f = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', f);
    return () => document.removeEventListener('fullscreenchange', f);
  }, []);
  const applySessionLines = useCallback((on: boolean) => {
    const chart: any = wsRef.current?.chart;
    if (!chart?.addNativeIndicator) return;
    try {
      const present = (chart.presentNativeIndicators?.() ?? []).includes('tt.session-breaks');
      if (on && !present) chart.addNativeIndicator('tt.session-breaks');
      if (!on && present) {
        for (const h of chart.indicators?.() ?? []) {
          if (h.nativeType === 'tt.session-breaks') h.remove?.();
        }
      }
    } catch { /* older Vela: lines simply do not draw */ }
  }, []);
  const toggleSessionLines = useCallback(() => {
    setSessionLines((v) => {
      localStorage.setItem('tt.sessionBreaks', v ? '0' : '1');
      applySessionLines(!v);
      return !v;
    });
  }, [applySessionLines]);
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => toast('Could not exit fullscreen — press Esc', 'bad'));
    else colRef.current?.requestFullscreen?.().catch(() =>
      toast('Fullscreen was refused by the window — the chart stays as it is', 'bad'));
  }, []);
  const openChartSettings = useCallback(() => {
    const chart: any = wsRef.current?.chart;
    if (chart?.openSettings) chart.openSettings();
    else toast('Chart settings are not available in this chart build', 'bad');
  }, []);
  const openPine = useCallback(() => {
    window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'pine', title: 'Pine Editor' } }));
  }, []);
  const applyCustomTf = useCallback((tf: string) => {
    const ws: any = wsRef.current;
    const sym = stripPrefix(ws?.active?.symbol || getState().activeSymbol);
    setState({ activeTimeframe: tf });
    try { ws?.chart?.setMarket?.({ symbol: sym, timeframe: tf })?.catch?.(() => toast(`Timeframe ${tf} could not be loaded`, 'bad')); } catch { toast(`Timeframe ${tf} could not be loaded`, 'bad'); }
    reflectActive(sym, tf);
  }, []);

  // Blank-chart guard (Boss 2026-12-24 TOP PRIORITY): never infinite loading
  // dots. The provider paints last-good bars instantly and reports load state;
  // this panel shows a small honest chip only if loading drags or fails
  // (detail in the warnings centre, not a frontline banner), auto-reseeds on
  // a stale tick stream, and repaints when a background refresh advances.
  const [barsChip, setBarsChip] = useState<null | { kind: 'loading' | 'error'; text: string }>(null);
  const lastTickRef = useRef<{ sym: string; at: number } | null>(null);
  const lastReseedAtRef = useRef(0);
  const reseedChart = useCallback((why: string) => {
    const ws: any = wsRef.current;
    const sym = stripPrefix(ws?.active?.symbol || getState().activeSymbol);
    const tf = ws?.active?.timeframe || getState().activeTimeframe;
    lastReseedAtRef.current = Date.now();
    try {
      ws?.chart?.setMarket?.({ symbol: sym, timeframe: tf })?.catch?.(() => {
        warn(`Chart reseed for ${sym} ${tf} (${why}) was refused — bars may be stale. Use Retry on the chart.`,
          'warn', { source: 'Chart', key: `reseed:${sym}:${tf}` });
      });
    } catch { /* workspace gone */ }
  }, []);
  useEffect(() => {
    let loadingTimer: ReturnType<typeof setTimeout> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const onBars = (e: Event) => {
      const d = (e as CustomEvent).detail || {};
      if (d.state === 'loading') {
        if (loadingTimer) clearTimeout(loadingTimer);
        loadingTimer = setTimeout(() => setBarsChip({
          kind: 'loading',
          text: `Loading ${d.ticker} ${d.timeframe} bars… retrying automatically`,
        }), 6_000);
      } else if (d.state === 'ok') {
        if (loadingTimer) clearTimeout(loadingTimer);
        if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
        setBarsChip(null);
      } else if (d.state === 'error') {
        if (loadingTimer) clearTimeout(loadingTimer);
        setBarsChip({ kind: 'error', text: `Bars failed to load${d.detail ? ` (${d.detail})` : ''} — watchdog retrying` });
        // the watchdog really retries: reseed in 15s (throttled by reseedChart's stamp)
        if (!retryTimer) retryTimer = setTimeout(() => { retryTimer = null; reseedChart('bars load failed'); }, 15_000);
      }
    };
    const onRefreshed = (e: Event) => {
      const d = (e as CustomEvent).detail || {};
      const sym = stripPrefix((wsRef.current as any)?.active?.symbol || getState().activeSymbol);
      if (d.ticker === sym && Date.now() - lastReseedAtRef.current > 30_000) reseedChart('fresh bars arrived');
    };
    window.addEventListener('tt:chart-bars', onBars);
    window.addEventListener('tt:bars-refreshed', onRefreshed);
    const offTick = onEvent((e) => {
      if (e.type === 'tick') lastTickRef.current = { sym: e.symbol, at: Date.now() };
    });
    const watchdog = setInterval(() => {
      const lt = lastTickRef.current;
      const decision = staleDecision({
        now: Date.now(),
        // ticks of a previous symbol never judge the current chart
        lastTickAt: lt && lt.sym === getState().activeSymbol ? lt.at : null,
        lastReseedAt: lastReseedAtRef.current,
      });
      if (decision === 'warn-reseed') {
        const sym = getState().activeSymbol;
        warn(`Chart ticks for ${sym} went stale (no tick for over 45s) — reseeding bars and re-watching the stream automatically.`,
          'warn', { source: 'Chart', key: `stale:${sym}` });
        reseedChart('stale ticks');
      }
    }, 10_000);
    return () => {
      if (loadingTimer) clearTimeout(loadingTimer);
      if (retryTimer) clearTimeout(retryTimer);
      window.removeEventListener('tt:chart-bars', onBars);
      window.removeEventListener('tt:bars-refreshed', onRefreshed);
      offTick();
      clearInterval(watchdog);
    };
  }, [reseedChart]);

  const droppedToasted = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!tabsEnabled) return;
    const { json, droppedDocTabIds } = serializeTabsWithReport(tabs);
    if (!guard.write(TABS_KEY, json)) return; // newer window owns the saved tabs now
    for (const id of droppedDocTabIds) {
      if (droppedToasted.current.has(id)) continue;
      droppedToasted.current.add(id);
      const t = tabs.tabs.find((x) => x.id === id);
      toast(`Chart tab ${t?.symbol ?? ''} is too large to save fully — its drawings/layout will not restore after a restart. The tab itself is kept.`, 'bad');
    }
  }, [tabs, tabsEnabled, guard]);
  useEffect(() => {
    if (tabsEnabled && linksTouched.current) guard.write(LINKS_KEY, JSON.stringify(links));
  }, [links, tabsEnabled, guard]);

  /** Reflect the active cell into the store (order ticket/watchlist follow) + active tab.
   *  Main panel only: the grid4 panel never drove the store before tabs. */
  const reflectActive = useCallback((symbol?: string, timeframe?: string) => {
    if (!tabsEnabled) return;
    const ws = wsRef.current;
    const sym = stripPrefix(symbol || ws?.active?.symbol || '');
    const tf = timeframe || ws?.active?.timeframe || '';
    if (!sym) return;
    if (getState().activeSymbol !== sym || (tf && getState().activeTimeframe !== tf)) {
      setState({ activeSymbol: sym, ...(tf ? { activeTimeframe: tf } : {}) });
    }
    setTabs((s) => {
      const t = activeTab(s);
      if (t.symbol === sym && (!tf || t.timeframe === tf)) return s;
      return patchTab(s, t.id, { symbol: sym, ...(tf ? { timeframe: tf } : {}) });
    });
  }, [tabsEnabled]);

  /** Capture the live workspace into the active tab before leaving it. */
  const captureActive = useCallback((s: TabsState): TabsState => {
    const ws = wsRef.current;
    if (!ws) return s;
    try {
      const t = activeTab(s);
      return patchTab(s, t.id, {
        doc: stripTradeLinesFromDoc(ws.getState()), // trade lines are live-only, never persisted
        layoutId: ws.layout?.id || t.layoutId,
        symbol: stripPrefix(ws.active?.symbol || t.symbol),
        timeframe: ws.active?.timeframe || t.timeframe,
      });
    } catch { return s; }
  }, []);

  /** Show a tab: restore its captured document, else set layout + market. */
  const showTab = useCallback((tab: ChartTab) => {
    const ws = wsRef.current;
    setState({ activeSymbol: tab.symbol, activeTimeframe: tab.timeframe });
    if (!ws) return;
    try {
      if (tab.doc) ws.applyState(tab.doc);
      else {
        ws.setLayout(tab.layoutId);
        ws.chart?.setMarket?.({ symbol: tab.symbol, timeframe: tab.timeframe })?.catch?.(() => {});
      }
    } catch { /* Vela refused the document: fall back to layout + market */
      try { ws.setLayout(tab.layoutId); ws.chart?.setMarket?.({ symbol: tab.symbol, timeframe: tab.timeframe }); } catch { /* keep current */ }
    }
    reflectActive(tab.symbol, tab.timeframe);
    readGridRef.current();
    // a restored tab document may predate session lines: re-apply the toggle
    queueMicrotask(() => { applySessionLines(sessionLinesRef.current); syncTradeLines(); }); // restored doc: purge phantom trade lines
  }, [reflectActive, applySessionLines]);

  const onActivate = useCallback((id: string) => {
    const s = tabsRef.current;
    if (id === s.activeId) return;
    const captured = captureActive(s);
    const next = activateTab(captured, id);
    setTabs(next);
    showTab(activeTab(next));
  }, [captureActive, showTab]);

  const onAdd = useCallback((symbol: string) => {
    const s = captureActive(tabsRef.current);
    const cur = activeTab(s);
    const tab = newTab(symbol, cur.timeframe, '1');
    setTabs(addTab(s, tab));
    showTab(tab);
  }, [captureActive, showTab]);

  /** Watchlist double-click: open the pair in a NEW tab. Deliberately no
   *  captureActive here — the two single clicks before the double-click
   *  already switched the live chart to this symbol, so capturing would
   *  rename the previous tab to it and store this symbol's document there.
   *  The previous tab stays exactly as it was (see openPairTab). */
  const onOpenPair = useCallback((symbol: unknown) => {
    const opened = openPairTab(tabsRef.current, symbol, getState().activeTimeframe);
    if (!opened) {
      if (normalizePairSymbol(symbol)) toast('Chart tab limit reached — close a tab first', 'bad');
      return false;
    }
    setTabs(opened.state);
    tabsRef.current = opened.state;
    showTab(opened.tab);
    return true;
  }, [showTab]);

  const onClose = useCallback((id: string) => {
    const s = tabsRef.current;
    if (s.tabs.length <= 1) return;
    const wasActive = id === s.activeId;
    const next = closeTab(s, id);
    setTabs(next);
    if (wasActive) showTab(activeTab(next));
  }, [showTab]);

  const onMove = useCallback((id: string, to: number) => setTabs((s) => moveTab(s, id, to)), []);

  const onLayout = useCallback((id: string) => {
    const ws = wsRef.current;
    try { ws?.setLayout(id); } catch { toast('That layout is not available', 'bad'); return; }
    setTabs((s) => patchTab(s, s.activeId, { layoutId: id }));
    readGridRef.current();
  }, []);

  const onLinks = useCallback((next: LinkState) => {
    linksTouched.current = true;
    setLinks(next);
    const ws = wsRef.current;
    if (!ws?.sync) return;
    for (const [kind, on] of Object.entries(linkSyncKinds(next))) {
      try { ws.sync.set(kind, on ? true : false); } catch { /* older Vela */ }
    }
  }, []);

  useEffect(() => {
    if (!host.current) return;
    checkPineWorker();
    registerCustomLayouts();
    // Boot plan: saved tabs (main panel) are authoritative; otherwise construct
    // EXACTLY as before tabs (layout prop or false + store symbol/timeframe,
    // persist restores Boss's document) and seed tab 1 from the restored
    // workspace. The grid4 panel always takes the pre-tabs path.
    const plan = workspaceBootPlan({
      layout, savedTabs: boot.savedTabs,
      storeSymbol: getState().activeSymbol, storeTimeframe: getState().activeTimeframe,
    });
    const ws = new VelaWorkspace(host.current, {
      layout: plan.layout,
      symbol: plan.symbol,
      timeframe: plan.timeframe,
      live: true,
      theme: getState().theme,
      providers: { mt5: () => createEngineProvider(() => getState().activeAccount) },
      engines: { pine: pineEngine } as any,
      persist: VELA_PERSIST_KEY,
      // Guarded storage: an older window's debounced save cannot replace
      // drawings a newer window saved (see lib/persistGuard).
      storage: guard.velaStorage(),
      // All tools exposed, TradingView-grouped (incl. our tt.* tools, which the
      // default toolbar buttons did not list).
      drawings: { groups: TOOL_GROUPS },
      // Link sync only when saved tabs AND saved link toggles drive this
      // panel; otherwise omit it so construction cannot override the sync
      // links in the persisted document.
      ...(plan.useSavedTab && boot.savedLinks ? {
        sync: Object.fromEntries(
          Object.entries(linkSyncKinds(boot.savedLinks))
            .map(([k, on]) => [k, on ? true : false])),
      } : {}),
    } as any);
    wsRef.current = ws;
    attachWorkspace(ws);
    // Favourites restore + star sync; corner attribution mark off (Boss) with
    // equivalent visible Vela credit rendered by us below the chart (licence).
    const wireCell = (chart: any) => {
      try { chart?.drawings?.setFavorites?.(favsRef.current); } catch { /* older Vela */ }
      try { chart?.renderer?.set?.('attribution', false); } catch { /* older Vela */ }
      applyCrosshairMode(chart, crosshairModeRef.current);
      try {
        chart?.on?.('drawing:favorites', (e: any) => {
          const list = parseFavourites(JSON.stringify(e?.favorites ?? []));
          if (JSON.stringify(list) !== JSON.stringify(favsRef.current)) applyFavs(list);
        });
      } catch { /* older Vela */ }
    };
    wireCell((ws as any).chart);
    try { for (const c of (ws as any).cells?.() ?? []) wireCell(c.chart); } catch { /* single */ }
    try {
      (ws as any).on?.('cell:created', () => {
        try { for (const c of (ws as any).cells?.() ?? []) wireCell(c.chart); } catch { /* noop */ }
      });
    } catch { /* older Vela */ }
    setWsObj(ws);
    if (tabsEnabled) queueMicrotask(() => { applySessionLines(sessionLinesRef.current); syncTradeLines(); }); // restored doc: purge phantom trade lines
    if (plan.useSavedTab) {
      const start = activeTab(tabsRef.current);
      if (start.doc) { try { (ws as any).applyState(start.doc); } catch { /* keep seeded chart */ } }
      // No saved toggles: show the restored document's sync links as-is.
      if (!boot.savedLinks) {
        try { setLinks(linksFromSyncState((ws as any).sync?.state?.())); } catch { /* older Vela */ }
      }
      reflectActive(start.symbol, start.timeframe);
    } else if (plan.seedFromRestored) {
      const seeded = seedTabsFromWorkspace(
        { layoutId: (ws as any).layout?.id, symbol: (ws as any).active?.symbol,
          timeframe: (ws as any).active?.timeframe },
        plan.symbol, plan.timeframe);
      setTabs(seeded);
      tabsRef.current = seeded;
      // Apply saved link toggles now that the restored doc is untouched.
      // First boot (no LINKS_KEY): apply nothing — all-false defaults would
      // turn off Boss's persisted sync — and seed the toggles from it.
      if (boot.savedLinks) {
        for (const [kind, on] of Object.entries(linkSyncKinds(boot.savedLinks))) {
          try { (ws as any).sync?.set(kind, on ? true : false); } catch { /* older Vela */ }
        }
      } else {
        try { setLinks(linksFromSyncState((ws as any).sync?.state?.())); } catch { /* older Vela */ }
      }
      reflectActive(activeTab(seeded).symbol, activeTab(seeded).timeframe);
    }
    (ws as any).chart?.ready?.().then(() => syncTradeLines())
      .catch((e: unknown) => toast(`Position lines could not be drawn on the chart (${e instanceof Error ? e.message : 'chart not ready'}) — entry/SL/TP lines may be missing; positions themselves are in the Positions panel.`, 'bad'));
    const ro = new ResizeObserver(() => (ws as any).chart?.resize?.());
    ro.observe(host.current);
    const onTheme = (e: Event) => { try { (ws as any).setTheme((e as CustomEvent).detail); } catch { /* older Vela */ } };
    window.addEventListener('tt-theme', onTheme);

    // Watchlist/ticket symbol changes land on the chart directly; the active
    // tab label must follow even in single-chart layout (readGrid is multi-only).
    try { (ws as any).chart?.on?.('market:changed', (e: any) => reflectActive(e?.symbol, e?.timeframe)); } catch { /* older Vela */ }

    // --- grid trade controls follow the active cell -------------------------------------------
    const offs: Array<() => void> = [];
    let cellRo: ResizeObserver | null = null;
    let observedHost: Element | null = null;
    const seenCharts = new WeakSet<object>();
    const readGrid = () => {
      if (!multiRef.current || !wrap.current) { setGrid(null); return; }
      try {
        const cells = (ws as any).cells() as any[];
        for (const c of cells) {
          if (c.chart && !seenCharts.has(c.chart)) {
            seenCharts.add(c.chart);
            c.chart.on?.('market:changed', (e: any) => {
              readGrid();
              if ((ws as any).active?.id === c.id) reflectActive(e?.symbol, e?.timeframe);
            });
          }
        }
        const target = gridTradeTarget(cells.map((c) => ({ id: c.id, symbol: c.symbol })), (ws as any).active?.id);
        const cell = target && cells.find((c) => c.id === target.cellId);
        const rect = cell?.host && overlayRect(cell.host.getBoundingClientRect(), wrap.current.getBoundingClientRect());
        if ((cell?.host ?? null) !== observedHost) {
          cellRo?.disconnect(); cellRo = null; observedHost = cell?.host ?? null;
          if (observedHost && typeof ResizeObserver !== 'undefined') { cellRo = new ResizeObserver(readGrid); cellRo.observe(observedHost); }
        }
        const next: GridTrade | null = target && rect ? { ...target, rect } : null;
        setGrid((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      } catch { setGrid(null); } // unknown grid state: no controls, never the wrong cell's
    };
    readGridRef.current = readGrid;
    readGrid();
    for (const ev of ['cell:active', 'layout:changed', 'cell:maximized', 'cell:created', 'cell:destroyed'] as const) {
      try {
        offs.push((ws as any).on(ev, () => {
          readGrid();
          if (ev === 'cell:active') reflectActive();
          if (ev === 'layout:changed' && tabsEnabled) {
            const id = (ws as any).layout?.id;
            if (id) setTabs((s) => (activeTab(s).layoutId === id ? s : patchTab(s, s.activeId, { layoutId: id })));
          }
        }));
      } catch { /* older Vela: initial read only */ }
    }
    (ws as any).chart?.ready?.().then(readGrid)
      .catch(() => { /* grid controls stay hidden until readGrid succeeds on resize/click; no wrong-cell controls */ readGrid(); });
    window.addEventListener('resize', readGrid);
    wrap.current?.addEventListener('pointerup', readGrid);
    return () => {
      setWsObj(null); setGrid(null); wsRef.current = null;
      window.removeEventListener('tt-theme', onTheme);
      window.removeEventListener('resize', readGrid);
      wrap.current?.removeEventListener('pointerup', readGrid);
      offs.forEach((f) => { try { f(); } catch { /* gone */ } });
      cellRo?.disconnect(); ro.disconnect(); detachWorkspace(); ws.destroy();
    };
    // workspace is created once; tabs/layout/links drive it afterwards
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Warn as soon as another window saves newer drawings/tabs, before Boss
  // draws here into a document this older window can no longer persist.
  // Main panel only, so one window warns once (the guard also dedupes).
  useEffect(() => {
    if (!tabsEnabled) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === TABS_KEY || e.key === VELA_PERSIST_KEY) guard.noteExternal(e.key, e.newValue);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [tabsEnabled, guard]);

  // layout switched 1 <-> grid: overlay geometry must be re-read
  useEffect(() => { readGridRef.current(); }, [multi]);

  // Watchlist double-click opens a new pair tab (main panel only; the grid4
  // panel has no tabs). preventDefault signals "handled" so the watchlist
  // does not also queue it. On mount, drain a request queued while no chart
  // panel existed — declared after the workspace effect so wsRef is ready.
  useEffect(() => {
    if (!tabsEnabled) return;
    const onPair = (e: Event) => {
      const symbol = (e as CustomEvent).detail?.symbol;
      if (normalizePairSymbol(symbol)) { e.preventDefault(); onOpenPair(symbol); }
    };
    window.addEventListener(PAIR_TAB_EVENT, onPair);
    const queued = pairTabQueue.take();
    if (queued) onOpenPair(queued);
    return () => window.removeEventListener(PAIR_TAB_EVENT, onPair);
  }, [tabsEnabled, onOpenPair]);

  const chart = (
    <div className="chart-wrap" ref={wrap} onContextMenu={(e) => { e.preventDefault(); const sel = (wsRef.current as any)?.chart?.drawings?.selected?.() ?? []; window.dispatchEvent(new CustomEvent('tt:open-alert', { detail: { kind: sel.length ? 'drawing' : 'builder' } })); }} title="Right-click: add alert (on selected drawing if any)">
      <div ref={host} className="chart-host" />
      <ScreenshotMenu ws={wsObj} wrap={wrap} />
      <TradeLinesToggle />
      <ChartPositionChips />
      {barsChip && (
        <div className={`chart-bars-chip ${barsChip.kind}`} role="status">
          <span>{barsChip.text}</span>
          <button onClick={() => reseedChart('manual retry')}>Retry</button>
        </div>
      )}
      {!tabsEnabled && favs.length > 0 && (
        <div className="fav-tools" aria-label="Favourite drawing tools">
          <span className="fav-star" aria-hidden>★</span>
          {favs.map((t, i) => (
            <span key={t} className="fav-tool" draggable
              onDragStart={(e) => e.dataTransfer.setData('text/plain', t)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); applyFavs(moveFavourite(favs, e.dataTransfer.getData('text/plain'), i)); }}>
              <button title={toolLabel(t)} onClick={() => {
                try { (wsRef.current as any)?.chart?.drawings?.setTool?.(t); } catch { /* noop */ }
              }} aria-label={toolLabel(t)}><span aria-hidden>{toolIcon(t)}</span></button>
              <button className="fav-x" title={`Remove ${toolLabel(t)} from favourites`}
                onClick={() => applyFavs(toggleFavourite(favs, t))}>×</button>
            </span>
          ))}
        </div>
      )}
      <a className="vela-credit" href="https://velacharts.dev" target="_blank" rel="noreferrer"
        title="Charts by Vela">Vela™</a>
      {!multi && <OneClickStrip />}
      {!multi && <ClickPlace ws={wsObj} wrap={wrap} />}
      {multi && grid && (
        <div className="grid-trade-overlay" ref={overlay}
          style={{ left: grid.rect.left, top: grid.rect.top, width: grid.rect.width, height: grid.rect.height }}>
          <OneClickStrip symbol={grid.symbol} />
          <ClickPlace ws={wsObj} wrap={overlay} symbol={grid.symbol} cellId={grid.cellId} />
        </div>
      )}
    </div>
  );
  // grid4 (Charts workspace): pre-tabs shape exactly — no tab bar, no wrapper.
  if (!tabsEnabled) return chart;
  return (
    <div className="chart-col" ref={colRef}>
      <ChartTabsBar tabs={tabs} layoutId={layoutId} links={links}
        onActivate={onActivate} onClose={onClose} onAdd={onAdd} onMove={onMove}
        onLayout={onLayout} onLinks={onLinks} favs={favs} onFavs={applyFavs}
        crosshairMode={crosshairMode} onCrosshairMode={onCrosshairMode}
        fullscreen={fullscreen} onFullscreen={toggleFullscreen}
        onChartSettings={openChartSettings} onPine={openPine} onCustomTf={applyCustomTf}
        sessionLines={sessionLines} onSessionLines={toggleSessionLines}
        onFavArm={(t) => { try { (wsRef.current as any)?.chart?.drawings?.setTool?.(t); } catch { /* noop */ } }} />
      {chart}
    </div>
  );
}

/** Close from chart (Boss 2026-12-24): position chips on the chart, confirm first. */
export function ChartPositionChips() {
  const acc = useApp((st) => st.activeAccount);
  const sym = useApp((st) => st.activeSymbol);
  const list = useApp((st) => st.positions[st.activeAccount] || EMPTY);
  const mine = list.filter((p: any) => p.symbol === sym);
  if (!mine.length) return null;
  return (
    <div className="chart-pos-chips" aria-label="Open positions on this chart">
      {mine.map((p: any) => (
        <span key={p.ticket} className="chart-pos-chip">
          Open · {p.side === 'buy' ? 'Buy' : 'Sell'} {p.volume} · {p.profit >= 0 ? '+' : ''}{Number(p.profit).toFixed(2)}
          <button type="button" aria-label={`Close ${p.symbol} position`} title="Close position"
            onClick={async () => {
              if (!confirm(`Close ${p.side} ${p.volume} ${p.symbol} at market?`)) return;
              try { const r: any = await contract.closePosition(acc, p.ticket);
                if (r?.ok === false) throw new Error(r.message || 'refused');
                toast(`Closed ${p.symbol}`, 'good');
              } catch (e: any) { toast(`Close failed: ${e.message}`, 'bad'); }
            }}>✕</button>
        </span>
      ))}
    </div>
  );
}

/** Show/hide open-position + preparing trade lines (Boss 2026-12-24). */
export function TradeLinesToggle() {
  const [on, setOn] = useState(showTradeLines());
  return <button type="button" className="trade-lines-toggle" aria-pressed={on}
    title={on ? 'Hide open-position / preparing lines' : 'Show open-position / preparing lines'}
    onClick={() => { const v = !on; setOn(v); setShowTradeLines(v); }}>{on ? 'Lines on' : 'Lines off'}</button>;
}
