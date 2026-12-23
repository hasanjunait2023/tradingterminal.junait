// Pure logic for symbol tabs + TradingView-style layout picker + link toggles.
// Vela provides the grid/sync engine (setLayout, ws.sync, getState/applyState);
// this module only decides tab state, preset geometry and link mapping.

export interface ChartTab {
  id: string;
  symbol: string;
  timeframe: string;
  layoutId: string;
  /** Vela workspace state document for this tab (own cells/drawings), when captured. */
  doc?: unknown;
}

export interface TabsState { tabs: ChartTab[]; activeId: string }

let seq = 0;
export function newTab(symbol: string, timeframe: string, layoutId = '1'): ChartTab {
  return { id: `tab-${Date.now().toString(36)}-${++seq}`, symbol, timeframe, layoutId };
}

export function initialTabs(symbol: string, timeframe: string, layoutId = '1'): TabsState {
  const t = newTab(symbol, timeframe, layoutId);
  return { tabs: [t], activeId: t.id };
}

/** Add a tab and make it active. Same symbol may open twice (different TF/layout). */
export function addTab(s: TabsState, tab: ChartTab): TabsState {
  return { tabs: [...s.tabs, tab], activeId: tab.id };
}

/** Close a tab; never leaves zero tabs. Closing the active tab activates its neighbour. */
export function closeTab(s: TabsState, id: string): TabsState {
  if (s.tabs.length <= 1) return s;
  const i = s.tabs.findIndex((t) => t.id === id);
  if (i < 0) return s;
  const tabs = s.tabs.filter((t) => t.id !== id);
  const activeId = s.activeId === id ? tabs[Math.min(i, tabs.length - 1)].id : s.activeId;
  return { tabs, activeId };
}

export function activateTab(s: TabsState, id: string): TabsState {
  return s.tabs.some((t) => t.id === id) ? { ...s, activeId: id } : s;
}

/** Move tab `id` to index `to` (drag reorder), clamped. */
export function moveTab(s: TabsState, id: string, to: number): TabsState {
  const from = s.tabs.findIndex((t) => t.id === id);
  if (from < 0) return s;
  const tabs = [...s.tabs];
  const [t] = tabs.splice(from, 1);
  tabs.splice(Math.max(0, Math.min(to, tabs.length)), 0, t);
  return { ...s, tabs };
}

/** Patch one tab (symbol/timeframe/layout/doc capture). */
export function patchTab(s: TabsState, id: string, patch: Partial<ChartTab>): TabsState {
  return { ...s, tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch, id: t.id } : t)) };
}

export function activeTab(s: TabsState): ChartTab {
  return s.tabs.find((t) => t.id === s.activeId) ?? s.tabs[0];
}

// ----- panel scoping + first-boot seeding -------------------------------------
// Tabs live ONLY on the main chart panel (no layout prop). The Charts workspace
// mounts a second ChartPanel with layout="4"; it must behave exactly as it did
// before tabs existed and must never read/write the main panel's tab state.
export function tabsEnabledForLayout(layout: false | string | undefined): boolean {
  return !layout;
}

export interface WorkspaceBootPlan {
  /** Layout passed to the VelaWorkspace constructor (false = let Vela restore). */
  layout: false | string;
  symbol: string;
  timeframe: string;
  /** Saved tabs exist: the active tab (and its doc) is authoritative. */
  useSavedTab: boolean;
  /** No saved tabs: construct exactly as pre-tabs, then seed tab 1 from the
   *  restored workspace — never force layout/symbol over Boss's saved doc. */
  seedFromRestored: boolean;
}

export function workspaceBootPlan(args: {
  layout: false | string | undefined;
  savedTabs: TabsState | null;
  storeSymbol: string;
  storeTimeframe: string;
}): WorkspaceBootPlan {
  const { layout, savedTabs, storeSymbol, storeTimeframe } = args;
  if (tabsEnabledForLayout(layout) && savedTabs) {
    const t = activeTab(savedTabs);
    return { layout: t.layoutId, symbol: t.symbol, timeframe: t.timeframe,
      useSavedTab: true, seedFromRestored: false };
  }
  return { layout: layout || false, symbol: storeSymbol, timeframe: storeTimeframe,
    useSavedTab: false, seedFromRestored: tabsEnabledForLayout(layout) };
}

