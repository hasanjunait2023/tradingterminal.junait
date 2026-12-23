import { useEffect, useMemo, useRef, useState } from 'react';
import { setChartSymbol } from '../lib/chartBridge';
import { contract } from '../lib/api';
import { getState, setState, useApp } from '../lib/store';
import { useDialogFocus } from './dialogFocus';
import { buildCommands, moveSelection, parseSymbolQuery, rankCommands, symbolCommands, type Command } from './navRules';

// Ctrl+K command bar, Bloomberg style: "XAUUSD 5", "eurusd h1", "cop" + arrows + Enter,
// panels, account switch, settings sections, alert on the active symbol. Mouse never required.
export function CommandBar({ onWorkspace, onResetLayout }: { onWorkspace: (w: string) => void; onResetLayout: () => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [symbols, setSymbols] = useState<string[]>([]);
  const acc = useApp((s) => s.activeAccount);
  const accounts = useApp((s) => s.accounts);
  const activeSymbol = useApp((s) => s.activeSymbol);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  const cardRef = useRef<HTMLDivElement>(null);
  useDialogFocus(cardRef, () => setOpen(false), { active: open }); // trap + Escape + return focus
  const [symErr, setSymErr] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setOpen((o) => !o); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => { if (open) { setQ(''); setSel(0); setTimeout(() => input.current?.focus(), 0); } }, [open]);
  useEffect(() => { if (acc && open && !symbols.length) contract.symbols(acc).then((s) => { setSymbols(s); setSymErr(false); }).catch(() => setSymErr(true)); }, [acc, open, symbols.length]);
  useEffect(() => { setSel(0); }, [q]);
  useEffect(() => {
    list.current?.querySelector(`[data-cmdk="${sel}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const items = useMemo<Command[]>(() => {
    const cmds = buildCommands({
      accounts: Object.values(accounts).map((a) => ({ id: a.id, name: a.name, kind: a.kind })),
      activeAccount: acc, activeSymbol,
    });
    const ranked = rankCommands(cmds, q, 12);
    const syms = symbolCommands(symbols, q);
    if (!syms.length) return ranked;
    // A real symbol prefix (or an explicit timeframe) means the trader typed a symbol: chart first.
    const parsed = parseSymbolQuery(q);
    const strong = !!parsed?.tf || symbols.some((s) => s.toUpperCase().startsWith(parsed?.prefix ?? '\0'));
    return (strong ? [...syms, ...ranked] : [...ranked, ...syms]).slice(0, 12);
  }, [q, symbols, accounts, acc, activeSymbol]);

  const run = (c: Command) => {
    setOpen(false);
    switch (c.kind) {
      case 'symbol': setChartSymbol(c.symbol!, c.tf); break;
      case 'panel': window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: c.panelId, title: c.title } })); break;
      case 'workspace': onWorkspace(c.workspace!); break;
      case 'account': if (c.accountId && c.accountId !== getState().activeAccount) setState({ activeAccount: c.accountId }); break;
      case 'settings': window.dispatchEvent(new CustomEvent('tt:open-settings', { detail: { section: c.section } })); break;
      case 'action':
        if (c.action === 'reset-layout') onResetLayout();
        else if (c.action === 'new-window') window.tt?.newWindow({});
        else if (c.action === 'alert-symbol') window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'alerts', title: 'Alerts' } }));
        else if (c.action?.startsWith('close-')) {
          const which = c.action === 'close-all' ? undefined : (c.action.replace('close-', '') as 'profitable' | 'losing');
          const what = which ? `every ${which} position` : 'every position and order';
          if (confirm(`Close ${what}?`)) contract.closeAll(getState().activeAccount, which ? { which } : {});
        }
        break;
    }
  };

  if (!open) return null;
  const clamped = items.length ? Math.min(sel, items.length - 1) : 0;
  return (
    <div className="cmdk" onClick={() => setOpen(false)}>
      <div ref={cardRef} tabIndex={-1} className="cmdk-card" role="dialog" aria-modal="true" aria-label="Command bar" onClick={(e) => e.stopPropagation()}>
        <input ref={input} value={q} placeholder="XAUUSD M5 · copier · account · settings news" aria-label="Command bar"
          role="combobox" aria-expanded="true" aria-controls="cmdk-list" aria-activedescendant={items.length ? `cmdk-${clamped}` : undefined}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setSel((s) => moveSelection(Math.min(s, Math.max(items.length - 1, 0)), e.key === 'ArrowDown' ? 1 : -1, items.length));
            } else if (e.key === 'Home') { e.preventDefault(); setSel(0); }
            else if (e.key === 'End') { e.preventDefault(); setSel(Math.max(items.length - 1, 0)); }
            else if (e.key === 'Enter' && items[clamped]) run(items[clamped]);
          }} />
        <div ref={list} id="cmdk-list" role="listbox" aria-label="Commands" className="cmdk-list">
          {items.map((it, i) => (
            <div key={it.id} id={`cmdk-${i}`} data-cmdk={i} role="option" aria-selected={i === clamped}
              className={`cmdk-item${i === clamped ? ' sel' : ''}`}
              onMouseEnter={() => setSel(i)} onClick={() => run(it)}>{it.label}</div>
          ))}
          {!items.length && <div className="cmdk-item muted">No matching command</div>}
          {symErr && !symbols.length && <div className="cmdk-item muted">Symbols could not be loaded, so symbol search is unavailable; commands still work.</div>}
        </div>
        <div className="cmdk-hint muted">↑↓ choose · Enter run · Esc close</div>
      </div>
    </div>
  );
}
