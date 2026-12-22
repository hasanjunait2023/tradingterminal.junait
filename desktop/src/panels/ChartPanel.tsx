import { useEffect, useRef, useState } from 'react';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { createEngineProvider } from '../lib/engineProvider';
import { attachWorkspace, detachWorkspace, syncOrderLines } from '../lib/chartBridge';
import { getState, toast } from '../lib/store';
import { OneClickStrip } from './OneClick';
import { ClickPlace } from './ClickPlace';
import { gridTradeTarget, overlayRect, type RectLike } from './gridTrade';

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
  }).catch(() => {});
}
const pineEngine = () => new PineWorkerEngine({ workerUrl: new URL('pine-worker.js', document.baseURI).href } as any);

interface GridTrade { cellId: string; symbol: string; rect: RectLike }

export function ChartPanel({ layout = false as false | string }) {
  const host = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const [wsObj, setWsObj] = useState<any>(null);
  // Grid mode (UX-05): the one-click strip + click-to-place sit on the ACTIVE cell only and
  // trade that cell's symbol, under the same arming rules as the single chart. Unfocused cells
  // show nothing; if the active cell/symbol cannot be proven, no controls render at all.
  const [grid, setGrid] = useState<GridTrade | null>(null);
  useEffect(() => {
    if (!host.current) return;
    checkPineWorker();
    const ws = new VelaWorkspace(host.current, {
      layout,
      symbol: getState().activeSymbol,
      timeframe: getState().activeTimeframe,
      live: true,
      theme: getState().theme,
      providers: { mt5: () => createEngineProvider(() => getState().activeAccount) },
      engines: { pine: pineEngine } as any,
      persist: true,
    } as any);
    attachWorkspace(ws);
    setWsObj(ws);
    (ws as any).chart?.ready?.().then(() => syncOrderLines()).catch(() => {});
    const ro = new ResizeObserver(() => (ws as any).chart?.resize?.());
    ro.observe(host.current);
    const onTheme = (e: Event) => { try { (ws as any).setTheme((e as CustomEvent).detail); } catch { /* older Vela */ } };
    window.addEventListener('tt-theme', onTheme);

    // --- grid trade controls follow the active cell -------------------------------------------
    const offs: Array<() => void> = [];
    let cellRo: ResizeObserver | null = null;
    let observedHost: Element | null = null;
    const seenCharts = new WeakSet<object>();
    const readGrid = () => {
      if (!layout || !wrap.current) { setGrid(null); return; }
      try {
        const cells = (ws as any).cells() as any[];
        // a cell's symbol can change in place: listen once per chart instance
        for (const c of cells) {
          if (c.chart && !seenCharts.has(c.chart)) { seenCharts.add(c.chart); c.chart.on?.('market:changed', readGrid); }
        }
        const target = gridTradeTarget(cells.map((c) => ({ id: c.id, symbol: c.symbol })), (ws as any).active?.id);
        const cell = target && cells.find((c) => c.id === target.cellId);
        const rect = cell?.host && overlayRect(cell.host.getBoundingClientRect(), wrap.current.getBoundingClientRect());
        // follow splitter drags / maximize: the active host resizing re-reads the geometry.
        // Re-observe only on a host change: a fresh ResizeObserver fires at once, so recreating
        // it on every read would loop forever.
        if ((cell?.host ?? null) !== observedHost) {
          cellRo?.disconnect(); cellRo = null; observedHost = cell?.host ?? null;
          if (observedHost && typeof ResizeObserver !== 'undefined') { cellRo = new ResizeObserver(readGrid); cellRo.observe(observedHost); }
        }
        const next: GridTrade | null = target && rect ? { ...target, rect } : null;
        setGrid((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
      } catch { setGrid(null); } // unknown grid state: no controls, never the wrong cell's
    };
    if (layout) {
      readGrid();
      for (const ev of ['cell:active', 'layout:changed', 'cell:maximized', 'cell:created', 'cell:destroyed'] as const) {
        try { offs.push((ws as any).on(ev, readGrid)); } catch { /* older Vela: initial read only */ }
      }
      (ws as any).chart?.ready?.().then(readGrid).catch(() => {});
      window.addEventListener('resize', readGrid);
      wrap.current?.addEventListener('pointerup', readGrid);
    }
    return () => {
      setWsObj(null); setGrid(null);
      window.removeEventListener('tt-theme', onTheme);
      window.removeEventListener('resize', readGrid);
      wrap.current?.removeEventListener('pointerup', readGrid);
      offs.forEach((f) => { try { f(); } catch { /* gone */ } });
      cellRo?.disconnect(); ro.disconnect(); detachWorkspace(); ws.destroy();
    };
  }, [layout]);
  return (
    <div className="chart-wrap" ref={wrap}>
      <div ref={host} className="chart-host" />
      {!layout && <OneClickStrip />}
      {!layout && <ClickPlace ws={wsObj} wrap={wrap} />}
      {!!layout && grid && (
        <div className="grid-trade-overlay" ref={overlay}
          style={{ left: grid.rect.left, top: grid.rect.top, width: grid.rect.width, height: grid.rect.height }}>
          <OneClickStrip symbol={grid.symbol} />
          <ClickPlace ws={wsObj} wrap={overlay} symbol={grid.symbol} cellId={grid.cellId} />
        </div>
      )}
    </div>
  );
}
