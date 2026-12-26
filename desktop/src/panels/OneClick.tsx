// One-click trading (Exness-style): a Sell | lots | Buy strip over the chart that sends a market
// order with saved lots and SL/TP distances, without a confirmation step.
// Safety: the switch is per account and lives only in this window's memory (off after a reload, in
// a new window and after a workspace import). Only lots / SL / TP / the lot cap are saved. Turning
// it off in any window turns it off in every window (storage event). LIVE and PROP accounts need
// a second, typed, session-only switch and are capped at "max lots". Every order still goes through
// the engine's risk checks (stop loss required, 1% / 5% / 20% guards), so a click can be refused.
import { useEffect, useState, useSyncExternalStore } from 'react';
import { api, newOrderId } from '../lib/api';
import { notify, toast, useApp } from '../lib/store';
import {
  freshOneClickState, isRealMoney, mergeRemoteOneClick, oneClickBlocked, parseDecimal, parseOneClickStored,
  realMoneyConfirmed, realMoneyWord, serializeOneClick, type OneClickCfg, type OneClickWindowState,
} from './tradeRules';
import { BracketPicker, bracketLevels, bracketsLoaded, getPickedBracket, reloadBrackets, usableBracket, useBrackets, usePickedBracket } from './Brackets';
import { pickedBracketBlock } from './bracketRules';

export type { OneClickCfg } from './tradeRules';
export { oneClickBlocked } from './tradeRules';

const subs = new Set<() => void>();
const PREFIX = 'tt.oneclick.';
const key = (acc: string) => `${PREFIX}${acc}`;
const cache = new Map<string, OneClickWindowState>();
const emit = () => subs.forEach((f) => f());

function safeGet(k: string): string | null { try { return localStorage.getItem(k); } catch { return null; } }
function stateOf(acc: string): OneClickWindowState {
  let st = cache.get(acc);
  if (!st) { st = freshOneClickState(safeGet(key(acc))); cache.set(acc, st); }
  return st;
}

export function getOneClick(acc: string): OneClickCfg { return stateOf(acc).cfg; }

/** Change this account's one-click settings in this window. Disarming is broadcast to every window. */
export function setOneClick(acc: string, patch: Partial<OneClickCfg>) {
  if (!acc) return;
  const cur = stateOf(acc);
  const cfg: OneClickCfg = { ...cur.cfg, ...patch };
  if (!cfg.on) cfg.allowLive = false; // switching one-click off also drops the no-confirmation switch
  const stored = parseOneClickStored(safeGet(key(acc)));
  const now = Date.now();
  const offAt = cur.cfg.on && !cfg.on ? Math.max(now, stored.offAt + 1) : Math.max(cur.offAt, stored.offAt);
  const liveOffAt = cur.cfg.allowLive && !cfg.allowLive ? Math.max(now, stored.liveOffAt + 1) : Math.max(cur.liveOffAt, stored.liveOffAt);
  cache.set(acc, { cfg, offAt, liveOffAt });
  try { localStorage.setItem(key(acc), serializeOneClick({ lots: cfg.lots, slPips: cfg.slPips, tpPips: cfg.tpPips, maxLots: cfg.maxLots, offAt, liveOffAt })); } catch { /* storage full or blocked: this window still has it */ }
  emit();
}

/** Turn one-click (and the live switch) off on every account in this and every other window. */
export function disarmAllOneClick() {
  const accs = new Set<string>(cache.keys());
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k?.startsWith(PREFIX)) accs.add(k.slice(PREFIX.length)); } } catch { /* ignore */ }
  for (const a of accs) {
    const stored = parseOneClickStored(safeGet(key(a)));
    const t = Math.max(Date.now(), stored.offAt + 1, stored.liveOffAt + 1);
    const next = { ...stored, offAt: t, liveOffAt: t };
    cache.set(a, freshOneClickState(serializeOneClick(next)));
    try { localStorage.setItem(key(a), serializeOneClick(next)); } catch { /* ignore */ }
  }
  emit();
}

// another window changed a record: take its preferences; it may disarm us, never arm us
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.storageArea && e.storageArea !== localStorage) return;
    if (e.key == null) { for (const [a, st] of cache) cache.set(a, mergeRemoteOneClick(st, null)); emit(); return; }
    if (!e.key.startsWith(PREFIX)) return;
    const acc = e.key.slice(PREFIX.length);
    const cur = cache.get(acc);
    if (cur) cache.set(acc, mergeRemoteOneClick(cur, e.newValue));
    emit();
  });
}

