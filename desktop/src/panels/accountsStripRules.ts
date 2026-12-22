// UX-03: pure view-model behind the all-accounts risk strip (AccountsStrip.tsx).
// The engine already polls every account and pushes an `account` event per account
// (engine.py _poll_once/_emit_account), and the store keeps them all — so the strip is
// a read-only view over data the app already has; no extra engine endpoint is needed.
// No React, no DOM: unit tested in test/accountsStripRules.test.ts.
import { fmtMoney, guardMeters, type GuardLevel } from './manageRules.ts';

/** The slice of an engine account view (store.ts AccountView) the strip reads. */
export interface StripAccount {
  id: string; name: string; color?: string; kind: 'live' | 'demo' | 'prop';
  status: string; error?: string; locked?: boolean; lock_reason?: string; kill_switch?: boolean;
  currency?: string; equity?: number; pnl_today?: number;
  daily_loss_used_pct?: number; daily_loss_limit_pct?: number; drawdown_pct?: number; max_dd_pct?: number;
  guard?: GuardLevel[]; paused_until_ms?: number;
}

export type Tone = 'good' | 'warn' | 'bad';

export interface ChipGuard {
  /** short limit name, e.g. Daily / Prop daily / Max DD */
  label: string;
  /** percent of that limit already used (0-100+, rounded) */
  usedPct: number;
  /** bar fill 0..1 */
  fill: number;
  tone: Tone;
  /** distance left before the guard acts, e.g. "750.00 left" / "0.75% left" */
  roomText: string;
}

export interface AccountChip {
  id: string; name: string; kind: StripAccount['kind']; kindLabel: string; color: string;
  active: boolean;
  statusTone: 'ok' | 'warn' | 'bad'; statusText: string;
  equityText: string; pnlText: string; pnlTone: Tone;
  guard: ChipGuard | null;
  badge: { text: string; tone: Tone } | null;
  positionsText: string;
  /** needs attention without switching: guard >=80% used, kill/lock, or account down */
  alert: boolean;
  tooltip: string; ariaLabel: string;
}

const KIND_RANK: Record<string, number> = { live: 0, prop: 1, demo: 2 };

function signed(n: number): string {
  return `${n >= 0 ? '+' : '-'}${fmtMoney(Math.abs(n))}`;
}

/** The limit closest to acting (used fraction relative to its acting point), or null. */
function worstGuard(a: StripAccount): { guard: ChipGuard; detail: string[] } | null {
  const meters = guardMeters(a.guard, a.currency);
  if (meters.length) {
    const worst = meters.reduce((w, m) => (m.fill / m.breachAt > w.fill / w.breachAt ? m : w));
    return {
      guard: { label: worst.short, usedPct: Math.round(worst.fill * 100), fill: worst.fill, tone: worst.tone, roomText: `${fmtMoney(worst.room)} left` },
      detail: meters.map((m) => m.tooltip),
    };
  }
  if (a.equity == null) return null;
  // No live guard levels (e.g. guard not computed yet): same daily/DD fallback as the top bar.
  const rows = [
    { label: 'Daily', used: a.daily_loss_used_pct ?? 0, limit: a.daily_loss_limit_pct ?? 5 },
    { label: 'Max DD', used: a.drawdown_pct ?? 0, limit: a.max_dd_pct ?? 20 },
  ].filter((r) => r.limit > 0).map((r) => ({ ...r, frac: Math.min(1, Math.max(0, r.used / r.limit)) }));
  if (!rows.length) return null;
  const w = rows.reduce((x, r) => (r.frac > x.frac ? r : x));
  return {
    guard: {
      label: w.label, usedPct: Math.round(w.frac * 100), fill: w.frac,
      tone: w.frac >= 0.8 ? 'bad' : w.frac >= 0.5 ? 'warn' : 'good',
      roomText: `${Math.max(0, w.limit - w.used).toFixed(2)}% left`,
    },
    detail: rows.map((r) => `${r.label}: ${r.used.toFixed(2)}% used of ${r.limit}%`),
  };
}

