// App state fed by engine events. Tiny external store + React hook, no library needed.
import { useSyncExternalStore } from 'react';
import { api, isRemote, onEvent, type EngineEvent } from './api';
import { noticeDedupeKey, notifyTone, riskEventPairsWith, riskEventText, riskEventTone, type GuardLevel } from '../panels/manageRules';
import type { NewsLockView } from '../panels/newsLock';
import type { LatencyView } from './latency';
import { playAlertSound, soundPrefs } from './alertSounds';
import { accountEventProblem, asArray, asNumber, asRecord } from './payload';
import { dismissToast as dropToast, isCriticalRiskAction, pushToast, type ToastItem } from '../panels/toastRules';
import { clearWarnings as clearWarnList, dismissWarning as dropWarning, markAllRead, pushWarning, resolveWarning as resolveWarningList, severityFor, type WarningItem, type WarningSeverity } from '../panels/warnings';
export type { WarningItem, WarningSeverity };

export interface AccountView {
  id: string; name: string; color: string; kind: 'live' | 'demo' | 'prop'; platform: string; broker: string;
  status: string; error: string; locked: boolean; lock_reason: string; kill_switch: boolean;
  currency?: string; balance?: number; equity?: number; margin_free?: number; pnl_today?: number;
  margin?: number; leverage?: number; margin_level?: number | null;
  daily_loss_used_pct?: number; daily_loss_limit_pct?: number; drawdown_pct?: number; max_dd_pct?: number;
  latency_ms_p50?: number | null; latency_ms_p95?: number | null; latency_ms_p99?: number | null;
  /** full click-to-ack latency (tt_engine/latency.py); latency_ms_* is the broker-send segment only */
  latency?: LatencyView;
  click_to_ack_ms_p50?: number | null; click_to_ack_ms_p95?: number | null; click_to_ack_ms_p99?: number | null;
  loss_streak?: number; paused_until_ms?: number; cooldowns?: Record<string, number>;
  /** live equity guard: own daily / max drawdown and the prop firm's limits */
  guard?: GuardLevel[]; clock_ok?: boolean | null; day_start_provisional?: boolean; managed?: number;
  /** own news lock: on/off, calendar loaded, events locking now and next (tt_engine/news_lock.py) */
  news_lock?: NewsLockView;
  prop?: { firm?: string; [k: string]: any } | null;
  risk: { risk_per_trade_pct: number; daily_loss_pct: number; max_dd_pct: number; max_open_risk_pct: number; require_sl: boolean;
    max_losses_in_row?: number; pause_minutes?: number; symbol_cooldown_minutes?: number; [k: string]: any };
}
export interface Position { ticket: number; symbol: string; side: 'buy' | 'sell'; volume: number; open_price: number; sl: number | null; tp: number | null; profit: number; open_time_ms: number }
export interface Pending { ticket: number; symbol: string; side: 'buy' | 'sell'; type: string; volume: number; price: number; sl: number | null; tp: number | null }
export interface Quote { bid: number; ask: number; time_ms: number }

export interface AppState {
  connected: boolean;
  accounts: Record<string, AccountView>;
  positions: Record<string, Position[]>;
  pendings: Record<string, Pending[]>;
  activeAccount: string;
  activeSymbol: string;
  activeTimeframe: string;
  quotes: Record<string, Quote>; // key account|symbol
  proposals: any[];
  toasts: ToastItem[];
  /** warnings centre: every warning lives here, never frontline (Boss 2026-12-22) */
  warnings: WarningItem[];
  /** remote sign-ins waiting for approval on this PC */
  remotePending: { id: string; name: string; ip: string; at: number }[];
  /** event log behind the bell: fills, closes, risk events, alerts (newest first, kept on this PC) */
  notifications: Notice[];
  unread: number;
  theme: 'dark' | 'light';
  /** a plan from the Calculator waiting to fill the order ticket (the trader still presses Buy/Sell) */
  ticketDraft: TicketDraft | null;
  /** the engine's start-up reconciliation (GET /reliability/startup_report) */
  startupReport: any | null;
  /** time_ms of the start-up report the trader closed (it does not open again for the same report) */
  startupSeen: number;
}
export interface Notice { id: number; at: number; kind: 'fill' | 'close' | 'risk' | 'alert' | 'info' | 'system'; text: string; tone: 'info' | 'good' | 'bad' }
export interface TicketDraft { symbol: string; side: 'buy' | 'sell'; type: 'market' | 'limit' | 'stop'; price: number | null; sl: number; tp: number | null; volume: number | null; at: number }

