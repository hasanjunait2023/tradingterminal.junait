// Setup checklist helpers (pure, unit-tested). The engine runs the checks (GET /setup/checklist,
// tt_engine/checklist.py); the app only shows them and opens the right panel. Nothing is changed automatically.

export type CheckStatus = 'ok' | 'needs_you' | 'info' | 'not_this_os';
export interface CheckAction { panel: 'settings' | 'ai_settings' | 'help'; section: string }
export interface CheckItem {
  id: string; title: string; status: CheckStatus; detail: string; hint_en: string; hint_bn: string;
  action: CheckAction | null; test?: boolean;
}
export interface Checklist { items: CheckItem[]; counts: Record<CheckStatus, number>; platform: string; time_ms: number }

export const DISMISS_KEY = 'tt.checklist.dismissed';

const LABEL: Record<CheckStatus, string> = { ok: 'OK', needs_you: 'Needs you', info: 'Info', not_this_os: 'Not on this OS' };
const TONE: Record<CheckStatus, string> = { ok: 'good', needs_you: 'warn', info: '', not_this_os: 'muted' };
const ORDER: Record<CheckStatus, number> = { needs_you: 0, info: 1, ok: 2, not_this_os: 3 };

export function statusOf(s: unknown): CheckStatus {
  return s === 'ok' || s === 'needs_you' || s === 'info' || s === 'not_this_os' ? s : 'info';
}
export const statusLabel = (s: unknown) => LABEL[statusOf(s)];
export const statusTone = (s: unknown) => TONE[statusOf(s)];

/** Items that need him first, then info, OK and not-on-this-OS; the engine's order inside each group. */
export function sortItems(items: CheckItem[]): CheckItem[] {
  return items.map((x, i) => ({ x, i })).sort((a, b) => ORDER[statusOf(a.x.status)] - ORDER[statusOf(b.x.status)] || a.i - b.i).map((p) => p.x);
}

/** One line for the header: "3 need you · 5 OK". */
export function summaryLine(c: Checklist | null): string {
  if (!c) return 'Checking…';
  const n = (k: CheckStatus) => c.items.filter((i) => statusOf(i.status) === k).length;
  const parts = [n('needs_you') ? `${n('needs_you')} need${n('needs_you') === 1 ? 's' : ''} you` : 'Nothing needs you', `${n('ok')} OK`];
  if (n('info')) parts.push(`${n('info')} info`);
  if (n('not_this_os')) parts.push(`${n('not_this_os')} not on this OS`);
  return parts.join(' · ');
}

/** The button under an item: what it opens, in a few words. */
export function actionLabel(a: CheckAction | null): string | null {
  if (!a) return null;
  if (a.panel === 'ai_settings') return 'Open AI settings > Providers';
  if (a.panel === 'help') return 'Open help';
  return `Open Settings > ${a.section}`;
}

/** Whether the checklist opens by itself at start: not after he dismissed it (stored), and not in a test that
 * stored a far-future start-up mark unless the dismissal was cleared. */
export function shouldAutoOpen(dismissed: string | null): boolean {
  return dismissed !== '1';
}
