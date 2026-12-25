// Keyboard shortcuts sheet (Ctrl+/): lazy-split out of AppChrome 2026-12-25 —
// entry chunk was 400.7/400 KiB after the Bookmap 8.1 + parity streams; the
// sheet is on-demand only, so its strings/JSX leave first paint (budget NOT raised).
import { useMemo, useRef, useState } from 'react';
import { hotkeySheetGroup } from './TradeHotkeys';
import { useDialogFocus } from './dialogFocus';

// ----- keyboard shortcuts sheet ---------------------------------------------------------------
export const SHORTCUTS: [string, [string, string][]][] = [
  ['App', [['Command bar: symbol, timeframe, workspace, actions', 'Ctrl+K'], ['Keyboard shortcuts', 'Ctrl+/'], ['Switch theme', 'Alt+T'], ['Chart workspace', 'Alt+1'], ['Market workspace', 'Alt+2'], ['Quant workspace', 'Alt+3'], ['Order flow workspace', 'Alt+4'], ['Technicals workspace', 'Alt+5'], ['Signals workspace', 'Alt+6'], ['Minimize / expand Positions panel', 'Alt+B'], ['Minimize / expand Order (right) panel to icon rail', 'Alt+O']]],
  ['Chart', [['Change symbol', 'type any letter'], ['Change timeframe', 'type a number'], ['Indicators', '/'], ['Undo / redo', 'Ctrl+Z / Ctrl+Y'], ['Zoom in / out', 'Ctrl+↑ / Ctrl+↓'], ['Step one candle', '← / →'], ['Back to the default view', 'Alt+R'], ['Log scale', 'Alt+L'], ['Set alert', 'Alt+A'], ['Jump to a date', 'Alt+G'], ['Full-size chart in a grid', 'Alt+Enter'], ['Save chart image', 'Alt+Ctrl+S'], ['Draw trend line / rectangle: click anchor, click end (Esc cancels)', 'two clicks'], ['Chart fullscreen / settings / Pine Editor / custom timeframe / session lines', 'chart tab bar buttons']]],
  ['Trading', [['Drag a SL or TP line to move it', 'drag the line'], ['Close a position', '✕ in Positions'], ['Bulk close menu', '▾ beside Close all'], ['One-click Buy / Sell on the chart', 'turn on in Order → One-click'], ['Place a limit / stop order at a chart price (confirm first)', '⊕ Place order on the chart, or Alt+click'], ['Kill switch: block orders and close all', 'Kill (top bar)'], ['Ticket quantity: step lots / risk % (field only, never sends)', 'Alt+= / Alt+-'], ['Ticket quantity: double / halve (field only, never sends)', 'Alt+Shift+= / Alt+Shift+-']]],
  ['Replay', [['Play or pause', 'Shift+↓'], ['One candle ahead', 'Shift+→']]],
];
export function ShortcutsSheet({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const cardRef = useRef<HTMLDivElement>(null);
  useDialogFocus(cardRef, onClose);
  const groups = useMemo(() => [...SHORTCUTS, hotkeySheetGroup()].map(([g, rows]) => [g, rows.filter(([d, k]) => !q || `${d} ${k}`.toLowerCase().includes(q.toLowerCase()))] as const).filter(([, r]) => r.length), [q]);
  return (
    <div className="modal" onClick={onClose}>
      <div ref={cardRef} tabIndex={-1} className="modal-card shortcuts" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={(e) => e.stopPropagation()}>
        <div className="panel-bar"><b>Keyboard shortcuts</b><button aria-label="Close" onClick={onClose}>✕</button></div>
        <input autoFocus placeholder="Search shortcuts" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="shortcut-list">
          {groups.map(([g, rows]) => (
            <section key={g}><h4>{g}</h4>{rows.map(([d, k]) => <div key={d} className="shortcut"><span>{d}</span><span className="kbd">{k}</span></div>)}</section>
          ))}
        </div>
      </div>
    </div>
  );
}