let state: AppState = {
  connected: false, accounts: {}, positions: {}, pendings: {}, activeAccount: '',
  activeSymbol: localStorage.getItem('tt.symbol') || 'XAUUSD', activeTimeframe: localStorage.getItem('tt.tf') || '15',
  quotes: {}, proposals: [], toasts: [], warnings: [], remotePending: [],
  notifications: loadNotices(), unread: 0,
  theme: (localStorage.getItem('tt.theme') as 'dark' | 'light') || 'dark', ticketDraft: null,
  startupReport: null, startupSeen: Number(localStorage.getItem('tt.startupSeen') || 0),
};
function loadNotices(): Notice[] {
  try { return (asArray<Notice>(JSON.parse(localStorage.getItem('tt.notices') || '[]')) ?? []).slice(0, 200); } catch { return []; }
}
let noticeSeq = Date.now();
/** Add an entry to the notification centre (and the unread count on the bell). */
export function notify(kind: Notice['kind'], text: string, tone: Notice['tone'] = 'info') {
  const n: Notice = { id: ++noticeSeq, at: Date.now(), kind, text, tone };
  const list = [n, ...state.notifications].slice(0, 200);
  localStorage.setItem('tt.notices', JSON.stringify(list));
  setState({ notifications: list, unread: state.unread + 1 });
}
// the same condition reported by two channels (risk event, notification, notify) within seconds shows once
const recent = new Map<string, number>();
function seenRecently(key: string, ms = 20_000): boolean {
  const now = Date.now();
  for (const [k, t] of recent) if (now - t > ms) recent.delete(k);
  if (recent.has(key)) return true;
  recent.set(key, now);
  return false;
}
// a guard risk event waits a moment: the notify that follows says the same with numbers
const heldRisk = new Map<string, ReturnType<typeof setTimeout>>();
/** Close the start-up check; it opens again only for a newer report (or from the bell). */
export function dismissStartup() {
  const t = Number(state.startupReport?.time_ms) || 0;
  localStorage.setItem('tt.startupSeen', String(t));
  setState({ startupSeen: t });
}
export function reopenStartup() { setState({ startupSeen: 0 }); }
function takeStartupReport(report: unknown) {
  const rec = asRecord(report);
  if (!rec || rec.ok == null) return;
  const prev = state.startupReport;
  setState({ startupReport: rec });
  if (prev?.time_ms === rec.time_ms) return;
  const n = ((rec.issues || []) as { length?: number }).length ?? 0;
  // one bell entry per report, also across reloads and windows
  if (String(rec.time_ms) !== localStorage.getItem('tt.startupNoticed')) {
    localStorage.setItem('tt.startupNoticed', String(rec.time_ms));
    notify('system', n ? `Start-up check: ${n} ${n === 1 ? 'item needs' : 'items need'} a look` : 'Start-up check: every account reconciled, nothing to flag', n ? 'bad' : 'good');
  }
}
export async function refreshStartupReport(rerun = false) {
  try { takeStartupReport(await api(rerun ? '/reliability/reconcile' : '/reliability/startup_report', rerun ? { method: 'POST' } : {})); }
  catch (err) { if (rerun) toast(`Start-up check: ${(err as { message?: unknown })?.message}`, 'bad'); }
}
export function setTheme(theme: 'dark' | 'light') {
  localStorage.setItem('tt.theme', theme);
  document.documentElement.dataset.theme = theme;
  setState({ theme });
  window.dispatchEvent(new CustomEvent('tt-theme', { detail: theme }));
}
document.documentElement.dataset.theme = state.theme;
/** Sound preferences (Exness-style): beeps for alerts and for trades closed by SL/TP/stop-out. */
export const sounds = {
  get alerts() { return localStorage.getItem('tt.sound.alerts') === '1'; }, // off by default
  get closes() { return localStorage.getItem('tt.sound.closes') === '1'; }, // off by default, Boss enables
  set(k: 'alerts' | 'closes', on: boolean) { localStorage.setItem(`tt.sound.${k}`, on ? '1' : '0'); },
};
const subs = new Set<() => void>();
let toastSeq = 0;
const preferred = localStorage.getItem('tt.account') || '';
let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
// stable empty values: selectors must return the same reference when nothing changed
export const EMPTY: never[] = Object.freeze([]) as never[];

