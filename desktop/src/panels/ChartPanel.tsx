import { useEffect, useRef } from 'react';
import { VelaWorkspace } from '@luxalgo/vela/workspace';
import { createEngineProvider } from '../lib/engineProvider';
import { attachWorkspace, detachWorkspace, syncOrderLines } from '../lib/chartBridge';
import { getState } from '../lib/store';

// Pine Script runs in a Web Worker through vela-pinets (AGPL, fine for personal use), loaded lazily
// so the first paint of the chart never waits for the Pine runtime.
async function pineEngine() {
  const mod: any = await import('@luxalgo/vela-pinets');
  return new mod.PineEngine();
}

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