export function useOneClick(acc: string): OneClickCfg {
  return useSyncExternalStore((cb) => { subs.add(cb); return () => { subs.delete(cb); }; }, () => getOneClick(acc));
}

export async function oneClickOrder(acc: string, symbol: string, side: 'buy' | 'sell', ref: { bid: number; ask: number }, cfg: OneClickCfg, kind?: string) {
  const blocked = oneClickBlocked(cfg, kind);
  if (blocked) { toast(`Not sent: ${blocked}`, 'bad'); return; }
  const entry = side === 'buy' ? ref.ask : ref.bid;
  const level = async (role: 'sl' | 'tp', pips: number) => pips > 0
    ? (await api<{ price: number }>('/level_price', { json: { account_id: acc, symbol, side, entry, kind: 'pips', value: pips, volume: cfg.lots, role } })).price
    : null;
  // a picked bracket template gives SL / TP instead of the pips (its rules attach on fill); sizing stays the lots
  const picked = getPickedBracket('oneclick', acc);
  if (picked && !bracketsLoaded(acc)) {
    try { await reloadBrackets(acc); } catch (e: any) { toast(`Not sent: ${e.message}`, 'bad'); return; }
  }
  const bracketBlock = pickedBracketBlock(picked, bracketsLoaded(acc), !!usableBracket('oneclick', acc));
  if (bracketBlock) { toast(`Not sent: ${bracketBlock}`, 'bad'); return; }
  const tpl = usableBracket('oneclick', acc);
  const [sl, tp] = tpl
    ? await bracketLevels(acc, symbol, side, tpl.id, entry).then((lv) => [lv.sl, lv.tp] as const)
    : await Promise.all([level('sl', cfg.slPips), level('tp', cfg.tpPips)]);
  // Disarming (this window or another) during the level lookup must stop the send.
  const still = oneClickBlocked(getOneClick(acc), kind);
  if (still) { toast(`Not sent: ${still}`, 'bad'); return; }
  const r = await api('/orders', { json: { client_order_id: newOrderId('1c'), account_id: acc, symbol, side, type: 'market', volume: cfg.lots, sl, tp, t_ui_ms: Date.now(), comment: 'one-click', ...(tpl ? { bracket: tpl.id } : {}) } });
  if (r.ok) {
    const msg = `${side.toUpperCase()} ${r.decision.volume} ${symbol} filled at ${r.result.fill_price ?? entry}`;
    toast(msg, 'good'); notify('fill', msg, 'good');
  } else if (r.status === 'unknown') {
    toast(`Outcome unknown (${r.message}). Check Positions before sending again; new orders stay blocked until it is resolved.`, 'bad');
  } else {
    toast(`Not sent: ${[...(r.decision?.reasons || []), r.result?.message, r.message].filter(Boolean).join('; ') || 'rejected'}`, 'bad');
  }
}

/** A decimal box that keeps what is typed ("0.", "0,0") and saves the number it parses to. */
function NumBox({ value, onValue, label }: { value: number; onValue: (n: number) => void; label: string }) {
  const [text, setText] = useState(String(value));
  useEffect(() => { if ((parseDecimal(text) ?? 0) !== value) setText(String(value)); }, [value]); // changed elsewhere (an empty box is 0)
  return <input aria-label={label} inputMode="decimal" value={text} onChange={(e) => { setText(e.target.value); onValue(parseDecimal(e.target.value) ?? 0); }} />;
}

