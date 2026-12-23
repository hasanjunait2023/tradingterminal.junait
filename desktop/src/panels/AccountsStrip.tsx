// UX-03: all-accounts risk strip — every account's equity, day P/L, guard distance and
// lock/kill state, visible without switching accounts. Click a chip to switch (same
// setState the TopBar account select uses). Read-only: data comes from the per-account
// `account` events the engine already pushes for every account into the store.
import { memo, useEffect, useRef, useState } from 'react';
import { setState, useApp } from '../lib/store';
import { fmtMoney } from './manageRules';
import { accountChips, stripTotals, type AccountChip } from './accountsStripRules';
import './accountsStripRules.css';

const Chip = memo(function Chip({ chip }: { chip: AccountChip }) {
  return (
    <button
      type="button"
      className={`acct-chip${chip.active ? ' active' : ''}${chip.alert ? ' alert' : ''}`}
      style={chip.color ? { borderLeftColor: chip.color } : undefined}
      title={chip.tooltip}
      aria-label={chip.ariaLabel}
      aria-pressed={chip.active}
      onClick={() => setState({ activeAccount: chip.id })}
    >
      <span className={`dot ${chip.statusTone}`} aria-hidden="true" />
      <span className="acct-name">{chip.name}</span>
      <span className={`badge ${chip.kind}`}>{chip.kindLabel}</span>
      <span className="acct-equity">{chip.equityText}</span>
      <span className={`acct-pnl ${chip.pnlTone}`}>{chip.pnlText}</span>
      {chip.guard && (
        <span className="acct-guard">
          <span className="acct-guard-track" role="meter" aria-hidden="true">
            <span className={`acct-guard-fill ${chip.guard.tone}`} style={{ width: `${Math.min(100, chip.guard.fill * 100)}%` }} />
          </span>
          <span className={chip.guard.tone}>{chip.guard.label} {chip.guard.usedPct}% · {chip.guard.roomText}</span>
        </span>
      )}
      {chip.positionsText && <span className="muted">{chip.positionsText}</span>}
      {chip.badge && <span className={`chip ${chip.badge.tone}`}>{chip.badge.text}</span>}
      {chip.statusText !== 'connected' && <span className="muted">{chip.statusText}</span>}
    </button>
  );
}, (prev, next) => JSON.stringify(prev.chip) === JSON.stringify(next.chip));
// ^ account events land ~2x/s per account; skip re-rendering chips whose displayed values did not change

/** Accounts live in the top-bar popover now (Boss 2026-12-22: strip row ate chart space).
 * One click: every account equity/day/guard, click chip switches. No info loss. */
export function AccountsMenu() {
  const accounts = useApp((s) => s.accounts);
  const positions = useApp((s) => s.positions);
  const activeId = useApp((s) => s.activeAccount);
  const connected = useApp((s) => s.connected);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    addEventListener('pointerdown', close); addEventListener('keydown', esc);
    return () => { removeEventListener('pointerdown', close); removeEventListener('keydown', esc); };
  }, [open]);
  const list = Object.values(accounts);
  if (list.length < 2) return null;
  const chips = accountChips(list, positions, activeId);
  const totals = stripTotals(list);
  const alert = chips.some((c) => c.alert);
  return (
    <div className="acct-menu" ref={ref}>
      <button type="button" className={alert ? 'alert' : ''} aria-haspopup="dialog" aria-expanded={open}
        title="All accounts: equity, day P/L, guard" onClick={() => setOpen(!open)}>
        Accounts {totals.map((t) => fmtMoney(t.equity, t.currency)).join(' · ')} ▾
      </button>
      {open && (
        <div className={`acct-pop${connected ? '' : ' stale'}`} role="dialog" aria-label="All accounts">
          <div className="acct-strip-total">All{totals.map((t) => (
            <span key={t.currency}> {fmtMoney(t.equity, t.currency)} <span className={t.pnlToday >= 0 ? 'good' : 'bad'}>{t.pnlToday >= 0 ? '+' : '-'}{fmtMoney(Math.abs(t.pnlToday))}</span></span>
          ))}{!connected && <span className="warn"> engine offline</span>}</div>
          {chips.map((chip) => <Chip key={chip.id} chip={chip} />)}
        </div>
      )}
    </div>
  );
}

export function AccountsStrip() {
  const accounts = useApp((s) => s.accounts);
  const positions = useApp((s) => s.positions);
  const activeId = useApp((s) => s.activeAccount);
  const connected = useApp((s) => s.connected);
  const list = Object.values(accounts);
  // One account is already fully shown in the TopBar; the strip earns its row from two up.
  if (list.length < 2) return null;
  const chips = accountChips(list, positions, activeId);
  const totals = stripTotals(list);
  return (
    <div className={`acct-strip${connected ? '' : ' stale'}`} role="group" aria-label="All accounts risk strip">
      <span className="acct-strip-total" title={connected ? 'Total equity and today P/L across accounts, per currency' : 'Engine disconnected: last known values'}>
        All{totals.map((t) => (
          <span key={t.currency}> {fmtMoney(t.equity, t.currency)} <span className={t.pnlToday >= 0 ? 'good' : 'bad'}>{t.pnlToday >= 0 ? '+' : '-'}{fmtMoney(Math.abs(t.pnlToday))}</span></span>
        ))}
        {!connected && <span className="warn"> engine offline</span>}
      </span>
      {chips.map((chip) => <Chip key={chip.id} chip={chip} />)}
    </div>
  );
}