export function getState() { return state; }
export function setState(patch: Partial<AppState>) {
  state = { ...state, ...patch };
  if (patch.activeAccount) localStorage.setItem('tt.account', patch.activeAccount);
  if (patch.activeAccount !== undefined) queueMicrotask(() => import('./chartBridge').then((m) => m.syncOrderLines()));
  if (patch.activeSymbol) localStorage.setItem('tt.symbol', patch.activeSymbol);
  if (patch.activeTimeframe) localStorage.setItem('tt.tf', patch.activeTimeframe);
  subs.forEach((s) => s());
}
export function useApp<T>(sel: (s: AppState) => T): T {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => subs.delete(cb); }, () => sel(state));
}
let warnSeq = 0;
/** Put a warning in the warnings centre (badge + panel). Never frontline. */
export function warn(title: string, severity: WarningSeverity = 'warn', opts: { detail?: string; source?: string; key?: string } = {}) {
  setState({ warnings: pushWarning(state.warnings, { id: ++warnSeq, at: Date.now(), severity, title, ...opts }) });
}
export function dismissWarning(id: number) { setState({ warnings: dropWarning(state.warnings, id) }); }
/** Clear a keyed warning when its condition recovers (stale errors must die). */
export function resolveWarn(key: string) {
  if (state.warnings.some((w) => w.key === key)) setState({ warnings: resolveWarningList(state.warnings, key) });
}
export function clearWarnings() { setState({ warnings: clearWarnList() }); }
export function markWarningsRead() { setState({ warnings: markAllRead(state.warnings) }); }

/** Boss 2026-12-22: warnings go to the centre, NOT frontline. Only direct
 * action feedback (order result, kill switch) uses feedbackToast(). */
export function toast(text: string, tone: 'info' | 'good' | 'bad' = 'info', critical = false) {
  warn(text, severityFor(tone, critical));
}
/** Frontline toast, reserved for order/kill action results. Fades in 6 s. */
export function feedbackToast(text: string, tone: 'info' | 'good' | 'bad' = 'info') {
  const id = ++toastSeq;
  setState({ toasts: pushToast(state.toasts, { id, text, tone, critical: tone === 'bad' }) });
  setTimeout(() => setState({ toasts: dropToast(state.toasts, id) }), 6000);
}
export function dismissToast(id: number) { setState({ toasts: dropToast(state.toasts, id) }); }
/** Frontline toast with one action (e.g. Undo a closed panel). Stays 12 s. */
export function actionToast(text: string, label: string, run: () => void) {
  const id = ++toastSeq;
  setState({ toasts: pushToast(state.toasts, { id, text, tone: 'info', action: { label, run } }) });
  setTimeout(() => setState({ toasts: dropToast(state.toasts, id) }), 12000);
}

