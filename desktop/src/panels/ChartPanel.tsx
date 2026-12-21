import { useEffect, useRef } from 'react';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { createEngineProvider } from '../lib/engineProvider';
import { attachWorkspace, detachWorkspace, syncOrderLines } from '../lib/chartBridge';
import { getState } from '../lib/store';

import { PineWorkerEngine } from '@luxalgo/vela-pinets';

// Pine Script runs in a Web Worker through vela-pinets (AGPL, fine for personal use): scripts and
// strategies compute off the main thread, so the chart keeps its frame rate while they run.
// The factory must return the engine synchronously; one engine per chart cell.
// Worker file comes from scripts/extract-pine-worker.mjs, so PineTS eval stays inside the worker (see that script).
const pineEngine = () => new PineWorkerEngine({ workerUrl: new URL('pine-worker.js', document.baseURI).href } as any);

export function ChartPanel({ layout = false as false | string }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!host.current) return;
    const ws = new VelaWorkspace(host.current, {
      layout,
      symbol: getState().activeSymbol,
      timeframe: getState().activeTimeframe,
      live: true,
      theme: 'dark',
      providers: { mt5: () => createEngineProvider(() => getState().activeAccount) },
      engines: { pine: pineEngine } as any,
      persist: true,
    } as any);
    attachWorkspace(ws);
    (ws as any).chart?.ready?.().then(() => syncOrderLines()).catch(() => {});
    const ro = new ResizeObserver(() => (ws as any).chart?.resize?.());
    ro.observe(host.current);
    return () => { ro.disconnect(); detachWorkspace(); ws.destroy(); };
  }, [layout]);
  return <div ref={host} className="chart-host" />;
}
