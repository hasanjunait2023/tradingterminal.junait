// Bottom panel (Positions / Journal / Strategy tester) collapse state: pure logic, unit-tested.
// Boss's order 2026-12-22: minimize this section whenever he wants; while minimized a slim bar
// keeps open risk visible (positions count, floating P/L, equity).

export interface BottomPanelState {
  collapsed: boolean;
  /** expanded height in px, remembered across restart and drag-resize */
  height: number;
  /** active tab (dockview panel id) inside the bottom group */
  tab: string;
}

export const BOTTOM_PANEL_IDS = ['positions', 'journal', 'backtest', 'prop', 'copier', 'tiles'] as const;
export const BOTTOM_DEFAULT: BottomPanelState = { collapsed: false, height: 220, tab: 'positions' };
/** group height while collapsed: just the dockview tab bar */
export const BOTTOM_COLLAPSED_HEIGHT = 38;
export const BOTTOM_MIN_HEIGHT = 120;
export const BOTTOM_MAX_HEIGHT = 900;

export function clampBottomHeight(h: number): number {
  if (!Number.isFinite(h)) return BOTTOM_DEFAULT.height;
  return Math.min(BOTTOM_MAX_HEIGHT, Math.max(BOTTOM_MIN_HEIGHT, Math.round(h)));
}

export function parseBottomPanel(raw: string | null | undefined): BottomPanelState {
  if (!raw) return { ...BOTTOM_DEFAULT };
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object') return { ...BOTTOM_DEFAULT };
    return {
      collapsed: o.collapsed === true,
      height: clampBottomHeight(Number(o.height)),
      tab: (BOTTOM_PANEL_IDS as readonly string[]).includes(o.tab) ? o.tab : BOTTOM_DEFAULT.tab,
    };
  } catch {
    return { ...BOTTOM_DEFAULT };
  }
}

export function serializeBottomPanel(s: BottomPanelState): string {
  return JSON.stringify({ collapsed: s.collapsed, height: clampBottomHeight(s.height), tab: s.tab });
}

/** Toggle collapse. When collapsing, remember the live height so expand returns to it exactly. */
export function toggleBottomPanel(s: BottomPanelState, liveHeight?: number): BottomPanelState {
  if (!s.collapsed && liveHeight !== undefined && liveHeight > BOTTOM_COLLAPSED_HEIGHT + 20) {
    return { ...s, collapsed: true, height: clampBottomHeight(liveHeight) };
  }
  return { ...s, collapsed: !s.collapsed };
}

/**
 * Tiles tab migration for layouts saved before the tab existed (2026-12-24):
 * returns the panel id whose group the Tiles tab should join — the bottom
 * group (positions), else the quant workspace's strategy tester — or null
 * when tiles is already present (never duplicate) or neither anchor exists.
 */
export function tilesMigrationRef(panelIds: readonly string[]): string | null {
  if (panelIds.includes('tiles')) return null;
  if (panelIds.includes('positions')) return 'positions';
  if (panelIds.includes('backtest')) return 'backtest';
  return null;
}

/** Target group height for a state. */
export function bottomTargetHeight(s: BottomPanelState): number {
  return s.collapsed ? BOTTOM_COLLAPSED_HEIGHT : clampBottomHeight(s.height);
}

export interface BottomSummary { count: number; floating: number; equity: number | null }

export function summarizeBottom(positions: readonly { profit: number }[], equity: number | null | undefined): BottomSummary {
  let floating = 0;
  for (const p of positions) floating += Number.isFinite(p.profit) ? p.profit : 0;
  return { count: positions.length, floating, equity: equity === undefined || equity === null || !Number.isFinite(equity) ? null : equity };
}

export function fmtSignedMoney(v: number): string {
  const sign = v > 0 ? '+' : v < 0 ? '−' : '';
  return `${sign}${Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtMoney(v: number | null): string {
  return v === null ? '—' : v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