const stripPrefix = (s: string) => (s.includes(':') ? s.split(':').pop()! : s);

/** First tab seeded FROM the restored Vela workspace (its layout + active cell),
 *  falling back to the store symbol/timeframe only for fields Vela didn't give. */
export function seedTabsFromWorkspace(
  restored: { layoutId?: string | null; symbol?: string | null; timeframe?: string | null } | null | undefined,
  fallbackSymbol: string,
  fallbackTimeframe: string,
): TabsState {
  const symbol = restored?.symbol ? stripPrefix(restored.symbol) : fallbackSymbol;
  const timeframe = restored?.timeframe || fallbackTimeframe;
  const layoutId = restored?.layoutId || '1';
  return initialTabs(symbol, timeframe, layoutId);
}

// ----- persistence (localStorage shape, sanitized on load) --------------------
const MAX_DOC_BYTES = 1_500_000;

/** Serialize, reporting tabs whose captured doc was too large to keep. */
export function serializeTabsWithReport(s: TabsState): { json: string; droppedDocTabIds: string[] } {
  const droppedDocTabIds: string[] = [];
  const tabs = s.tabs.map((t) => {
    if (t.doc === undefined) return t;
    try {
      if (JSON.stringify(t.doc).length > MAX_DOC_BYTES) { droppedDocTabIds.push(t.id); return { ...t, doc: undefined }; }
    } catch { droppedDocTabIds.push(t.id); return { ...t, doc: undefined }; }
    return t;
  });
  return { json: JSON.stringify({ tabs, activeId: s.activeId }), droppedDocTabIds };
}

export function serializeTabs(s: TabsState): string {
  return serializeTabsWithReport(s).json;
}

/** Saved tabs, or null when none/corrupt — the first-boot signal. */
export function parseTabsOrNull(raw: string | null): TabsState | null {
  try {
    const v = JSON.parse(raw || '');
    if (!v || !Array.isArray(v.tabs) || !v.tabs.length) return null;
    const tabs: ChartTab[] = v.tabs
      .filter((t: any) => t && typeof t.id === 'string' && typeof t.symbol === 'string' && t.symbol)
      .slice(0, 40)
      .map((t: any) => ({
        id: t.id, symbol: t.symbol,
        timeframe: typeof t.timeframe === 'string' && t.timeframe ? t.timeframe : '15',
        layoutId: typeof t.layoutId === 'string' && t.layoutId ? t.layoutId : '1',
        ...(t.doc && typeof t.doc === 'object' ? { doc: t.doc } : {}),
      }));
    if (!tabs.length) return null;
    const activeId = tabs.some((t) => t.id === v.activeId) ? v.activeId : tabs[0].id;
    return { tabs, activeId };
  } catch { return null; }
}

export function parseTabs(raw: string | null, fallback: TabsState): TabsState {
  return parseTabsOrNull(raw) ?? fallback;
}

// ----- layout presets (TradingView rows) ---------------------------------------
// Built-in Vela ids: 1, 2h, 2v, 4, 8. Uniform grids use Vela's dynamic g<rows>x<cols>
// (max 4x4 = 16). Asymmetric TV shapes are registered by ChartPanel via registerLayout.
export interface LayoutPreset { id: string; cells: number; label: string }
export interface LayoutRow { count: number; presets: LayoutPreset[] }

