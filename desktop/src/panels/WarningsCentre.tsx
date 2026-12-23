// Warnings centre: small badge in the top bar; click opens the list.
// Boss 2026-12-22: warnings live here, never on the frontline.
import { useEffect, useRef, useState } from 'react';
import { clearWarnings, dismissWarning, markWarningsRead, useApp } from '../lib/store';
import { unreadWarnings } from './warnings';
import { Icon } from './Icon';
import './warnings.css';

export function WarningsCentre() {
  const warnings = useApp((s) => s.warnings);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const unread = unreadWarnings(warnings);
  useEffect(() => {
    if (!open) return;
    markWarningsRead();
    const onDoc = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false);
      ref.current?.querySelector<HTMLButtonElement>('.warn-badge-btn')?.focus(); } };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey); };
  }, [open ]);
  return (
    <div className="warn-centre" ref={ref}>
      <button type="button" className="warn-badge-btn" title="Warnings" aria-label={`Warnings, ${unread} unread`}
        aria-expanded={open} aria-haspopup="dialog"
        onClick={() => setOpen((v) => !v)}>
        <Icon name="alert" />{unread > 0 && <span className="warn-count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="warn-panel" role="dialog" aria-label="Warnings">
          <div className="warn-head"><b>Warnings</b>
            {warnings.length > 0 && <button type="button" onClick={clearWarnings}>Clear all</button>}
          </div>
          {warnings.length === 0 && <div className="warn-empty">No warnings. Problems will collect here, behind this badge.</div>}
          {warnings.map((w) => (
            <div key={w.id} className={`warn-item sev-${w.severity}`}>
              <div className="warn-meta">
                <span>{new Date(w.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                <span className="warn-sev">{w.severity}</span>
                {w.source && <span>{w.source}</span>}
                {w.count > 1 && <span>×{w.count}</span>}
                <button type="button" className="x" aria-label="Dismiss" onClick={() => dismissWarning(w.id)}>×</button>
              </div>
              <div className="warn-title">{w.title}</div>
              {w.detail && <div className="warn-detail">{w.detail}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
