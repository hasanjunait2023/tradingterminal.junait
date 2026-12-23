// Mounts the chart tools (lib/chartTools.ts) on the single chart: alert lines kept in step with the engine as the
// account or symbol changes, Alt+A / right-click alerts, and the position tool's order confirm (PositionOrder.tsx).
import { useEffect } from 'react';
import { attachChartTools, syncAlertLines, refreshAlertLines } from '../lib/chartTools';
import { useApp } from '../lib/store';
import { PositionOrder } from './PositionOrder';

export function ChartTools({ ws }: { ws: any }) {
  const acc = useApp((s) => s.activeAccount);
  const symbol = useApp((s) => s.activeSymbol);
  useEffect(() => (ws ? attachChartTools(ws) : undefined), [ws]);
  useEffect(() => { if (ws) { syncAlertLines(); void refreshAlertLines(); } }, [ws, acc, symbol]);
  return <PositionOrder />;
}
