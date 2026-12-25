// Honest in-panel empty/error state (UI/UX follow-through P1, DESIGN-SYSTEM
// "Empty states"): when a panel's data fails to load it says so quietly in
// place — centred, muted, one sentence, optional Retry — instead of a silent
// catch rendering an empty table that looks like "nothing there". Never a
// banner, toast or red warning competing with price; panels keep showing
// their last good data and only use this when there is nothing to show, or
// as a one-line muted note under data that may be stale.
import type { ReactNode } from 'react';
export { connectionLimitNotice, loadError } from './panelStateModel';

export function PanelState({ message, onRetry, children }: {
  message: string;
  onRetry?: () => void;
  children?: ReactNode;
}) {
  return (
    <div className="placeholder panel-state" role="status">
      <div>{message}</div>
      {children}
      {onRetry && <button type="button" className="panel-state-retry" onClick={onRetry}>Retry</button>}
    </div>
  );
}

/** One-line muted note for "data shown may be stale" under live content. */
export function StaleNote({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="small-note panel-stale" role="status">
      {message}
      {onRetry && <> <button type="button" className="link" onClick={onRetry}>Retry</button></>}
    </div>
  );
}
