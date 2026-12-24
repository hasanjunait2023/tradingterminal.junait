// Cursor (crosshair) modes, TradingView Advanced Charts style: full cross,
// horizontal line only, or vertical line only. Vela draws the crosshair; its
// documented runtime feature `crosshairOverride` hides one line (and its axis
// tag) via `{ horizontal: false }` / `{ vertical: false }`, and `null`
// restores the configured crosshair. The override is runtime-only in Vela
// (never in getConfig()), so the chosen mode is persisted here and re-applied
// to every cell on boot / cell creation. No React state per tick: the mode
// changes only when Boss picks it in the Layout menu.

export type CrosshairMode = 'cross' | 'horizontal' | 'vertical';

export const CROSSHAIR_MODE_KEY = 'tt.crosshairMode.v1';
export const CROSSHAIR_MODE_EVENT = 'tt-crosshair-mode';

export const CROSSHAIR_MODES: ReadonlyArray<{
  mode: CrosshairMode; label: string; title: string;
}> = [
  { mode: 'cross', label: 'Cross', title: 'Crosshair: horizontal and vertical lines' },
  { mode: 'horizontal', label: 'Horizontal', title: 'Cursor: horizontal line only (price), no vertical line' },
  { mode: 'vertical', label: 'Vertical', title: 'Cursor: vertical line only (time), no horizontal line' },
];

/** Stored/foreign value -> a real mode. Anything unknown is the full cross. */
export function parseCrosshairMode(raw: unknown): CrosshairMode {
  if (raw === 'horizontal' || raw === 'h') return 'horizontal';
  if (raw === 'vertical' || raw === 'v') return 'vertical';
  return 'cross'; // 'cross', 'both', null, garbage
}

/** Vela `crosshairOverride` for a mode; fresh object each call (callers may mutate). */
export function crosshairOverride(
  mode: CrosshairMode,
): { horizontal: false } | { vertical: false } | null {
  if (mode === 'horizontal') return { vertical: false };
  if (mode === 'vertical') return { horizontal: false };
  return null;
}

interface CrosshairChartLike {
  renderer?: { set?: (patch: { crosshairOverride: ReturnType<typeof crosshairOverride> }) => unknown };
}

/** Apply a mode to one chart cell. False when the renderer has no such seam
 *  (older Vela) — the full cross simply stays, never a half-applied mode. */
export function applyCrosshairMode(chart: CrosshairChartLike | null | undefined, mode: CrosshairMode): boolean {
  const set = chart?.renderer?.set;
  if (typeof set !== 'function') return false;
  try {
    set.call(chart!.renderer, { crosshairOverride: crosshairOverride(mode) });
    return true;
  } catch {
    return false;
  }
}
