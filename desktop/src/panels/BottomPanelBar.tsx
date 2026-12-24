import { memo, useEffect, useState } from 'react';
import { EMPTY, useApp } from '../lib/store';
import { fmtMoney, fmtSignedMoney } from './bottomPanel';

// Slim bar shown while the bottom panel is minimized: open risk stays visible
// (positions count, floating P/L, equity). Primitive selectors only, so a tick
// re-renders just these numbers (tabular-nums, fixed shape) — never the panel.
export const BottomPanelBar = memo(function BottomPanelBar({ onExpand }: { onExpand: () => void }) {
  const count = useApp((s) => (s.positions[s.activeAccount] || EMPTY).length);
  const floating = useApp((s) => (s.positions[s.activeAccount] || EMPTY).reduce((a, p) => a + (Number.isFinite(p.profit) ? p.profit : 0), 0));
  const equity = useApp((s) => s.accounts[s.activeAccount]?.equity ?? null);
  const currency = useApp((s) => s.accounts[s.activeAccount]?.currency || 'USD');
  return (
    <button type="button" className="bottom-slim" onClick={onExpand} title="Expand Positions panel (Alt+B)" aria-label="Expand bottom panel">
      <span className="bottom-slim-label">Positions <b>{count}</b></span>
      <span className={floating > 0 ? 'pos' : floating < 0 ? 'neg' : ''}>P/L <b>{fmtSignedMoney(floating)}</b></span>
      <span>Equity <b>{fmtMoney(equity)} {currency}</b></span>
      <span className="spacer" />
      <span className="bottom-slim-chev" aria-hidden>⌃</span>
    </button>
  );
});

// Chevron in a group's dockview tab bar (whole-panel minimize toggle, Boss
// 2026-12-24). Rendered for every group; the bottom group (Positions/…) gets
// the Alt+B chevron, the right group (Order/Watchlist/…) the Alt+O chevron
// that minimizes it to the icon rail. Other groups show nothing.
export function BottomChevron({ panels }: { panels: { id: string }[] }) {
  const [collapsed, setCollapsed] = useState(() => {
    try { return JSON.parse(localStorage.getItem('tt.bottomPanel') || '{}').collapsed === true; } catch { return false; }
  });
  const [rightCollapsed, setRightCollapsed] = useState(() => {
    try { return JSON.parse(localStorage.getItem('tt.rightPanel') || '{}').collapsed === true; } catch { return false; }
  });
  useEffect(() => {
    const f = (e: Event) => setCollapsed((e as CustomEvent).detail?.collapsed === true);
    const fr = (e: Event) => setRightCollapsed((e as CustomEvent).detail?.collapsed === true);
    window.addEventListener('tt:bottom-state', f);
    window.addEventListener('tt:right-state', fr);
    return () => { window.removeEventListener('tt:bottom-state', f); window.removeEventListener('tt:right-state', fr); };
  }, []);
  const ids = panels.map((p) => p.id);
  if (ids.includes('ticket') || ids.includes('watchlist')) {
    return (
      <button
        type="button"
        className="bottom-chev"
        title={rightCollapsed ? 'Expand right panel (Alt+O)' : 'Minimize right panel to icon rail (Alt+O)'}
        aria-label={rightCollapsed ? 'Expand right panel' : 'Minimize right panel'}
        onClick={() => window.dispatchEvent(new CustomEvent('tt:toggle-right'))}
      >
        {rightCollapsed ? '‹' : '›'}
      </button>
    );
  }
  if (!ids.includes('positions') && !ids.includes('journal') && !ids.includes('backtest')) return null;
  return (
    <button
      type="button"
      className="bottom-chev"
      title={collapsed ? 'Expand panel (Alt+B)' : 'Minimize panel (Alt+B)'}
      aria-label={collapsed ? 'Expand bottom panel' : 'Minimize bottom panel'}
      onClick={() => window.dispatchEvent(new CustomEvent('tt:toggle-bottom'))}
    >
      {collapsed ? '⌃' : '⌄'}
    </button>
  );
}
