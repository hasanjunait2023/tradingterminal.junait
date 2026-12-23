import { useCallback, useEffect, useRef, useState } from 'react';
import { getState, toast } from '../lib/store';
import { dragRect, scaleRect, shotFilename, type Rect } from '../lib/screenshot';

// Screenshot menu (Boss 2026-12-22, Vela-style): Download screenshot / Copy to
// clipboard / Select portion. Captures the ACTIVE chart cell's canvas; portion
// drags a region over the chart and crops it. Shortcuts: Alt+S download,
// Alt+C copy, Alt+Shift+S select portion.
export function ScreenshotMenu({ ws, wrap }: { ws: any; wrap: React.RefObject<HTMLDivElement | null> }) {
  const [open, setOpen] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [drag, setDrag] = useState<Rect | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);

  const capture = useCallback(async (): Promise<HTMLCanvasElement | null> => {
    const chart = ws?.chart;
    const canvas: HTMLCanvasElement | null = chart?.renderer?.screenshotCanvas?.() ?? null;
    if (canvas && canvas.width > 0) return canvas;
    const url: string | null = chart?.renderer?.screenshot?.() ?? null;
    if (!url) return null;
    const img = new Image();
    await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('img')); img.src = url; });
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext('2d')?.drawImage(img, 0, 0);
    return c;
  }, [ws]);

  const toBlob = (c: HTMLCanvasElement) =>
    new Promise<Blob | null>((res) => c.toBlob(res, 'image/png'));

  const download = useCallback(async (crop?: Rect) => {
    try {
      const src = await capture();
      if (!src) { toast('Screenshot is not available for this chart yet', 'bad'); return; }
      let out = src;
      if (crop && wrap.current) {
        const r = wrap.current.getBoundingClientRect();
        const s = scaleRect(crop, r.width, r.height, src.width, src.height);
        out = document.createElement('canvas');
        out.width = s.w; out.height = s.h;
        out.getContext('2d')?.drawImage(src, s.x, s.y, s.w, s.h, 0, 0, s.w, s.h);
      }
      const blob = await toBlob(out);
      if (!blob) { toast('Could not make the screenshot image', 'bad'); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = shotFilename(getState().activeSymbol, getState().activeTimeframe);
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast('Screenshot downloaded', 'good');
    } catch { toast('Screenshot failed — try again', 'bad'); }
  }, [capture, wrap]);

  const copy = useCallback(async (crop?: Rect) => {
    try {
      const src = await capture();
      if (!src) { toast('Screenshot is not available for this chart yet', 'bad'); return; }
      let out = src;
      if (crop && wrap.current) {
        const r = wrap.current.getBoundingClientRect();
        const s = scaleRect(crop, r.width, r.height, src.width, src.height);
        out = document.createElement('canvas');
        out.width = s.w; out.height = s.h;
        out.getContext('2d')?.drawImage(src, s.x, s.y, s.w, s.h, 0, 0, s.w, s.h);
      }
      const blob = await toBlob(out);
      if (!blob || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
        toast('Copy image is not supported here — use Download screenshot', 'bad');
        return;
      }
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast('Chart image copied — paste anywhere', 'good');
    } catch { toast('Copy failed — use Download screenshot', 'bad'); }
  }, [capture, wrap]);

  // Portion selection ends with a small choice: copy (default) or download.
  const finishPortion = useCallback((rect: Rect | null) => {
    setSelecting(false); setDrag(null); start.current = null;
    if (rect) void copy(rect);
  }, [copy]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setSelecting(false); setDrag(null); start.current = null; setOpen(false); return; }
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const k = e.key.toLowerCase();
      if (k === 's' && e.shiftKey) { e.preventDefault(); setSelecting(true); }
      else if (k === 's') { e.preventDefault(); void download(); }
      else if (k === 'c') { e.preventDefault(); void copy(); }
    };
    const onDoc = (e: MouseEvent) => {
      if (open && root.current && !root.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDoc);
    return () => { window.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onDoc); };
  }, [download, copy, open]);

  const pos = (e: React.PointerEvent) => {
    const r = wrap.current!.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top, w: r.width, h: r.height };
  };

  return (
    <>
      <div className="tt-shot" ref={root}>
        <button type="button" className="tt-shot-btn" title="Screenshot (Alt+S download, Alt+C copy, Alt+Shift+S select portion)"
          aria-label="Screenshot" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <svg className="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
        </button>
        {open && (
          <div className="tt-shot-menu" role="menu">
            <button type="button" role="menuitem" onClick={() => { setOpen(false); void download(); }}>
              Download screenshot <span className="tt-shot-key">Alt+S</span>
            </button>
            <button type="button" role="menuitem" onClick={() => { setOpen(false); void copy(); }}>
              Copy to clipboard <span className="tt-shot-key">Alt+C</span>
            </button>
            <button type="button" role="menuitem" onClick={() => { setOpen(false); setSelecting(true); }}>
              Select portion <span className="tt-shot-key">Alt+Shift+S</span>
            </button>
          </div>
        )}
      </div>
      {selecting && (
        <div className="tt-shot-select"
          onPointerDown={(e) => { const p = pos(e); start.current = p; setDrag(null); (e.target as Element).setPointerCapture(e.pointerId); }}
          onPointerMove={(e) => {
            if (!start.current) return;
            const p = pos(e);
            setDrag(dragRect(start.current.x, start.current.y, p.x, p.y, p.w, p.h, 1));
          }}
          onPointerUp={(e) => {
            const p = pos(e);
            finishPortion(start.current
              ? dragRect(start.current.x, start.current.y, p.x, p.y, p.w, p.h)
              : null);
          }}>
          {drag && <div className="tt-shot-rect" style={{ left: drag.x, top: drag.y, width: drag.w, height: drag.h }} />}
          <div className="tt-shot-hint">Drag to select a portion — it copies to the clipboard. Esc cancels.</div>
        </div>
      )}
    </>
  );
}
