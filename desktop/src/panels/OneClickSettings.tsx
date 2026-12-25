// Order -> One-click settings: lazy chunk (2026-12-25 perf, entry chunk at
// budget). Only shown when the trader opens the One-click mode in the order
// ticket, so it loads on first open; the chart strip and its safety state
// stay eager in OneClick. The typed LIVE/PROP switch is unchanged.
import { useEffect, useState } from 'react';
import { useApp } from '../lib/store';
import { isRealMoney, realMoneyConfirmed, realMoneyWord } from './tradeRules';
import { NumBox, setOneClick, useOneClick } from './OneClick';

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
      <div className="muted">Buy and Sell buttons appear on the chart. The switch is for this window and turns off when the app reloads. A stop loss is required by your risk rules, so set the SL pips.</div>
    </div>
  );
}