export const LAYOUT_ROWS: LayoutRow[] = [
  { count: 1, presets: [{ id: '1', cells: 1, label: '1 chart' }] },
  { count: 2, presets: [
    { id: '2h', cells: 2, label: '2 side by side' },
    { id: '2v', cells: 2, label: '2 stacked' },
  ] },
  { count: 3, presets: [
    { id: 'tt3', cells: 3, label: '3: main + 2 stacked' },
    { id: 'g1x3', cells: 3, label: '3 side by side' },
    { id: 'g3x1', cells: 3, label: '3 stacked' },
  ] },
  { count: 4, presets: [
    { id: '4', cells: 4, label: '4 grid' },
    { id: 'g1x4', cells: 4, label: '4 side by side' },
    { id: 'g4x1', cells: 4, label: '4 stacked' },
  ] },
  { count: 5, presets: [{ id: 'tt5', cells: 5, label: '5: main + 4' }] },
  { count: 6, presets: [
    { id: 'g2x3', cells: 6, label: '6 grid (3 × 2)' },
    { id: 'g3x2', cells: 6, label: '6 grid (2 × 3)' },
  ] },
  { count: 7, presets: [{ id: 'tt7', cells: 7, label: '7: main + 6' }] },
  { count: 8, presets: [
    { id: '8', cells: 8, label: '8 grid (4 × 2)' },
    { id: 'g4x2', cells: 8, label: '8 grid (2 × 4)' },
  ] },
  { count: 9, presets: [{ id: 'g3x3', cells: 9, label: '9 grid' }] },
  { count: 10, presets: [{ id: 'tt10', cells: 10, label: '10: main + 9' }] },
  { count: 12, presets: [
    { id: 'g3x4', cells: 12, label: '12 grid (4 × 3)' },
    { id: 'g4x3', cells: 12, label: '12 grid (3 × 4)' },
  ] },
  { count: 14, presets: [{ id: 'tt14', cells: 14, label: '14: main + 13' }] },
  { count: 16, presets: [{ id: 'g4x4', cells: 16, label: '16 grid' }] },
];

export const ALL_PRESETS: LayoutPreset[] = LAYOUT_ROWS.flatMap((r) => r.presets);
export function presetCells(id: string): number {
  return ALL_PRESETS.find((p) => p.id === id)?.cells ?? 1;
}

