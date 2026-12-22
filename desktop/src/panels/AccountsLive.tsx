// Settings > Accounts: saved accounts with their live connection state, and Edit / Reconnect / Disable / Remove,
// all applied while the app runs (engine account_runtime.py). Disabling, removing or reconnecting an account with
// something open asks first and lists it; nothing is ever closed by these buttons.
import { useEffect, useRef, useState } from 'react';
import { api, isRemote, onEvent } from '../lib/api';
import { toast } from '../lib/store';
import { confirmLines, parseOpenItems, statusView, type OpenItems, type RuntimeRow } from './accountRules';
import './accounts.css';

export type PendingConfirm = { action: string; open: OpenItems; run: () => Promise<void> };

/** Inline confirm listing what is open (the same panel for the table's buttons and for a save of the form). */
export function OpenConfirm({ c, onCancel }: { c: PendingConfirm; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const l = confirmLines(c.action, c.open);
  return (
    <div className="restore-confirm open-confirm" role="alertdialog" aria-labelledby="open-confirm-h">
      <b id="open-confirm-h">{l.title}</b>
      <ul className="open-items">{l.items.map((x) => <li key={x}>{x}</li>)}</ul>
      <span className="muted">{l.note}</span>
      <div className="modal-actions">
        <button onClick={onCancel} disabled={busy}>Cancel</button>
        <button className="danger" disabled={busy} onClick={async () => { setBusy(true); try { await c.run(); } finally { setBusy(false); } }}>{l.button}</button>
      </div>
    </div>
  );
}

/** Calls the engine; on a 409 "open items" answer shows the confirm and repeats the call with confirm=true. */
export async function withConfirm(action: string, call: (confirm: boolean) => Promise<any>, ask: (c: PendingConfirm | null) => void,
  done: (r: any) => void): Promise<void> {
  try { done(await call(false)); }
  catch (e: any) {
    const d = parseOpenItems(e.message);
    if (!d) { toast(e.message, 'bad'); return; }
    ask({ action: d.action || action, open: d.open, run: async () => {
      try { done(await call(true)); ask(null); } catch (e2: any) { toast(e2.message, 'bad'); }
    } });
  }
}

function connLine(a: any): string {
  const cred = a.platform === 'mt5' ? (a.has_password ? 'password saved' : 'no password')
    : a.platform === 'exness_api' ? (a.has_password ? 'API key saved' : 'no API key') : '';
  const where = a.platform === 'mt5' ? `MT5 ${a.server || ''}`.trim() : a.platform === 'exness_api' ? `Exness API ${a.api_environment ?? 'demo'}` : 'Simulator';
  return [where, a.login ? String(a.login) : '', cred].filter(Boolean).join(' · ');
}

export function AccountsLive({ accounts, onEdit, onChanged }: { accounts: any[]; onEdit: (a: any) => void; onChanged: () => void }) {
  const [rows, setRows] = useState<Record<string, RuntimeRow>>({});
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [removing, setRemoving] = useState<any>(null);
  const remote = isRemote();
  const known = accounts.map((a) => a.id).sort().join('|');
  const knownRef = useRef(known);
  knownRef.current = known;
  const load = () => api<{ accounts: RuntimeRow[] }>('/settings/accounts/status')
    .then((r) => {
      setRows(Object.fromEntries(r.accounts.map((x) => [x.id, x])));
      // an account added or removed elsewhere (another window, the engine API): reload the saved list
      if (r.accounts.map((x) => x.id).sort().join('|') !== knownRef.current) onChanged();
    }).catch(() => {});
  useEffect(() => {
    load();
    const t = setInterval(load, 1500);
    const off = onEvent((e) => { if (e.type === 'account_runtime' || e.type === 'account_removed' || e.type === 'account_status') load(); });
    return () => { clearInterval(t); off(); };
  }, []);
  const after = (msg: string) => (r: any) => { toast(msg.replace('{state}', r?.state ?? ''), 'good'); load(); onChanged(); };

  const setEnabled = (a: any, on: boolean) => withConfirm(on ? 'start' : 'stop',
    (confirm) => api(`/settings/accounts/${encodeURIComponent(a.id)}/enabled`, { json: { enabled: on, confirm } }),
    setConfirm, after(on ? `${a.name}: connecting` : `${a.name} disabled`));
  const reconnect = (a: any) => withConfirm('restart',
    (confirm) => api(`/settings/accounts/${encodeURIComponent(a.id)}/reconnect`, { json: { confirm } }),
    setConfirm, after(`${a.name}: reconnecting; the other accounts keep running`));
  const remove = async (a: any) => {
    // nothing open: still ask once in words (the account's settings go); something open: the list confirm
    try {
      const o = await api<OpenItems>(`/settings/accounts/${encodeURIComponent(a.id)}/open`);
      if (o.blocking) {
        setConfirm({ action: 'remove', open: o, run: async () => {
          try { after(`${a.name} removed`)(await api(`/settings/accounts/${encodeURIComponent(a.id)}?confirm=true`, { method: 'DELETE' })); setConfirm(null); }
          catch (e: any) { toast(e.message, 'bad'); }
        } });
      } else setRemoving(a);
    } catch (e: any) { toast(e.message, 'bad'); }
  };
  const removeNow = (a: any) => withConfirm('remove',
    (confirm) => api(`/settings/accounts/${encodeURIComponent(a.id)}${confirm ? '?confirm=true' : ''}`, { method: 'DELETE' }),
    setConfirm, (r) => { setRemoving(null); after(`${a.name} removed`)(r); });

  return (
    <>
      <table className="accounts-live">
        <thead><tr><th>Account</th><th>Status</th><th /></tr></thead>
        <tbody>
          {accounts.map((a: any) => {
            const r = rows[a.id];
            const v = statusView(r ?? { state: a.enabled === false ? 'disabled' : 'not running', error: '' });
            return (
              <tr key={a.id} data-account={a.id}>
                <td className="acct-name">
                  <div><span className="acct-swatch" style={{ background: a.color }} />{a.name} <span className={`badge ${a.kind}`}>{a.kind}</span></div>
                  <div className="muted acct-conn">{connLine(a)}</div>
                </td>
                <td className={`acct-status ${v.tone}`} title={r?.error || v.label} aria-live="polite">
                  <span className={`dot ${v.tone === 'good' ? 'ok' : v.tone === 'bad' ? 'bad' : v.tone === 'warn' ? 'warn' : 'off'}`} />
                  <span className="acct-status-text">{v.label}</span>
                  {r && (r.positions || r.pendings) ? <span className="muted"> · {r.positions} open, {r.pendings} pending</span> : null}
                </td>
                <td className="row-actions">
                  {!remote && <>
                    <button onClick={() => onEdit(a)}>Edit</button>
                    {a.enabled !== false && <button onClick={() => reconnect(a)} disabled={v.busy} title="Reconnect only this account">Reconnect</button>}
                    {a.enabled !== false
                      ? <button onClick={() => setEnabled(a, false)} disabled={v.busy}>Disable</button>
                      : <button onClick={() => setEnabled(a, true)}>Enable</button>}
                    <button className="danger" onClick={() => remove(a)} disabled={v.busy}>Remove</button>
                  </>}
                </td>
              </tr>
            );
          })}
          {!accounts.length && <tr><td colSpan={3} className="muted">No accounts yet. Add one below; it connects right away.</td></tr>}
        </tbody>
      </table>
      {removing && (
        <div className="restore-confirm" role="alertdialog" aria-labelledby="rm-h">
          <b id="rm-h">Remove {removing.name}?</b>
          <span>Its connection settings and risk rules are deleted from settings.json. The journal and trade history stay. Nothing is open on it.</span>
          <div className="modal-actions">
            <button onClick={() => setRemoving(null)}>Cancel</button>
            <button className="danger" onClick={() => removeNow(removing)}>Remove account</button>
          </div>
        </div>
      )}
      {confirm && <OpenConfirm c={confirm} onCancel={() => setConfirm(null)} />}
    </>
  );
}
