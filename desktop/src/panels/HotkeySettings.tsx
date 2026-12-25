// Order -> Hotkeys settings: lazy chunk (2026-12-25 perf, entry chunk at
// budget). Only shown when the trader opens the Hotkeys mode in the order
// ticket, so it loads on first open; the armed-keys host and listener stay
// eager in TradeHotkeys. Arming rules are unchanged (see TradeHotkeys).
import { useEffect, useState } from 'react';
import { useApp } from '../lib/store';
import { useOneClick } from './OneClick';
import { HOTKEY_ACTIONS, bindingConflict, comboOf, hotkeyBlocked, type HotkeyAction } from './hotkeyRules';
import { isRealMoney, realMoneyConfirmed, realMoneyWord } from './tradeRules';
import {
  getBindings, getHotkeyArm, getPartialPct, loadSuggestedBindings, setBinding,
  setHotkeyArm, setPartialPct, useHotkeys,
} from './TradeHotkeys';
import './hotkeys.css';

export function HotkeySettings() {
  useHotkeys();
  const acc = useApp((s) => s.activeAccount);
  const account = useApp((s) => s.accounts[s.activeAccount]);
  const prefs = useOneClick(acc);
  const arm = getHotkeyArm(acc);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState('');
  const [err, setErr] = useState<Partial<Record<HotkeyAction, string>>>({});
  useEffect(() => { setConfirming(false); setTyped(''); }, [acc]);
  const real = isRealMoney(account?.kind);
  const word = realMoneyWord(account?.kind);
  const K = (account?.kind || '').toUpperCase();
  const allow = () => { if (arm.on && realMoneyConfirmed(typed, account?.kind)) { setHotkeyArm(acc, { allowLive: true }); setConfirming(false); setTyped(''); } };
  const blockedOrder = hotkeyBlocked('buy', { on: true, allowLive: true }, prefs, account?.kind);
  const record = (id: HotkeyAction) => (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Tab') return;
    e.preventDefault(); e.stopPropagation();
    if (e.key === 'Escape') { (e.target as HTMLInputElement).blur(); return; }
    if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey) { setBinding(id, null); setErr({ ...err, [id]: undefined }); return; }
    const c = comboOf(e.nativeEvent);
    if (!c) return;
    const why = bindingConflict(c, id, getBindings());
    if (why) { setErr({ ...err, [id]: `${c}: ${why}` }); return; }
    setBinding(id, c); setErr({ ...err, [id]: undefined });
  };
  return (
    <div className="oc-settings hk-settings" key={acc}>
      <label className="inline"><input type="checkbox" checked={arm.on} onChange={(e) => setHotkeyArm(acc, { on: e.target.checked })} /> Arm trading hotkeys on this account</label>
      {real && (arm.allowLive
        ? <label className="inline bad"><input type="checkbox" checked onChange={() => setHotkeyArm(acc, { allowLive: false })} /> Hotkeys allowed on this {K} account (no confirmation) until the app reloads</label>
        : confirming
          ? (
            <div className="oc-confirm">
              <span className="bad">A key press will send or close real-money orders on {account?.name} with no confirmation, up to {prefs.maxLots} lots each, until the app reloads. Type <b>{word}</b> to allow it.</span>
              <span className="oc-confirm-row">
                <input aria-label={`Type ${word} to allow hotkeys`} autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') allow(); }} />
                <button className="danger" disabled={!arm.on || !realMoneyConfirmed(typed, account?.kind)} onClick={allow}>Allow</button>
                <button onClick={() => { setConfirming(false); setTyped(''); }}>Cancel</button>
              </span>
            </div>
          )
          : <label className="inline bad"><input type="checkbox" checked={false} disabled={!arm.on} onChange={() => setConfirming(true)} /> Allow hotkeys on this {K} account (no confirmation){!arm.on && ' — arm them first'}</label>)}
      <div className="muted">Orders use the one-click settings: {prefs.lots} lot, SL {prefs.slPips || '–'} pips, TP {prefs.tpPips || '–'} pips{real ? `, cap ${prefs.maxLots} lots` : ''} (change them in One-click).</div>
      {blockedOrder && <div className="warn">! Buy, Sell and Reverse: {blockedOrder}</div>}
      <label>Partial close, % of each position on the symbol
        <input key={getPartialPct()} aria-label="Partial close percent" inputMode="numeric" defaultValue={getPartialPct()}
          onBlur={(e) => setPartialPct(Number(e.target.value))}
          onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
      </label>
      <div><button onClick={() => loadSuggestedBindings()}>Load suggested keys</button>
        <span className="muted"> fills only unbound actions; keys still do nothing until armed above.</span></div>
      <div className="hk-list" role="list" aria-label="Trading hotkeys">
        {HOTKEY_ACTIONS.map((a) => (
          <div key={a.id} className="hk-row" role="listitem">
            <span className="hk-label">{a.label}</span>
            <span className="hk-bind">
              <input className="hk-key" aria-label={`Key for ${a.label}`} readOnly value={getBindings()[a.id] ?? ''} placeholder="press keys" onKeyDown={record(a.id)} />
              <button aria-label={`Clear key for ${a.label}`} disabled={!getBindings()[a.id]} onClick={() => setBinding(a.id, null)}>✕</button>
            </span>
            {err[a.id] && <div className="bad hk-err" role="alert">✕ {err[a.id]}</div>}
          </div>
        ))}
      </div>
      <div className="muted">Every key starts unbound. Use Ctrl or Alt (or F1–F10): plain letters change the chart's symbol. Keys do nothing while you type in a field or editor, and nothing at all unless armed. Arming is for this window and ends when the app reloads.</div>
    </div>
  );
}
