// Warnings centre rules (pure). Boss 2026-12-22 11:48 PM BD: no warning
// frontline — every warning lives in one place behind a badge; only direct
// action feedback (order result, kill switch result) shows as a toast.
export type WarningSeverity = 'info' | 'warn' | 'high';
export interface WarningItem {
  id: number; at: number; severity: WarningSeverity;
  title: string; detail?: string; source?: string; key?: string; count: number; read: boolean;
}
export const MAX_WARNINGS = 200;

export function severityFor(tone: 'info' | 'good' | 'bad', critical = false): WarningSeverity {
  if (critical) return 'high';
  return tone === 'bad' ? 'warn' : 'info';
}

/** Add a warning; same key updates the existing entry (time/count) instead of stacking. */
export function pushWarning(list: WarningItem[], next: Omit<WarningItem, 'count' | 'read'>): WarningItem[] {
  if (next.key) {
    const i = list.findIndex((w) => w.key === next.key);
    if (i >= 0) {
      const old = list[i];
      const updated = { ...old, at: next.at, title: next.title, detail: next.detail, severity: next.severity, count: old.count + 1, read: false };
      return [updated, ...list.filter((_, j) => j !== i)].slice(0, MAX_WARNINGS);
    }
  }
  return [{ ...next, count: 1, read: false }, ...list].slice(0, MAX_WARNINGS);
}
export const dismissWarning = (list: WarningItem[], id: number) => list.filter((w) => w.id !== id);
export const clearWarnings = (): WarningItem[] => [];
export const markAllRead = (list: WarningItem[]) => list.map((w) => (w.read ? w : { ...w, read: true }));
export const unreadWarnings = (list: WarningItem[]) => list.filter((w) => !w.read).length;
