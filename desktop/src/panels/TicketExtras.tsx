// Ticket advanced controls (UX-11): pending expiry, max deviation, SL/TP preset chips and saved
// order presets per symbol. Preferences only: a preset never carries a price or an armed switch,
// and applying one only fills the form; the trader still reviews and presses Buy/Sell.
import { useEffect, useState } from 'react';
import { toast } from '../lib/store';
import {
  SL_TP_PRESETS, applySlTpPreset, parsePresets, removePreset, serializePresets, upsertPreset,
  type OrderPreset, type TicketExpiry,
} from './ticketRules';

const presetKey = (symbol: string) => `tt.ticket.presets.${symbol}`;
function loadPresets(symbol: string): OrderPreset[] {
  try { return parsePresets(localStorage.getItem(presetKey(symbol))); } catch { return []; }
}
function storePresets(symbol: string, list: OrderPreset[]) {
  try { localStorage.setItem(presetKey(symbol), serializePresets(list)); } catch { /* storage full */ }
}

export interface TicketExtrasProps {
  symbol: string;
  pending: boolean; // expiry only means something on a pending order
  expiry: TicketExpiry; onExpiry: (v: TicketExpiry) => void;
  deviation: string; onDeviation: (v: string) => void;
  onSlTp: (v: { sl: string; slUnit: 'pips'; tp: string; tpUnit: 'pips' }) => void;
  current: Omit<OrderPreset, 'name'>;
  onApplyPreset: (p: OrderPreset) => void;
}

export function TicketExtras(p: TicketExtrasProps) {
  const [open, setOpen] = useState(false);
  const [presets, setPresets] = useState<OrderPreset[]>(() => loadPresets(p.symbol));
  const [name, setName] = useState('');
  useEffect(() => { setPresets(loadPresets(p.symbol)); setName(''); }, [p.symbol]);
  const save = () => {
    const n = name.trim();
    if (!n) { toast('Name the preset first', 'info'); return; }
    const next = upsertPreset(presets, { ...p.current, name: n });
    setPresets(next); storePresets(p.symbol, next); setName('');
    toast(`Preset "${n}" saved for ${p.symbol}`, 'good');
  };
  const drop = (n: string) => {
    const next = removePreset(presets, n);
    setPresets(next); storePresets(p.symbol, next);
  };
  return (
    <div className="ticket-extras">
      <button type="button" className="ticket-extras-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} Advanced: expiry, deviation, presets
      </button>
      {open && (
        <div className="ticket-extras-body">
          <label className="field"><span>Pending expiry</span>
            <select aria-label="Pending expiry" value={p.expiry} disabled={!p.pending}
              onChange={(e) => p.onExpiry(e.target.value as TicketExpiry)}>
              <option value="gtc">GTC (until cancelled)</option>
              <option value="day">Day (expires end of day)</option>
            </select>
            {!p.pending && <small className="muted">pending orders only</small>}
          </label>
          <label className="field"><span>Max deviation, points</span>
            <input aria-label="Max deviation points" inputMode="numeric" value={p.deviation}
              onChange={(e) => p.onDeviation(e.target.value)} />
            <small className="muted">slippage the broker may fill within; 0–1000</small>
          </label>
          <div className="field"><span>SL / TP preset (pips)</span>
            <span className="preset-chips">
              {SL_TP_PRESETS.map((c) => (
                <button key={c.label} type="button" onClick={() => p.onSlTp(applySlTpPreset(c))}>{c.label}</button>
              ))}
            </span>
          </div>
          <div className="field"><span>Order presets for {p.symbol}</span>
            {presets.length > 0 && (
              <span className="preset-chips">
                {presets.map((pr) => (
                  <span key={pr.name} className="preset-chip">
                    <button type="button" onClick={() => p.onApplyPreset(pr)}>{pr.name}</button>
                    <button type="button" aria-label={`Delete preset ${pr.name}`} onClick={() => drop(pr.name)}>✕</button>
                  </span>
                ))}
              </span>
            )}
            <span className="preset-save">
              <input aria-label="Preset name" placeholder="preset name" value={name} onChange={(e) => setName(e.target.value)} />
              <button type="button" onClick={save}>Save preset</button>
            </span>
            <small className="muted">A preset fills the form only; it never sends and holds no price.</small>
          </div>
        </div>
      )}
    </div>
  );
}