function badge(a: StripAccount): AccountChip['badge'] {
  if (a.kill_switch) return { text: 'KILL', tone: 'bad' };
  if (a.locked) return { text: a.lock_reason || 'locked', tone: 'bad' };
  if (a.paused_until_ms && a.paused_until_ms > Date.now()) {
    return { text: `paused till ${new Date(a.paused_until_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`, tone: 'warn' };
  }
  return null;
}

/** One chip per account, risk-first (live, prop, demo; then name) so the order never shuffles. */
export function accountChips(
  accounts: StripAccount[],
  positions: Record<string, { profit: number }[]>,
  activeId: string,
): AccountChip[] {
  return [...accounts]
    .sort((x, y) => (KIND_RANK[x.kind] ?? 3) - (KIND_RANK[y.kind] ?? 3) || x.name.localeCompare(y.name))
    .map((a) => {
      const connected = a.status === 'connected';
      const statusTone = connected ? 'ok' : a.status === 'starting' ? 'warn' : 'bad';
      const statusText = connected ? 'connected' : a.status === 'starting' ? 'starting' : 'offline';
      const g = worstGuard(a);
      const b = badge(a);
      const pos = positions[a.id] || [];
      const floating = pos.reduce((s, p) => s + (p.profit || 0), 0);
      const equityText = a.equity == null ? '—' : fmtMoney(a.equity, a.currency);
      const pnlText = a.pnl_today == null ? '—' : signed(a.pnl_today);
      const guardText = g ? `${g.guard.label} guard ${g.guard.usedPct}% used, ${g.guard.roomText}` : 'guard unknown';
      const tooltip = [
        `${a.name} · ${a.kind.toUpperCase()} · ${statusText}${a.error && !connected ? `: ${a.error}` : ''}`,
        `Equity ${equityText} · today ${pnlText}${a.currency ? ` ${a.currency}` : ''}`,
        ...(g ? g.detail : []),
        ...(pos.length ? [`${pos.length} open position${pos.length === 1 ? '' : 's'}, floating ${signed(floating)}`] : []),
        ...(b ? [b.text === 'KILL' ? 'Kill switch ON: new orders blocked' : b.text] : []),
        'Click to switch to this account',
      ].join('\n');
      return {
        id: a.id, name: a.name, kind: a.kind, kindLabel: a.kind.toUpperCase(), color: a.color || '',
        active: a.id === activeId, statusTone, statusText,
        equityText, pnlText, pnlTone: (a.pnl_today ?? 0) >= 0 ? 'good' : 'bad',
        guard: g?.guard ?? null, badge: b,
        positionsText: pos.length ? `${pos.length} open · ${signed(floating)}` : '',
        alert: statusTone === 'bad' || b?.tone === 'bad' || (g != null && g.guard.usedPct >= 80),
        tooltip,
        ariaLabel: `${a.name}, ${a.kind.toUpperCase()}, ${statusText}, equity ${equityText}, today ${pnlText}, ${guardText}${b ? `, ${b.text}` : ''}. Switch to this account.`,
      };
    });
}

export interface StripTotal { currency: string; equity: number; pnlToday: number; accounts: number }

/** Aggregate equity / day P/L per currency (never summed across currencies; unknown equity skipped). */
export function stripTotals(accounts: StripAccount[]): StripTotal[] {
  const byCur = new Map<string, StripTotal>();
  for (const a of accounts) {
    if (a.equity == null) continue;
    const cur = a.currency || '';
    const t = byCur.get(cur) || { currency: cur, equity: 0, pnlToday: 0, accounts: 0 };
    t.equity = Math.round((t.equity + a.equity) * 100) / 100;
    t.pnlToday = Math.round((t.pnlToday + (a.pnl_today ?? 0)) * 100) / 100;
    t.accounts += 1;
    byCur.set(cur, t);
  }
  return [...byCur.values()].sort((x, y) => y.accounts - x.accounts || x.currency.localeCompare(y.currency));
}