/** Asymmetric presets to register with Vela (grid-template-areas shapes). */
export const CUSTOM_LAYOUTS = [
  { id: 'tt3', label: '3: main + 2 stacked', cols: [2, 1], rows: [1, 1],
    areas: ['main a', 'main b'], cells: ['main', 'a', 'b'] },
  { id: 'tt5', label: '5: main + 4', cols: [2, 1, 1], rows: [1, 1],
    areas: ['main a b', 'main c d'], cells: ['main', 'a', 'b', 'c', 'd'] },
  { id: 'tt7', label: '7: main + 6', cols: [2, 1, 1], rows: [1, 1, 1],
    areas: ['main a b', 'main c d', 'e e f'], cells: ['main', 'a', 'b', 'c', 'd', 'e', 'f'] },
  { id: 'tt10', label: '10: main + 9', cols: [2, 1, 1, 1], rows: [1, 1, 1],
    areas: ['main a b c', 'main d e f', 'g g h i'],
    cells: ['main', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] },
  { id: 'tt14', label: '14: main + 13', cols: [2, 1, 1, 1, 1], rows: [1, 1, 1],
    areas: ['main a b c d', 'main e f g h', 'i j k l m'],
    cells: ['main', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm'] },
] as const;

// ----- link charts toggles ------------------------------------------------------
// TradingView rows mapped to Vela sync kinds. Vela kinds: viewport, symbol,
// timeframe, crosshair, drawings, style. TV "Time" (time-axis) and "Date range"
// (visible range) are one Vela kind (viewport) — Date range drives it, Time is
// shown disabled with an honest tooltip instead of faking a second switch.
export interface LinkState { symbol: boolean; timeframe: boolean; crosshair: boolean; dateRange: boolean }
export const DEFAULT_LINKS: LinkState = { symbol: false, timeframe: false, crosshair: false, dateRange: false };

export type VelaSyncKind = 'symbol' | 'timeframe' | 'crosshair' | 'viewport';
export function linkSyncKinds(l: LinkState): Record<VelaSyncKind, boolean> {
  return { symbol: l.symbol, timeframe: l.timeframe, crosshair: l.crosshair, viewport: l.dateRange };
}

export function parseLinks(raw: string | null): LinkState {
  try {
    const v = JSON.parse(raw || '');
    return {
      symbol: !!v?.symbol, timeframe: !!v?.timeframe,
      crosshair: !!v?.crosshair, dateRange: !!v?.dateRange,
    };
  } catch { return { ...DEFAULT_LINKS }; }
}

/** Saved link toggles, or null when Boss never saved any. Null must NOT be
 *  applied to the workspace: parseLinks(null) is all-false, and pushing that
 *  through ws.sync.set on first boot would turn off the sync links in his
 *  persisted Vela document. */
export function parseLinksOrNull(raw: string | null): LinkState | null {
  return raw === null ? null : parseLinks(raw);
}

/** Toggle state reflecting the workspace's restored sync links (a Vela
 *  SyncSetting is true or a cell-group record when on, false/undefined off). */
export function linksFromSyncState(
  state: Partial<Record<VelaSyncKind, unknown>> | null | undefined,
): LinkState {
  return {
    symbol: !!state?.symbol, timeframe: !!state?.timeframe,
    crosshair: !!state?.crosshair, dateRange: !!state?.viewport,
  };
}

// ----- open a pair in a NEW tab (watchlist double-click) -----------------------
// A double-click is preceded by two single clicks, and the first one already
// switched the live chart to the new symbol. So opening the pair tab must NOT
// capture the workspace into the previously active tab (captureActive would
// rename that tab to the new symbol and store the new symbol's document in
// it, destroying the pair Boss was looking at). The old tab keeps its own
// symbol/timeframe/doc untouched; only a fresh tab is appended and activated.
export const MAX_TABS = 40;
export const PAIR_TAB_EVENT = 'tt:open-pair-tab';

/** A symbol safe to open as a tab, or null for anything else. Broker symbols
 *  are short alphanumerics (XAUUSD, US30, BTCUSDm); suffix dots/dashes kept. */
export function normalizePairSymbol(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim(); // case preserved: broker suffixes (XAUUSDm) are case-sensitive
  return /^[A-Za-z0-9][A-Za-z0-9._-]{1,19}$/.test(s) ? s : null;
}

/** Append a fresh single-chart tab for `symbol` at the current timeframe and
 *  activate it, leaving every existing tab exactly as it was. Same symbol may
 *  open twice (different context), matching addTab. Null when the symbol is
 *  invalid or the tab cap is reached (parseTabsOrNull also truncates at 40,
 *  so a 41st tab would silently vanish on restart). */
export function openPairTab(
  s: TabsState, symbol: unknown, timeframe: string,
): { state: TabsState; tab: ChartTab } | null {
  const sym = normalizePairSymbol(symbol);
  if (!sym || s.tabs.length >= MAX_TABS) return null;
  const tab = newTab(sym, timeframe || activeTab(s).timeframe, '1');
  return { state: addTab(s, tab), tab };
}

/** One pending pair-tab request for when no main chart panel is mounted yet
 *  (e.g. double-click in the Market workspace, whose chart is the tab-less
 *  grid): the watchlist queues it, opens the Chart panel, and that panel
 *  drains the queue on mount. Requests expire so a stale one can never pop
 *  a tab open much later in the session. */
export class PairTabQueue {
  private pending: { symbol: string; at: number } | null = null;
  private ttlMs: number;
  constructor(ttlMs = 10_000) { this.ttlMs = ttlMs; }
  push(symbol: unknown, now = Date.now()): boolean {
    const sym = normalizePairSymbol(symbol);
    if (!sym) return false;
    this.pending = { symbol: sym, at: now };
    return true;
  }
  take(now = Date.now()): string | null {
    const p = this.pending;
    this.pending = null;
    return p && now - p.at <= this.ttlMs ? p.symbol : null;
  }
}
export const pairTabQueue = new PairTabQueue();
