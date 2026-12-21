// App state fed by engine events. Tiny external store + React hook, no library needed.
import { useSyncExternalStore } from 'react';
import { api, isRemote, onEvent, type EngineEvent } from './api';

export interface AccountView {
  id: string; name: string; color: string; kind: 'live' | 'demo' | 'prop'; platform: string; broker: string;
  status: string; error: string; locked: boolean; lock_reason: string; kill_switch: boolean;
  currency?: string; balance?: number; equity?: number; margin_free?: number; pnl_today?: number;
  daily_loss_used_pct?: number; daily_loss_limit_pct?: number; drawdown_pct?: number; max_dd_pct?: number;
  latency_ms_p50?: number | null; latency_ms_p95?: number | null;
  risk: { risk_per_trade_pct: number; daily_loss_pct: number; max_dd_pct: number; max_open_risk_pct: number; require_sl: boolean };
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
  toasts: { id: number; text: string; tone: 'info' | 'good' | 'bad' }[];
  /** remote sign-ins waiting for approval on this PC */
  remotePending: { id: string; name: string; ip: string; at: number }[];
}

let state: AppState = {
  connected: false, accounts: {}, positions: {}, pendings: {}, activeAccount: '',
  activeSymbol: localStorage.getItem('tt.symbol') || 'XAUUSD', activeTimeframe: localStorage.getItem('tt.tf') || '15',
  quotes: {}, proposals: [], toasts: [], remotePending: [],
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
export function toast(text: string, tone: 'info' | 'good' | 'bad' = 'info') {
  const id = ++toastSeq;
  setState({ toasts: [...state.toasts, { id, text, tone }].slice(-5) });
  setTimeout(() => setState({ toasts: state.toasts.filter((t) => t.id !== id) }), 6000);
}

onEvent((e: EngineEvent) => {
  switch (e.type) {
    case 'engine_connected': setState({ connected: true }); break;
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
    case 'engine_disconnected': setState({ connected: false }); break;
    case 'account': {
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
    case 'account_status': {
      const a = state.accounts[e.account_id];
      if (a) setState({ accounts: { ...state.accounts, [a.id]: { ...a, status: e.status, error: e.error } } });
      break;
    }
    case 'tick':
      setState({ quotes: { ...state.quotes, [`${e.account_id}|${e.symbol}`]: { bid: e.bid, ask: e.ask, time_ms: e.time_ms } } });
      break;
    case 'proposal':
      setState({ proposals: [e.proposal, ...state.proposals].slice(0, 20) });
      break;
    case 'risk_event':
      if (e.action === 'blocked') toast(`Blocked: ${e.rule}`, 'bad');
      else toast(`${e.rule}: ${e.action}`, e.action === 'close_all' || e.action === 'lock' ? 'bad' : 'info');
      break;
    case 'alert':
      toast(`🔔 ${e.message}`, 'info');
      beep();
      break;
    case 'trade_closed': {
      const t = e.trade;
      toast(`${t.symbol} closed ${t.net >= 0 ? '+' : ''}${t.net} (${t.r_multiple ?? '–'}R), journal updated`, t.net >= 0 ? 'good' : 'bad');
      break;
    }
  }
});

/** Two short tones for alerts (no audio file needed). */
let audio: AudioContext | null = null;
function beep() {
  try {
    audio = audio || new AudioContext();
    const t0 = audio.currentTime;
    for (const [i, f] of [880, 1320].entries()) {
      const o = audio.createOscillator(), g = audio.createGain();
      o.frequency.value = f; o.connect(g); g.connect(audio.destination);
      g.gain.setValueAtTime(0.0001, t0 + i * 0.18); g.gain.exponentialRampToValueAtTime(0.2, t0 + i * 0.18 + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.18 + 0.16);
      o.start(t0 + i * 0.18); o.stop(t0 + i * 0.18 + 0.17);
    }
  } catch { /* audio blocked until the first click */ }
}

/** Approve or refuse a pending remote device (non-blocking; every PC window shows the same banner). */
export async function answerRemote(id: string, approve: boolean) {
  setState({ remotePending: state.remotePending.filter((x) => x.id !== id) });
  try {
    await api(`/remote/devices/${id}/${approve ? 'approve' : 'revoke'}`, { method: 'POST' });
    toast(approve ? 'Remote device approved' : 'Remote device refused', approve ? 'good' : 'info');
  } catch (err: any) { toast(`Remote device: ${err.message}`, 'bad'); }
}
