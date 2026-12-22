// Settings > Window (desktop app only): what closing the window does, and Quit (stops the engine after a confirm).
import { useEffect, useState } from 'react';

export function AppWindowSettings() {
  const tt = window.tt;
  const [p, setP] = useState<{ quitOnClose: boolean } | null>(null);
  useEffect(() => { tt?.prefs?.().then((x) => x && setP(x)).catch(() => {}); }, [tt]);
  if (!tt?.prefs || !tt.setPrefs || !p) return null;  // browser, phone or an older desktop build
  const set = async (quitOnClose: boolean) => { const r = await tt.setPrefs!({ quitOnClose }); if (r) setP(r); };
  return (
    <section className="settings-sec window-prefs" aria-labelledby="window-h">
      <h4 id="window-h">Window</h4>
      <div className="muted">
        Closing the window keeps the engine running in the tray: the equity guard, trade manager, alerts, Telegram away
        alerts and the morning brief go on. Open it again from the tray icon or by starting the app again.
      </div>
      <label className="inline"><input type="checkbox" checked={p.quitOnClose} onChange={(e) => set(e.target.checked)} /> Quit when the window closes (asks first and lists what is open)</label>
      <div className="modal-actions"><button className="danger" onClick={() => tt.quit?.()}>Quit and stop the engine…</button></div>
    </section>
  );
}
