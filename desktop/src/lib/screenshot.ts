// Chart screenshot helpers (Boss 2026-12-22): Download PNG / Copy image / Select portion.
// Pure geometry + naming here so tests cover it; DOM capture lives in ScreenshotMenu.
export interface Rect { x: number; y: number; w: number; h: number }

/** Drag corners (any direction) -> normalized rect, clamped to bounds. Null when too small. */
export function dragRect(x0: number, y0: number, x1: number, y1: number,
  boundsW: number, boundsH: number, min = 8): Rect | null {
  const x = Math.max(0, Math.min(x0, x1));
  const y = Math.max(0, Math.min(y0, y1));
  const w = Math.min(boundsW, Math.max(x0, x1)) - x;
  const h = Math.min(boundsH, Math.max(y0, y1)) - y;
  if (w < min || h < min) return null;
  return { x, y, w, h };
}

/** CSS-pixel rect over the chart element -> source-canvas pixels. */
export function scaleRect(r: Rect, cssW: number, cssH: number, srcW: number, srcH: number): Rect {
  const sx = cssW > 0 ? srcW / cssW : 1;
  const sy = cssH > 0 ? srcH / cssH : 1;
  return {
    x: Math.round(r.x * sx), y: Math.round(r.y * sy),
    w: Math.max(1, Math.round(r.w * sx)), h: Math.max(1, Math.round(r.h * sy)),
  };
}

export function shotFilename(symbol: string, timeframe: string, when = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${when.getFullYear()}${pad(when.getMonth() + 1)}${pad(when.getDate())}-${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`;
  const sym = (symbol || 'chart').replace(/[^A-Za-z0-9]+/g, '');
  return `${sym}-${timeframe || 'chart'}-${stamp}.png`;
}

export function dataUrlToBlob(url: string): Blob | null {
  const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  if (!m) return null;
  const type = m[1] || 'image/png';
  try {
    if (m[2]) {
      const bin = atob(m[3]);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type });
    }
    return new Blob([decodeURIComponent(m[3])], { type });
  } catch { return null; }
}
