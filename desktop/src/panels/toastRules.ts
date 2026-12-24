// Toast queue rules (pure: no React, no timers). Routine toasts auto-dismiss and are capped;
// critical ones (guard flatten, unknown order, disconnect) stay until the trader dismisses
// them and routine traffic can never evict them.
export interface ToastItem { id: number; text: string; tone: 'info' | 'good' | 'bad'; critical?: boolean; action?: { label: string; run: () => void } }

export const MAX_ROUTINE_TOASTS = 5;
export const MAX_CRITICAL_TOASTS = 5;

/** Append a toast, capping routine and critical separately so neither evicts the other. */
export function pushToast(list: ToastItem[], next: ToastItem): ToastItem[] {
  const all = [...list, next];
  const critical = all.filter((t) => t.critical).slice(-MAX_CRITICAL_TOASTS);
  const routine = all.filter((t) => !t.critical).slice(-MAX_ROUTINE_TOASTS);
  // keep arrival order across both kinds
  const keep = new Set([...critical, ...routine].map((t) => t.id));
  return all.filter((t) => keep.has(t.id));
}

export const dismissToast = (list: ToastItem[], id: number): ToastItem[] => list.filter((t) => t.id !== id);

/** Risk-event actions whose toast must persist until acknowledged. */
export const CRITICAL_RISK_ACTIONS = ['guard_flatten', 'guard_gave_up', 'news_flatten_gave_up', 'lock', 'close_all'];
export const isCriticalRiskAction = (action: string): boolean => CRITICAL_RISK_ACTIONS.includes(action);
