// Armed trading hotkeys: buy / sell market, flatten the symbol, break-even, cancel the symbol's
// pending orders, reverse, partial-close the symbol, close-all (asks first), cancel-all pendings,
// and size the one-click lots up/down. Safety:
// * every key is unbound until the trader binds it here, and a binding that clashes with an app,
//   chart or browser shortcut (or a plain letter the chart uses to change symbol) is refused;
// * the keys work only while armed, per account, in this window's memory: off after a reload, in a
//   new window and after a workspace import (nothing about arming is ever stored). Disarming in one
//   window disarms every window; arming never spreads;
// * LIVE and PROP accounts need the typed word (as for one-click) and the one-click lot cap applies;
// * keys are ignored while typing in a field, an editor or a dialog, auto-repeat never fires twice,
//   and one action runs at a time;
// * orders use the one-click lots and SL / TP pips and go through POST /orders, so the engine's risk
//   checks apply (an order without a stop loss is refused before it is sent).
import { useEffect, useState, useSyncExternalStore } from 'react';
import { contract, newOrderId, type OrderResult, type PlaceOrderResponse } from '../lib/api';
import { feedbackToast, getState, notify, toast, useApp } from '../lib/store';
import { getOneClick, setOneClick, useOneClick } from './OneClick';
import { HOTKEY_ACTIONS, HOTKEYS_OFF, actionFor, bindingConflict, clampPartialPct, comboOf, hotkeyBlocked, isTypingTarget, type ElLike, mergeSuggestedBindings, nothingToDo, parseBindingsReport, partialClosePlan, reversePlan, sizeStep, type HotkeyAction, type HotkeyArm, type HotkeyBindings } from './hotkeyRules';
import { isRealMoney, realMoneyConfirmed, realMoneyWord } from './tradeRules';
import './hotkeys.css';
import { Icon } from './Icon';

const BIND_KEY = 'tt.hotkeys.bindings';
const PARTIAL_KEY = 'tt.hotkeys.partial-pct'; // a preference only, like the bindings
let partialPct = (() => { try { const raw = localStorage.getItem(PARTIAL_KEY); return raw == null ? 50 : clampPartialPct(Number(raw)); } catch { return 50; } })();
export function getPartialPct(): number { return partialPct; }
export function setPartialPct(pct: number) {
  partialPct = clampPartialPct(pct); version++;
  try { localStorage.setItem(PARTIAL_KEY, String(partialPct)); } catch { /* this window keeps it */ }
  emit();
}
/** Load the suggested keys for unbound actions. Binds keys only; arming stays the trader's switch. */
export function loadSuggestedBindings() {
  bindings = mergeSuggestedBindings(bindings); version++;
  try { localStorage.setItem(BIND_KEY, JSON.stringify(bindings)); } catch { /* this window keeps it */ }
  emit();
}
const OFF_KEY = 'tt.hotkeys.armed-off'; // a "disarmed at" stamp that reaches every window; never an "on"
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());
const arms = new Map<string, HotkeyArm>(); // this window only
// Stored bindings that no longer survive parsing (became reserved, duplicate, corrupt)
// are surfaced once per distinct set — toast + bell — never dropped silently.
let droppedNoticeShown = '';
function loadBindings(raw: string | null): HotkeyBindings {
  const { bindings: next, dropped } = parseBindingsReport(raw);
  if (dropped.length) {
    // Notice wording lives in a lazy chunk (entry perf budget); bindings
    // themselves apply immediately, only the explanation loads on demand.
    void import('./hotkeyNotice').then(({ droppedBindingsNotice }) => {
      const notice = droppedBindingsNotice(dropped);
      if (notice && notice !== droppedNoticeShown) {
        droppedNoticeShown = notice;
        toast(notice, 'bad');
        notify('system', notice, 'bad');
      }
    }).catch(() => { /* bindings already applied; notice is best-effort */ });
  }
  return next;
}
let bindings: HotkeyBindings = (() => { try { return loadBindings(localStorage.getItem(BIND_KEY)); } catch { return {}; } })();
let version = 0;
let inflight = false;

