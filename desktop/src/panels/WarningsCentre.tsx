// Warnings centre: small badge in the top bar; click opens the list.
// Boss 2026-12-22: warnings live here, never on the frontline.
import { useEffect, useRef, useState } from 'react';
import { clearWarnings, dismissWarning, markWarningsRead, useApp } from '../lib/store';
import { unreadWarnings } from './warnings';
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
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [open ]);
  return (
    <div className="warn-centre" ref={ref}>
      <button type="button" className="warn-badge-btn" title="Warnings" aria-label={`Warnings, ${unread} unread`}
        onClick={() => setOpen((v) => !v)}>
        ⚠{unread > 0 && <span className="warn-count">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && (
        <div className="warn-panel" role="dialog" aria-label="Warnings">
          <div className="warn-head"><b>Warnings</b>
            {warnings.length > 0 && <button type="button" onClick={clearWarnings}>Clear all</button>}
          </div>
          {warnings.length === 0 && <div className="warn-empty">Nothing here.</div>}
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
