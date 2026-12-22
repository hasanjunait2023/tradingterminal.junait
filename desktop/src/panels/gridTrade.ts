// Pure rules for trading from a multi-chart grid (UX-05): the one-click strip and
// click-to-place render on the ACTIVE grid cell only and trade that cell's symbol, under the
// exact same arming rules as the single chart (the components are reused unchanged in that
// respect). Anything unknown fails closed — no controls at all — rather than falling back to
// the store's active symbol, which in a grid may belong to a different cell.

export interface GridCellLike { id: string; symbol?: string | null }
export interface GridTradeTarget { cellId: string; symbol: string }

/** A cell's tradable symbol: provider prefix ("MT5:EURUSD") stripped, blank -> null. */
export function cellSymbol(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim();
  const bare = s.includes(':') ? s.split(':').pop()!.trim() : s;
  return bare ? bare : null;
}

/** The one cell that may show trade controls, or null when it cannot be proven which. */
export function gridTradeTarget(cells: readonly GridCellLike[], activeId: string | null | undefined): GridTradeTarget | null {
  if (!activeId) return null;
  const cell = cells.find((c) => c.id === activeId);
  if (!cell) return null;
  const symbol = cellSymbol(cell.symbol);
  return symbol ? { cellId: cell.id, symbol } : null;
}

export interface RectLike { left: number; top: number; width: number; height: number }

/**
 * Where the trade-controls overlay sits: over the active cell, relative to the chart wrap,
 * clamped inside it. Null on degenerate geometry (no overlay rather than a misplaced one).
 */
export function overlayRect(cell: RectLike | null | undefined, wrap: RectLike | null | undefined): RectLike | null {
  if (!cell || !wrap) return null;
  const nums = [cell.left, cell.top, cell.width, cell.height, wrap.left, wrap.top, wrap.width, wrap.height];
  if (!nums.every((n) => Number.isFinite(n))) return null;
  if (cell.width <= 0 || cell.height <= 0 || wrap.width <= 0 || wrap.height <= 0) return null;
  const width = Math.min(cell.width, wrap.width);
  const height = Math.min(cell.height, wrap.height);
  const left = Math.max(0, Math.min(cell.left - wrap.left, wrap.width - width));
  const top = Math.max(0, Math.min(cell.top - wrap.top, wrap.height - height));
  return { left, top, width, height };
}