export function getHotkeyArm(acc: string): HotkeyArm { return arms.get(acc) ?? HOTKEYS_OFF; }
export function getBindings(): HotkeyBindings { return bindings; }
export function setHotkeyArm(acc: string, patch: Partial<HotkeyArm>) {
  if (!acc) return;
  const next = { ...getHotkeyArm(acc), ...patch };
  if (!next.on) next.allowLive = false;
  const wasOn = getHotkeyArm(acc).on;
  arms.set(acc, next); version++;
  if (wasOn && !next.on) broadcastOff();
  emit();
}
export function disarmAllHotkeys(broadcast = true) {
  arms.clear(); version++;
  if (broadcast) broadcastOff();
  emit();
}
function broadcastOff() { try { localStorage.setItem(OFF_KEY, String(Date.now())); } catch { /* ignore */ } }
export function setBinding(action: HotkeyAction, combo: string | null) {
  const next = { ...bindings };
  if (combo) next[action] = combo; else delete next[action];
  bindings = next; version++;
  try { localStorage.setItem(BIND_KEY, JSON.stringify(bindings)); } catch { /* storage full: this window keeps it */ }
  emit();
}
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.storageArea && e.storageArea !== localStorage) return;
    if (e.key == null || e.key === OFF_KEY) { disarmAllHotkeys(false); return; } // another window disarmed (or storage cleared)
    if (e.key === BIND_KEY) { bindings = loadBindings(e.newValue); version++; emit(); }
  });
}
function useHotkeys() {
  useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => version);
}
/** Accounts armed in this window, for the indicator. */
function armedAccounts(): string[] { return [...arms.entries()].filter(([, a]) => a.on).map(([k]) => k); }

// ----- the actions ----------------------------------------------------------------------------------
const refused = (r: PlaceOrderResponse | OrderResult | null | undefined) => [...(('decision' in (r ?? {}) ? (r as PlaceOrderResponse).decision?.reasons : undefined) || []), ('result' in (r ?? {}) ? (r as PlaceOrderResponse).result?.message : undefined), r?.message].filter(Boolean).join('; ') || 'refused';

async function marketOrder(acc: string, symbol: string, side: 'buy' | 'sell', volume: number, comment: string) {
  const { quotes } = getState();
  const q = quotes[`${acc}|${symbol}`];
  if (!q) throw new Error(`no price for ${symbol} yet`);
  const p = getOneClick(acc);
  const entry = side === 'buy' ? q.ask : q.bid;
  const level = async (role: 'sl' | 'tp', pips: number) => pips > 0
    ? (await contract.levelPrice({ account_id: acc, symbol, side, entry, kind: 'pips', value: pips, volume, role })).price
    : null;
  const [sl, tp] = await Promise.all([level('sl', p.slPips), level('tp', p.tpPips)]);
  if (sl == null) throw new Error('no stop loss: set the SL pips in Order → One-click');
  const r = await contract.placeOrder({ client_order_id: newOrderId('hk'), account_id: acc, symbol, side, type: 'market', volume, sl, tp, t_ui_ms: Date.now(), comment });
  if (r.ok) { const m = `${side.toUpperCase()} ${r.decision?.volume ?? volume} ${symbol} filled at ${r.result?.fill_price ?? entry} (hotkey)`; feedbackToast(m, 'good'); notify('fill', m, 'good'); }
  else if (r.status === 'unknown') feedbackToast(`Outcome unknown (${r.message}). Check Positions; new orders stay blocked until it is resolved.`, 'bad');
  else throw new Error(refused(r));
  return r;
}