export function OneClickStrip() {
  const acc = useApp((s) => s.activeAccount);
  const account = useApp((s) => s.accounts[s.activeAccount]);
  const symbol = useApp((s) => s.activeSymbol);
  const quote = useApp((s) => s.quotes[`${s.activeAccount}|${s.activeSymbol}`]);
  const cfg = useOneClick(acc);
  const [busy, setBusy] = useState(false);
  const pickedId = usePickedBracket('oneclick', acc);
  const tpl = useBrackets(acc).find((t) => t.id === pickedId && !t.invalid) ?? null;
  if (!acc || !cfg.on) return null;
  const blocked = oneClickBlocked(cfg, account?.kind);
  const digits = quote ? Math.max(2, (String(quote.bid).split('.')[1] || '').length) : 2;
  const go = async (side: 'buy' | 'sell') => {
    if (!quote || busy || blocked) return;
    setBusy(true);
    try { await oneClickOrder(acc, symbol, side, quote, cfg, account?.kind); } catch (e: any) { toast(`One-click: ${e.message}`, 'bad'); } finally { setBusy(false); }
  };
  return (
    <div className={`oneclick ${account?.kind || ''}`} title={blocked || (tpl ? `One click sends a market order: ${cfg.lots} lot with the bracket ${tpl.name} (${tpl.summary})` : `One click sends a market order: ${cfg.lots} lot, SL ${cfg.slPips || '–'} pips, TP ${cfg.tpPips || '–'} pips`)}>
      <button className="oc-sell" disabled={!quote || busy || !!blocked} onClick={() => go('sell')}>SELL<b>{quote ? quote.bid.toFixed(digits) : '—'}</b></button>
      <NumBox key={acc} label="lots" value={cfg.lots} onValue={(n) => setOneClick(acc, { lots: n })} />
      <button className="oc-buy" disabled={!quote || busy || !!blocked} onClick={() => go('buy')}>BUY<b>{quote ? quote.ask.toFixed(digits) : '—'}</b></button>
    </div>
  );
}

export function OneClickSettings() {
  const acc = useApp((s) => s.activeAccount);
  const account = useApp((s) => s.accounts[s.activeAccount]);
  const cfg = useOneClick(acc);
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState('');
  useEffect(() => { setConfirming(false); setTyped(''); }, [acc]);
  const real = isRealMoney(account?.kind);
  const word = realMoneyWord(account?.kind);
  const K = (account?.kind || '').toUpperCase();
  const blocked = oneClickBlocked(cfg, account?.kind);
  const allow = () => {
    if (!cfg.on || !realMoneyConfirmed(typed, account?.kind)) return;
    setOneClick(acc, { allowLive: true }); setConfirming(false); setTyped('');
  };
  return (
    <div className="oc-settings" key={acc}>
      <label className="inline"><input type="checkbox" checked={cfg.on} onChange={(e) => setOneClick(acc, { on: e.target.checked })} /> One-click trading on this account</label>
      <label>Lots<NumBox label="One-click lots" value={cfg.lots} onValue={(n) => setOneClick(acc, { lots: n })} /></label>
      <label>Stop loss, pips<NumBox label="One-click stop loss pips" value={cfg.slPips} onValue={(n) => setOneClick(acc, { slPips: n })} /></label>
      <label>Take profit, pips<NumBox label="One-click take profit pips" value={cfg.tpPips} onValue={(n) => setOneClick(acc, { tpPips: n })} /></label>
      <BracketPicker place="oneclick" label="Bracket (instead of the pips)" />
      {real && <label>Max lots per click ({K})<NumBox label="One-click max lots" value={cfg.maxLots} onValue={(n) => setOneClick(acc, { maxLots: n })} /></label>}
      {real && (cfg.allowLive
        ? <label className="inline bad"><input type="checkbox" checked onChange={() => setOneClick(acc, { allowLive: false })} /> One-click allowed on this {K} account (no confirmation) until the app reloads</label>
        : confirming
          ? (
            <div className="oc-confirm">
              <span className="bad">One click will send real-money orders on {account?.name} with no confirmation, up to {cfg.maxLots} lots each, until the app reloads. Type <b>{word}</b> to allow it.</span>
              <span className="oc-confirm-row">
                <input aria-label={`Type ${word} to confirm`} autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') allow(); }} />
                <button className="danger" disabled={!cfg.on || !realMoneyConfirmed(typed, account?.kind)} onClick={allow}>Allow</button>
                <button onClick={() => { setConfirming(false); setTyped(''); }}>Cancel</button>
              </span>
            </div>
          )
          : <label className="inline bad"><input type="checkbox" checked={false} disabled={!cfg.on} onChange={() => setConfirming(true)} /> Allow one-click on this {K} account (no confirmation){!cfg.on && ' — turn one-click on first'}</label>)}
      {cfg.on && blocked && <div className="warn">! {blocked}</div>}
      <div className="muted">Buy and Sell buttons appear on the chart. The switch is for this window and turns off when the app reloads. A stop loss is required by your risk rules, so set the SL pips.</div>
    </div>
  );
}
