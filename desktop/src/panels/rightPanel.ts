// Right panel (Order / Watchlist / Alerts / Calculator / Options) minimize
// state: pure logic, unit-tested. Boss 2026-12-24: minimize the whole right
// panel to a vertical icon rail (TradingView-style) and bring it back on
// demand; the expanded width is remembered exactly.

export interface RightPanelState {
  collapsed: boolean;
  /** expanded width in px, remembered across restart and drag-resize */
  width: number;
}

export const RIGHT_RAIL_WIDTH = 46;
export const RIGHT_MIN_WIDTH = 220;
export const RIGHT_MAX_WIDTH = 720;
export const RIGHT_DEFAULT: RightPanelState = { collapsed: false, width: 280 };
/** Panels that live in the right group in the default workspace, rail order. */
export const RIGHT_PANEL_IDS = ['ticket', 'watchlist', 'alerts', 'calculator', 'options'] as const;

export function clampRightWidth(w: number): number {
  if (!Number.isFinite(w)) return RIGHT_DEFAULT.width;
  return Math.min(RIGHT_MAX_WIDTH, Math.max(RIGHT_MIN_WIDTH, Math.round(w)));
}

export function parseRightPanel(raw: string | null | undefined): RightPanelState {
  if (!raw) return { ...RIGHT_DEFAULT };
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object') return { ...RIGHT_DEFAULT };
    return { collapsed: o.collapsed === true, width: clampRightWidth(Number(o.width)) };
  } catch {
    return { ...RIGHT_DEFAULT };
  }
}

export function serializeRightPanel(s: RightPanelState): string {
  return JSON.stringify({ collapsed: s.collapsed, width: clampRightWidth(s.width) });
}

/** Toggle collapse. When collapsing, remember the live width so expand returns to it. */
export function toggleRightPanel(s: RightPanelState, liveWidth?: number): RightPanelState {
  if (!s.collapsed && liveWidth !== undefined && liveWidth > RIGHT_RAIL_WIDTH + 40) {
    return { collapsed: true, width: clampRightWidth(liveWidth) };
  }
  return { ...s, collapsed: !s.collapsed };
}

export function rightTargetWidth(s: RightPanelState): number {
  return s.collapsed ? RIGHT_RAIL_WIDTH : clampRightWidth(s.width);
}