export async function runHotkeyAction(action: HotkeyAction, acc = getState().activeAccount, symbol = getState().activeSymbol): Promise<boolean> {
  const st = getState();
  const kind = st.accounts[acc]?.kind;
  const positions = st.positions[acc] || [];
  const pendings = st.pendings[acc] || [];
  const label = HOTKEY_ACTIONS.find((a) => a.id === action)?.label.split(':')[0].split(' (')[0] ?? action;
  const plan = action === 'reverse' ? reversePlan(positions, symbol) : null;
  const blocked = hotkeyBlocked(action, getHotkeyArm(acc), getOneClick(acc), kind, plan?.volume) ?? nothingToDo(action, positions, pendings, symbol);
  if (blocked) { toast(`${label}: not done, ${blocked}`, 'bad'); return false; }
  if (inflight) { toast(`${label}: not done, another hotkey action is still running`, 'bad'); return false; }
  inflight = true;
  try {
    switch (action) {
      case 'buy': case 'sell':
        await marketOrder(acc, symbol, action, getOneClick(acc).lots, 'hotkey');
        break;
      case 'flatten': {
        const rs = await contract.closeAll(acc, { which: 'symbol', symbol });
        const bad = (rs || []).filter((r) => r.ok === false);
        toast(bad.length ? `Flatten ${symbol}: ${bad.length} not closed (${refused(bad[0])})` : `Flattened ${symbol}`, bad.length ? 'bad' : 'good');
        break;
      }
      case 'breakeven': {
        let done = 0; const errs: string[] = [];
        for (const p of positions.filter((x) => x.symbol === symbol)) {
          const r = await contract.modifyPosition(acc, p.ticket, { sl: p.open_price }).catch((e: Error) => ({ ok: false, message: e.message }));
          if (r.ok === false) errs.push(`#${p.ticket}: ${r.message}`); else done++;
        }
        toast(errs.length ? `Break-even: ${done} moved, ${errs.length} refused (${errs[0]})` : `Break-even set on ${done} position${done === 1 ? '' : 's'}`, errs.length ? 'bad' : 'good');
        break;
      }
      case 'cancelPendings': {
        let done = 0; const errs: string[] = [];
        for (const o of pendings.filter((x) => x.symbol === symbol)) {
          const r = await contract.cancelOrder(acc, o.ticket).catch((e: Error) => ({ ok: false, message: e.message }));
          if (r.ok === false) errs.push(`#${o.ticket}: ${r.message}`); else done++;
        }
        toast(errs.length ? `Cancel pendings: ${done} cancelled, ${errs.length} refused (${errs[0]})` : `Cancelled ${done} pending order${done === 1 ? '' : 's'} on ${symbol}`, errs.length ? 'bad' : 'good');
        break;
      }
      case 'partialClose': {
        const plan = partialClosePlan(positions, symbol, partialPct);
        if (!plan.length) { toast(`Partial close ${symbol}: position too small to split at ${partialPct}%`, 'bad'); break; }
        let done = 0; const errs: string[] = [];
        for (const leg of plan) {
          const r = await contract.closePosition(acc, leg.ticket, { volume: leg.volume }).catch((e: Error) => ({ ok: false, message: e.message }));
          if (r.ok === false) errs.push(`#${leg.ticket}: ${r.message}`); else done++;
        }
        toast(errs.length ? `Partial close ${symbol} ${partialPct}%: ${done} closed, ${errs.length} refused (${errs[0]})`
          : `Partially closed ${symbol} (${partialPct}% of ${done} position${done === 1 ? '' : 's'})`, errs.length ? 'bad' : 'good');
        break;
      }
      case 'closeAll': {
        // the one hotkey that asks first, even armed: it flattens the whole account
        if (!confirm(`Close ALL ${positions.length} position(s) and cancel ${pendings.length} pending order(s) on this account?`)) break;
        const rs: any[] = await contract.closeAll(acc, { which: 'all' });
        const bad = (rs || []).filter((r) => r.ok === false);
        toast(bad.length ? `Close all: ${bad.length} not done (${refused(bad[0])})` : 'Closed everything on this account', bad.length ? 'bad' : 'good');
        break;
      }
      case 'cancelAll': {
        const rs: any[] = await contract.closeAll(acc, { which: 'pendings' });
        const bad = (rs || []).filter((r) => r.ok === false);
        toast(bad.length ? `Cancel all pendings: ${bad.length} not cancelled (${refused(bad[0])})` : 'Cancelled all pending orders', bad.length ? 'bad' : 'good');
        break;
      }
      case 'sizeUp': case 'sizeDown': {
        const p = getOneClick(acc);
        const lots = sizeStep(p.lots, action === 'sizeUp' ? 1 : -1, 0.01, isRealMoney(kind) ? p.maxLots : undefined);
        setOneClick(acc, { lots });
        toast(`One-click size: ${lots} lots`, 'info');
        break;
      }
      case 'reverse': {
        const rs = await contract.closeAll(acc, { which: 'symbol', symbol });
        const bad = (rs || []).filter((r) => r.ok === false);
        if (bad.length) { toast(`Reverse ${symbol}: stopped, ${bad.length} position(s) not closed (${refused(bad[0])}); nothing new was opened`, 'bad'); break; }
        await marketOrder(acc, symbol, plan!.side, plan!.volume, 'hotkey reverse');
        break;
      }
    }
    return true;
  } catch (e: any) {
    toast(`${label}: ${e.message}`, 'bad');
    return false;
  } finally {
    inflight = false;
  }
}

