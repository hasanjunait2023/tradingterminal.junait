// Which engine events become a Windows notification, and its text (pure: no imports, unit tested in
// test/notifyRules.test.ts). Sending and the show/skip decision: desktopNotify.ts and electron/notifyRules.cjs.
export type NoticeKind = 'alert' | 'fill' | 'risk' | 'brief';
export interface DesktopNotice { kind: NoticeKind; title: string; body: string; key: string; panel: string; critical?: boolean }

// engine "notify" kinds (alerts.py AccountNotifier) that are risk locks or guard actions
const RISK_NOTIFY = new Set(['margin', 'drawdown', 'lock', 'disconnect', 'no_sl', 'guard', 'news']);
// risk_event actions that are not worth a notification away from the desk: a blocked order only happens while he
// is clicking, a guard retry follows its first notice, the clock fixes are bookkeeping
const QUIET_ACTIONS = new Set(['blocked', 'alert', 'guard_retry', 'day_start_corrected', 'deals_retimed']);

/** The notice for one engine event, or null. `name` turns an account id into its name. Pure (unit tested). */
export function toNotice(e: any, name: (id: string) => string = (x) => x): DesktopNotice | null {
  if (!e || typeof e !== 'object') return null;
  const acc = typeof e.account_id === 'string' ? e.account_id : '';
  switch (e.type) {
    case 'alert':
      return { kind: 'alert', title: `Alert: ${e.symbol || ''}`.trim(), body: String(e.message || ''), panel: 'alerts',
        key: `alert:${e.alert_id}:${e.symbol}:${e.time}` };
    case 'order':
      if (e.status !== 'filled') return null;
      return { kind: 'fill', title: `Order filled: ${name(acc)}`, body: 'A pending order was filled.', panel: 'positions',
        key: `fill:${acc}:${e.client_order_id || e.ticket || ''}` };
    case 'trade_closed': {
      const t = e.trade || {};
      const net = typeof t.net === 'number' ? `${t.net >= 0 ? '+' : ''}${t.net}` : '';
      return { kind: 'fill', title: `${t.symbol || 'Trade'} closed ${net}`.trim(), panel: 'journal',
        body: `${name(t.account_id || acc)}: ${t.side || ''} ${t.volume ?? ''}${t.r_multiple != null ? ` (${t.r_multiple}R)` : ''}`.replace(/\s+/g, ' ').trim(),
        key: `close:${t.account_id || acc}:${e.position_id ?? t.position_id ?? t.close_ms ?? ''}` };
    }
    case 'notify':
      if (!RISK_NOTIFY.has(e.kind)) return null;
      return { kind: 'risk', title: `${name(acc) || 'Terminal'}: ${String(e.kind).replace('_', ' ')}`, body: String(e.message || ''),
        panel: 'positions', key: `notify:${e.key || `${acc}:${e.kind}:${e.message}`}`, critical: e.severity === 'critical' };
    case 'risk_event':
      if (!e.action || QUIET_ACTIONS.has(String(e.action))) return null;
      return { kind: 'risk', title: `${name(acc)}: ${String(e.action).replace(/_/g, ' ')}`, body: String(e.detail || e.rule || ''),
        panel: 'positions', key: `risk:${acc}:${e.action}:${e.rule}`, critical: ['lock', 'close_all', 'guard_flatten', 'guard_gave_up'].includes(e.action) };
    case 'notification':
      if (e.kind !== 'risk') return null;
      return { kind: 'risk', title: String(e.title || `${name(acc)}: risk`), body: String(e.text || ''), panel: 'positions',
        key: `notification:${acc}:${e.text}` };
    case 'ai_brief': {
      const b = e.brief || {};
      return { kind: 'brief', title: 'Morning brief ready', body: String(b.preview || '').slice(0, 200), panel: 'ai', key: `brief:${b.id}` };
    }
    default:
      return null;
  }
}
