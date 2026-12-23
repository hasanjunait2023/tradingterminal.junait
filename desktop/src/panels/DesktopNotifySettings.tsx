// Settings > Windows notifications (desktop app only): which events show a notification while the window is hidden
// in the tray or minimised, and quiet hours. Kept in the desktop prefs (electron/notifyRules.cjs normNotify).
import { useEffect, useState } from 'react';
import type { NotifyPrefs } from '../lib/api';

const KINDS: [keyof NotifyPrefs['kinds'], string, string][] = [
  ['alert', 'Price and indicator alerts', 'opens Alerts'],
  ['risk', 'Risk locks and equity guard actions', 'opens Positions'],
  ['fill', 'Fills and closed trades', 'opens Positions or Journal'],
  ['brief', 'AI morning brief ready', 'opens AI'],
];

export function DesktopNotifySettings() {
  const tt = window.tt;
  const [p, setP] = useState<NotifyPrefs | null>(null);
  useEffect(() => { tt?.prefs?.().then((x) => x?.notify && setP(x.notify)).catch(() => {}); }, [tt]);
  if (!tt?.setPrefs || !tt.notify || !p) return null;  // browser, phone or an older desktop build
  const save = async (next: NotifyPrefs) => {
    setP(next);
    const r = await tt.setPrefs!({ notify: next });
    if (r?.notify) setP(r.notify);
  };
  return (
    <section className="settings-sec desktop-notify" aria-labelledby="dnotify-h">
      <h4 id="dnotify-h">Windows notifications</h4>
      <div className="muted">
        Shown while the window is hidden in the tray or minimised. Clicking one opens the window at its panel.
        In-app toasts and Telegram are set above and are not affected.
      </div>
      <label className="inline"><input type="checkbox" checked={p.enabled} onChange={(e) => save({ ...p, enabled: e.target.checked })} /> Windows notifications on</label>
      {KINDS.map(([k, label, hint]) => (
        <label key={k} className="inline"><input type="checkbox" disabled={!p.enabled} data-kind={k} checked={p.kinds[k]}
          onChange={(e) => save({ ...p, kinds: { ...p.kinds, [k]: e.target.checked } })} /> {label} <span className="muted">({hint})</span></label>
      ))}
      <label className="inline"><input type="checkbox" disabled={!p.enabled} checked={p.whenUnfocused} onChange={(e) => save({ ...p, whenUnfocused: e.target.checked })} /> Also when the window is open but behind another app</label>
      <div className="form-grid">
        <label className="inline"><input type="checkbox" disabled={!p.enabled} checked={p.quiet.enabled} onChange={(e) => save({ ...p, quiet: { ...p.quiet, enabled: e.target.checked } })} /> Quiet hours</label>
        <label>From<input type="time" disabled={!p.enabled || !p.quiet.enabled} value={p.quiet.start} onChange={(e) => save({ ...p, quiet: { ...p.quiet, start: e.target.value } })} /></label>
        <label>To<input type="time" disabled={!p.enabled || !p.quiet.enabled} value={p.quiet.end} onChange={(e) => save({ ...p, quiet: { ...p.quiet, end: e.target.value } })} /></label>
        <label className="inline span2"><input type="checkbox" disabled={!p.enabled || !p.quiet.enabled} checked={p.quiet.riskThrough} onChange={(e) => save({ ...p, quiet: { ...p.quiet, riskThrough: e.target.checked } })} /> Risk locks and guard actions still come through in quiet hours</label>
      </div>
    </section>
  );
}
