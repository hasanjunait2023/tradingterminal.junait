import { useEffect, useRef, useState } from 'react';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { createEngineProvider } from '../lib/engineProvider';
import { attachWorkspace, detachWorkspace, syncOrderLines } from '../lib/chartBridge';
import { getState, toast, useApp } from '../lib/store';
import { OneClickStrip } from './OneClick';
import { ClickPlace } from './ClickPlace';
import { PendingMove } from './PendingMove';
import { ChartTools } from './ChartTools';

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

export function ChartPanel({ layout = false as false | string }) {
  const host = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [wsObj, setWsObj] = useState<any>(null);
  const account = useApp((s) => s.activeAccount);
  useEffect(() => {
    if (!host.current || !account) return;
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
    try { (ws as any).chart?.ready?.().then(() => syncOrderLines()).catch(() => {}); } catch { /* chart not ready */ }
    const ro = new ResizeObserver(() => { try { (ws as any).chart?.resize?.(); } catch { /* destroyed */ } });
    ro.observe(host.current);
    const onTheme = (e: Event) => { try { (ws as any).setTheme((e as CustomEvent).detail); } catch { /* older Vela */ } };
    window.addEventListener('tt-theme', onTheme);
    return () => { setWsObj(null); window.removeEventListener('tt-theme', onTheme); ro.disconnect(); detachWorkspace(); ws.destroy(); };
  }, [layout, account]);
  return (
    <div className="chart-wrap" ref={wrap}>
      <div ref={host} className="chart-host" />
      {!layout && <OneClickStrip />}
      {!layout && <ClickPlace ws={wsObj} wrap={wrap} />}
      {!layout && <PendingMove />}
      {!layout && <ChartTools ws={wsObj} />}
    </div>
  );
}
