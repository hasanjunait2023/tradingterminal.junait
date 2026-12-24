import { Icon, type IconName } from './Icon';

/** Vertical icon rail shown while the right panel is minimized (Boss
 *  2026-12-24, TradingView-style): one icon per right-group panel; clicking
 *  expands the panel straight onto that tab. Static — no tick subscriptions. */
const RAIL: { id: string; label: string; icon: IconName }[] = [
  { id: 'ticket', label: 'Order', icon: 'order' },
  { id: 'watchlist', label: 'Watchlist', icon: 'list' },
  { id: 'alerts', label: 'Alerts', icon: 'bell' },
  { id: 'calculator', label: 'Calculator', icon: 'calculator' },
  { id: 'options', label: 'Options P&L', icon: 'layers' },
];

export function RightRail({ onOpen }: { onOpen: (tab: string) => void }) {
  return (
    <nav className="right-rail" aria-label="Right panel (minimized)">
      <button type="button" className="right-rail-btn expand" title="Expand right panel (Alt+O)"
        aria-label="Expand right panel" onClick={() => onOpen('ticket')}>
        <Icon name="panelRight" size={18} />
      </button>
      {RAIL.map((r) => (
        <button key={r.id} type="button" className="right-rail-btn" title={`${r.label} — expand panel`}
          aria-label={`Expand ${r.label} panel`} onClick={() => onOpen(r.id)}>
          <Icon name={r.icon} size={18} />
        </button>
      ))}
    </nav>
  );
}