onEvent((e: EngineEvent) => {
  switch (e.type) {
    case 'engine_connected': setState({ connected: true }); refreshStartupReport(); break;
    case 'startup_report': takeStartupReport(e.report); break;
    case 'notify': {
      // account notification from the engine (alerts.py AccountNotifier): margin, drawdown, lock, disconnect, no SL, guard, manage
      const acc = e.account_id || '';
      const pair = `${acc}|${e.kind}`;
      const held = heldRisk.get(pair);
      if (held) { clearTimeout(held); heldRisk.delete(pair); }
      const text = `${acc ? `${accName(acc)}: ` : ''}${e.message}`;
      if (seenRecently(noticeDedupeKey(acc, e.message))) break;
      const tone = notifyTone(e.severity);
      toast(e.message, tone, e.severity === 'critical');
      notify(e.kind === 'manage' ? 'info' : 'risk', text, tone);
      if (e.severity === 'critical' && sounds.alerts) beep('imp-boss-alert');
      break;
    }
    case 'notification': {
      // one-off app notification (e.g. the start-up / live no-stop-loss check)
      const acc = e.account_id || '';
      if (seenRecently(noticeDedupeKey(acc, e.text))) break;
      const tone: Notice['tone'] = e.tone === 'bad' ? 'bad' : e.tone === 'good' ? 'good' : 'info';
      toast(`${e.title ? `${e.title}: ` : ''}${e.text}`, tone, e.kind === 'risk' && tone === 'bad');
      notify(e.kind === 'risk' ? 'risk' : 'system', `${acc ? `${accName(acc)}: ` : ''}${e.text}`, tone);
      break;
    }
    case 'remote_device_pending': {
      // A phone/browser signed in with the authenticator code; it waits for approval here, on the PC.
      const d = e.device || {};
      if (isRemote() || !d.id) break;
      setState({ remotePending: [...state.remotePending.filter((x) => x.id !== d.id), { id: d.id, name: d.name, ip: d.ip, at: Date.now() }] });
      break;
    }
    case 'remote_device_approved':
    case 'remote_device_removed':
      setState({ remotePending: state.remotePending.filter((x) => x.id !== e.id) });
      break;
    case 'engine_disconnected':
      if (state.connected) toast('Engine disconnected — prices and guards are not updating', 'bad', true);
      setState({ connected: false }); break;
    case 'account': {
      // Malformed account payload: keep last-good state and say so in the
      // warnings centre (never frontline). A non-list positions field used
      // to reach render and blank the app.
      const problem = accountEventProblem(e);
      if (problem) {
        if (!seenRecently(`malformed-account:${problem}`, 60_000))
          warn(`Unreadable engine update kept out: ${problem}. Showing the last good account state.`, 'warn', { source: 'robustness' });
        break;
      }
      const a: AccountView = e.account;
      const patch: Partial<AppState> = {
        accounts: { ...state.accounts, [a.id]: a },
        positions: { ...state.positions, [a.id]: e.positions },
        pendings: { ...state.pendings, [a.id]: e.pendings },
      };
      // pick the last used account when it reports in; otherwise the first one after a short wait
      if (!state.activeAccount && a.id === preferred) patch.activeAccount = a.id;
      setState(patch);
      if (!state.activeAccount && !fallbackTimer) {
        fallbackTimer = setTimeout(() => {
          if (!state.activeAccount) setState({ activeAccount: Object.keys(state.accounts)[0] || '' });
        }, 1500);
      }
      break;
    }
    case 'incident': {
      // Self-healing incident: warnings centre ONLY (never frontline, no
      // sound). One deduped entry per episode; recovery clears it.
      const key = `incident:${e.fingerprint}`;
      if (e.status === 'resolved') { resolveWarn(key); break; }
      warn(`Self-healing: ${e.message}`, e.severity === 'high' ? 'high' : 'warn',
           { key, source: 'self-heal', detail: e.playbook });
      break;
    }
    case 'account_status': {
      const a = state.accounts[e.account_id];
      if (a) setState({ accounts: { ...state.accounts, [a.id]: { ...a, status: e.status, error: e.error } } });
      break;
    }
    case 'tick': {
      const bid = asNumber(e.bid), ask = asNumber(e.ask);
      if (bid === null || ask === null || typeof e.symbol !== 'string') break; // unreadable tick: keep last good quote
      setState({ quotes: { ...state.quotes, [`${e.account_id}|${e.symbol}`]: { bid, ask, time_ms: asNumber(e.time_ms) ?? Date.now() } } });
      break;
    }
    case 'proposal':
      setState({ proposals: [e.proposal, ...state.proposals].slice(0, 20) });
      break;
    case 'risk_event': {
      // the no-stop-loss alarm also arrives as a "notification" event, which says it better
      if (e.action === 'alert' && String(e.rule).startsWith('position without stop loss')) break;
      const show = () => {
        if (e.action === 'blocked') toast(`Blocked: ${e.rule}`, 'bad');
        else toast(riskEventText(e.rule, e.action), riskEventTone(e.action), isCriticalRiskAction(e.action));
        notify('risk', `${accName(e.account_id)}: ${riskEventText(e.rule, e.action)}`, riskEventTone(e.action));
      };
      const pairKind = riskEventPairsWith(e.action);
      if (!pairKind) { show(); break; }
      const k = `${e.account_id}|${pairKind}`;
      const prev = heldRisk.get(k);
      if (prev) clearTimeout(prev);
      heldRisk.set(k, setTimeout(() => { heldRisk.delete(k); show(); }, 700));
      break;
    }
    case 'alert':
      toast(`🔔 ${e.message}`, 'info');
      notify('alert', e.message, 'info');
      if (sounds.alerts) beep(e.sound || soundPrefs.defaultId);
      break;
    case 'order':
      if (e.status === 'filled') notify('fill', `${accName(e.account_id)}: pending order filled`, 'good');
      if (e.status === 'partially_filled') {
        const msg = `${accName(e.account_id)}: PARTIAL fill ${e.filled_volume ?? e.result?.filled_volume ?? '?'} of ${e.requested_volume ?? '?'} lots`;
        toast(msg, 'bad'); notify('fill', msg, 'bad'); if (sounds.alerts) beep('ord-partial');
      }
      break;
    case 'trade_closed': {
      const t = asRecord(e.trade);
      if (!t || typeof t.symbol !== 'string' || asNumber(t.net) === null) break; // unreadable close notice: journal still has the trade
      t.net = asNumber(t.net);
      toast(`${t.symbol} closed ${t.net >= 0 ? '+' : ''}${t.net} (${t.r_multiple ?? '–'}R), journal updated`, t.net >= 0 ? 'good' : 'bad');
      notify('close', `${accName(t.account_id)}: ${t.symbol} ${t.side} ${t.volume} closed ${t.net >= 0 ? '+' : ''}${t.net} (${t.r_multiple ?? '–'}R)`, t.net >= 0 ? 'good' : 'bad');
      if (sounds.closes) beep(t.net >= 0 ? 'ord-closed-win' : 'ord-closed-loss');
      break;
    }
  }
});

function accName(id: string) { return state.accounts[id]?.name || id; }

/** Play a reserve-library sound (lib/alertSounds.ts, generated tones, no audio files). */
function beep(id?: string) { playAlertSound(id); }

/** Approve or refuse a pending remote device (non-blocking; every PC window shows the same banner). */
export async function answerRemote(id: string, approve: boolean) {
  setState({ remotePending: state.remotePending.filter((x) => x.id !== id) });
  try {
    await api(`/remote/devices/${id}/${approve ? 'approve' : 'revoke'}`, { method: 'POST' });
    toast(approve ? 'Remote device approved' : 'Remote device refused', approve ? 'good' : 'info');
  } catch (err) { toast(`Remote device: ${(err as { message?: unknown })?.message}`, 'bad'); }
}
