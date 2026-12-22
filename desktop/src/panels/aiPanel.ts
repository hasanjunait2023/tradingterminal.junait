// Pure state for the left AI panel (Boss 2026-12-22: AI lives on the LEFT as its own
// panel, like Vela's; the right side is the order panel only). No React, no ticks:
// the shell subscribes to nothing market-related, so opening/closing/resizing the
// panel can never be driven by, or drive, tick traffic.
export interface AiPanelState { open: boolean; width: number }

export const AI_PANEL_MIN = 280;
export const AI_PANEL_MAX = 560;
export const AI_PANEL_DEFAULT: AiPanelState = { open: false, width: 360 };
export const AI_PANEL_KEY = 'tt.aiPanel.v1';

export const clampAiWidth = (w: number): number =>
  Number.isFinite(w) ? Math.min(AI_PANEL_MAX, Math.max(AI_PANEL_MIN, Math.round(w))) : AI_PANEL_DEFAULT.width;

export function parseAiPanel(raw: string | null): AiPanelState {
  if (!raw) return { ...AI_PANEL_DEFAULT };
  try {
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object') return { ...AI_PANEL_DEFAULT };
    return { open: o.open === true, width: clampAiWidth(Number(o.width)) };
  } catch {
    return { ...AI_PANEL_DEFAULT };
  }
}

export const serializeAiPanel = (s: AiPanelState): string =>
  JSON.stringify({ open: s.open, width: clampAiWidth(s.width) });

export const toggleAiPanel = (s: AiPanelState): AiPanelState => ({ ...s, open: !s.open });

/** Drag-resize: width from the pointer's distance from the panel's left edge. */
export const aiWidthFromPointer = (pointerX: number, panelLeft: number): number =>
  clampAiWidth(pointerX - panelLeft);
