// First-run onboarding tour: pure state (steps, show/dismiss, navigation).
// The tour shows once, is dismissible at every step (Skip, ×, Esc, backdrop),
// and dismissal is persisted so it never nags again. A future tour revision
// bumps TOUR_VERSION and shows once more; older dismissals do not suppress it.

export const ONBOARDING_KEY = 'tt.onboarding.v1';
export const TOUR_VERSION = 1;

export interface TourStep { id: string; title: string; body: string }

export const TOUR_STEPS: TourStep[] = [
  {
    id: 'watchlist',
    title: 'Watchlist: click vs double-click',
    body: 'Click a watchlist row to load that pair in the current chart tab. '
      + 'Double-click a row to open the pair in a NEW chart tab instead — '
      + 'the tab you were on keeps its pair, drawings and layout untouched. '
      + 'Right-click a row for colour flags and lists; drag rows to reorder.',
  },
  {
    id: 'tabs-layouts',
    title: 'Chart tabs and layouts',
    body: 'Each tab above the chart holds its own symbol, timeframe, layout and drawings. '
      + 'Use + to open another symbol, drag tabs to reorder, middle-click to close. '
      + 'The Layout button switches between 1 and 16 charts and links symbol, '
      + 'timeframe, crosshair or date range across the cells.',
  },
  {
    id: 'order-safety',
    title: 'Order ticket and safety frames',
    body: 'The order ticket previews risk before anything is sent and disables the '
      + 'button with the reason when a risk check blocks. A red frame means a live '
      + 'account, blue means demo — check the frame before you trade. '
      + 'One-click trading stays off until you turn it on yourself.',
  },
  {
    id: 'workspaces',
    title: 'Workspaces and the command bar',
    body: 'Alt+1 to Alt+5 switch between the Chart, Market, Quant, Order flow and '
      + 'Technicals workspaces; your arrangement of each one is saved. '
      + 'Ctrl+K opens the command bar — type a symbol like "XAUUSD 5", a panel name, '
      + 'or an action, then Enter.',
  },
  {
    id: 'ai-shortcuts',
    title: 'AI panel and shortcuts',
    body: 'The AI button on the left rail opens the assistant panel; it proposes '
      + 'trades and analysis, and you confirm — it never places an order itself. '
      + 'Ctrl+/ lists every keyboard shortcut. That is the tour: it will not '
      + 'appear again once dismissed.',
  },
];

/** True when the tour should show: never dismissed, dismissed an older
 *  version, or the stored value is corrupt. */
export function shouldShowTour(raw: string | null, version = TOUR_VERSION): boolean {
  try {
    const v = JSON.parse(raw || '');
    return !(v && typeof v.version === 'number' && v.version >= version);
  } catch { return true; }
}

export function serializeDismissed(now: number, version = TOUR_VERSION): string {
  return JSON.stringify({ version, dismissedAt: now });
}

/** Step index after Next/Back, clamped to the tour (never wraps or exits). */
export function stepTo(current: number, delta: number, count = TOUR_STEPS.length): number {
  if (count <= 0) return 0;
  return Math.max(0, Math.min(count - 1, current + delta));
}

export const isLastStep = (current: number, count = TOUR_STEPS.length): boolean =>
  current >= count - 1;
