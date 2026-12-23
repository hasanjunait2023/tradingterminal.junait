// Windows desktop notifications, renderer side: which engine events become a notice, and handing it to the main
// process (electron/notifyRules.cjs decides whether to show it: only when the window is hidden or minimised, per-kind
// settings, quiet hours, duplicates). Phones and browsers (remote) never ask: they have no preload bridge.
import { isRemote } from './api';
import { toNotice } from './desktopNotice';
export { toNotice } from './desktopNotice';

/** Hand a notice to the desktop app (no-op in a browser, on the phone, or in an older desktop build). */
export function sendDesktopNotice(e: any, name?: (id: string) => string): void {
  try {
    const tt: any = (window as any).tt;
    if (!tt?.notify || isRemote()) return;
    const n = toNotice(e, name);
    if (n) tt.notify(n);
  } catch { /* a notification must never break the event handler */ }
}
