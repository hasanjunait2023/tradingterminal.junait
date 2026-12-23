import { useEffect, useMemo, useRef, useState } from 'react';
import { setChartSymbol } from '../lib/chartBridge';
import { api } from '../lib/api';
import { getState, useApp } from '../lib/store';

// Ctrl+K command bar, Bloomberg style: "XAUUSD 5", "eurusd h1", "market", "quant", "close all", "reset layout".
export function CommandBar({ onWorkspace, onResetLayout }: { onWorkspace: (w: string) => void; onResetLayout: () => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [symbols, setSymbols] = useState<string[]>([]);
  const acc = useApp((s) => s.activeAccount);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen((o) => !o); }
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => { if (open) { setQ(''); setTimeout(() => input.current?.focus(), 0); } }, [open]);
  useEffect(() => { if (acc && open && !symbols.length) api<string[]>(`/symbols/${encodeURIComponent(acc)}`).then(setSymbols).catch(() => {}); }, [acc, open]);

  const items = useMemo(() => {
    const t = q.trim().toUpperCase();
    const out: { label: string; run: () => void }[] = [];
    const m = /^([A-Z0-9.]+)\s*(M?\d+|H\d+|D|W|MN)?$/.exec(t);
    const tf = (x?: string) => {
      if (!x) return undefined;
      if (x === 'D' || x === 'W') return x;
      if (x === 'MN') return 'M';
      if (x.startsWith('H')) return String(Number(x.slice(1)) * 60);
      return x.replace('M', '');
    };
    if (m) {
      for (const s of symbols.filter((s) => s.toUpperCase().startsWith(m[1])).slice(0, 6)) {
        out.push({ label: `Chart ${s}${m[2] ? ' ' + m[2] : ''}`, run: () => setChartSymbol(s, tf(m[2])) });
      }
    }
    const cmds: [string, () => void][] = [
      ['Workspace: Chart', () => onWorkspace('chart')], ['Workspace: Market terminal', () => onWorkspace('market')],
      ['Workspace: Quant / Algo', () => onWorkspace('quant')], ['Workspace: Order flow', () => onWorkspace('flow')],
      ['Workspace: Technicals and calculator', () => onWorkspace('tech')], ['Reset this layout', onResetLayout],
      ['New window', () => window.tt?.newWindow({})],
      ['Open Prop firm tracker', () => window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'prop', title: 'Prop firm' } }))],
      ['Open Trade copier', () => window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'copier', title: 'Copier' } }))],
      ['Open Data manager (local market data)', () => window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'data', title: 'Data manager' } }))],
      ['Setup checklist (first-run checks)', () => window.dispatchEvent(new CustomEvent('tt:checklist'))],
      ['Help', () => window.dispatchEvent(new CustomEvent('tt:help', { detail: { topic: 'index' } }))],
      ['Close all positions (active account)', () => { if (confirm('Close every position and order?')) api(`/accounts/${encodeURIComponent(getState().activeAccount)}/close_all`, { json: {} }); }],
      ['Close profitable positions (active account)', () => { if (confirm('Close every profitable position?')) api(`/accounts/${encodeURIComponent(getState().activeAccount)}/close_all`, { json: { which: 'profitable' } }); }],
      ['Close losing positions (active account)', () => { if (confirm('Close every losing position?')) api(`/accounts/${encodeURIComponent(getState().activeAccount)}/close_all`, { json: { which: 'losing' } }); }],
    ];
    for (const [label, run] of cmds) if (!t || label.toUpperCase().includes(t)) out.push({ label, run });
    return out.slice(0, 10);
  }, [q, symbols, onWorkspace, onResetLayout]);

  if (!open) return null;
  return (
    <div className="cmdk" onClick={() => setOpen(false)}>
      <div className="cmdk-card" onClick={(e) => e.stopPropagation()}>
        <input ref={input} value={q} placeholder="XAUUSD M5 · eurusd h1 · market · close all" onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && items[0]) { items[0].run(); setOpen(false); } }} />
        {items.map((it, i) => <div key={i} className="cmdk-item" onClick={() => { it.run(); setOpen(false); }}>{it.label}</div>)}
      </div>
    </div>
  );
}