/** Rows for the keyboard shortcuts sheet. */
export function hotkeySheetGroup(): [string, [string, string][]] {
  return ['Trading hotkeys (armed per account in Order → Hotkeys)', HOTKEY_ACTIONS.map((a) => [a.label, bindings[a.id] ?? 'not bound'])];
}

// ----- the window-wide listener and the "armed" indicator -------------------------------------------
export function TradeHotkeysHost() {
  useHotkeys();
  const acc = useApp((s) => s.activeAccount);
  const accounts = useApp((s) => s.accounts);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const action = actionFor(e, bindings);
      if (!action) return;
      if (isTypingTarget(e.target as ElLike | null) || isTypingTarget(document.activeElement as ElLike | null)) return;
      const a = getState().activeAccount;
      if (!getHotkeyArm(a).on) return; // disarmed: the key does nothing and goes on to whatever else uses it
      e.preventDefault(); e.stopImmediatePropagation();
      void runHotkeyAction(action, a, getState().activeSymbol);
    };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, []);
  const armed = armedAccounts();
  if (!armed.length) return null;
  const here = getHotkeyArm(acc).on;
  const names = armed.map((x) => `${accounts[x]?.name ?? x} (${(accounts[x]?.kind ?? '?').toUpperCase()})`).join(', ');
  return (
    <div className={`hotkeys-armed ${armed.some((x) => isRealMoney(accounts[x]?.kind)) ? 'real' : ''}`} role="status" aria-live="polite" title={`Armed on: ${names}`}>
      <Icon name="keyboard" /><b>Hotkeys armed</b> <span>{here ? names : `on ${names}, not on this account`}</span>
      <button onClick={() => disarmAllHotkeys()}>Disarm</button>
    </div>
  );
}

// ----- settings (Order → Hotkeys) -------------------------------------------------------------------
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
    const why = bindingConflict(c, id, bindings);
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
        <input key={partialPct} aria-label="Partial close percent" inputMode="numeric" defaultValue={partialPct}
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
              <input className="hk-key" aria-label={`Key for ${a.label}`} readOnly value={bindings[a.id] ?? ''} placeholder="press keys" onKeyDown={record(a.id)} />
              <button aria-label={`Clear key for ${a.label}`} disabled={!bindings[a.id]} onClick={() => setBinding(a.id, null)}>✕</button>
            </span>
            {err[a.id] && <div className="bad hk-err" role="alert">✕ {err[a.id]}</div>}
          </div>
        ))}
      </div>
      <div className="muted">Every key starts unbound. Use Ctrl or Alt (or F1–F10): plain letters change the chart's symbol. Keys do nothing while you type in a field or editor, and nothing at all unless armed. Arming is for this window and ends when the app reloads.</div>
    </div>
  );
}
