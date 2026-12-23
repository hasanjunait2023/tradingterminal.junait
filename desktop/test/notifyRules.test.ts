// Windows desktop notifications (ROADMAP 8): when one is shown (electron/notifyRules.cjs) and which engine events
// become one (src/lib/desktopNotify.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import rules from '../electron/notifyRules.cjs';
import { toNotice } from '../src/lib/desktopNotice.ts';

const hidden = [{ visible: false, minimized: false, focused: false }];
const minimised = [{ visible: true, minimized: true, focused: false }];
const front = [{ visible: true, minimized: false, focused: true }];
const behind = [{ visible: true, minimized: false, focused: false }];
const noon = new Date(2026, 11, 22, 12, 0);
const alert = { kind: 'alert', title: 'Alert: XAUUSD', body: 'XAUUSD above 2650.00', key: 'alert:a1:XAUUSD:1', panel: 'alerts' };

test('defaults: alerts and risk on, fills and the AI brief off', () => {
  const p = rules.normNotify(null);
  assert.deepEqual(p.kinds, { alert: true, fill: false, risk: true, brief: false });
  assert.equal(p.enabled, true);
  assert.equal(p.quiet.enabled, false);
  assert.deepEqual(rules.normNotify({ kinds: { fill: true, alert: 'no', x: true }, quiet: { start: '25:00', end: '06:30' } }).kinds,
    { alert: true, fill: true, risk: true, brief: false });
  assert.equal(rules.normNotify({ quiet: { start: '25:00' } }).quiet.start, '23:00');
});

test('shown only when no window is in front (hidden to the tray or minimised)', () => {
  const p = rules.normNotify(null);
  assert.equal(rules.decide(alert, p, hidden, 1000, noon, rules.newState()).show, true);
  assert.equal(rules.decide(alert, p, minimised, 1000, noon, rules.newState()).show, true);
  assert.equal(rules.decide(alert, p, front, 1000, noon, rules.newState()).reason, 'window in front');
  assert.equal(rules.decide(alert, p, behind, 1000, noon, rules.newState()).reason, 'window open');
  assert.equal(rules.decide(alert, { ...p, whenUnfocused: true }, behind, 1000, noon, rules.newState()).show, true);
  assert.equal(rules.decide(alert, p, [...hidden, ...front], 1000, noon, rules.newState()).show, false);  // a second window in front
});

test('per-kind switches and the main switch', () => {
  const p = rules.normNotify(null);
  const fill = { ...alert, kind: 'fill', key: 'fill:a:1' };
  assert.equal(rules.decide(fill, p, hidden, 1, noon, rules.newState()).reason, 'kind off');
  assert.equal(rules.decide(fill, { ...p, kinds: { ...p.kinds, fill: true } }, hidden, 1, noon, rules.newState()).show, true);
  assert.equal(rules.decide(alert, { ...p, enabled: false }, hidden, 1, noon, rules.newState()).reason, 'off');
});

test('the same notice from several windows, or repeated, shows once a minute; bursts are capped', () => {
  const p = rules.normNotify(null);
  const st = rules.newState();
  assert.equal(rules.decide(alert, p, hidden, 0, noon, st).show, true);
  assert.equal(rules.decide(alert, p, hidden, 10, noon, st).reason, 'duplicate');  // second window, same event
  assert.equal(rules.decide(alert, p, hidden, rules.THROTTLE_MS - 1, noon, st).show, false);
  assert.equal(rules.decide(alert, p, hidden, rules.THROTTLE_MS + 1, noon, st).show, true);
  const st2 = rules.newState();
  let shown = 0;
  for (let i = 0; i < 20; i++) shown += rules.decide({ ...alert, key: `k${i}` }, p, hidden, 1000 + i, noon, st2).show ? 1 : 0;
  assert.equal(shown, rules.BURST_MAX);
  const lock = { kind: 'risk', title: 'Account locked', body: '', key: 'risk:lock', panel: 'positions', critical: true };
  assert.equal(rules.decide(lock, p, hidden, 1100, noon, st2).show, true);  // a critical risk notice skips the burst cap
  // ... but not the hard ceiling: a flood of "critical" notices with new keys stops at HARD_MAX a minute
  const st3 = rules.newState();
  let crit = 0;
  for (let i = 0; i < 100; i++) crit += rules.decide({ ...lock, key: `lock${i}` }, p, hidden, 2000 + i, noon, st3).show ? 1 : 0;
  assert.equal(crit, rules.HARD_MAX);
  assert.equal(rules.decide({ ...lock, key: 'later' }, p, hidden, 2000 + rules.THROTTLE_MS + 200, noon, st3).show, true);
});

test('quiet hours (wrapping midnight); risk notices come through unless switched off', () => {
  const p = rules.normNotify({ quiet: { enabled: true, start: '23:00', end: '07:00' } });
  const night = new Date(2026, 11, 22, 2, 30), late = new Date(2026, 11, 22, 23, 5), morning = new Date(2026, 11, 22, 7, 0);
  assert.equal(rules.inQuiet(p.quiet, night), true);
  assert.equal(rules.inQuiet(p.quiet, late), true);
  assert.equal(rules.inQuiet(p.quiet, morning), false);
  assert.equal(rules.decide(alert, p, hidden, 1, night, rules.newState()).reason, 'quiet hours');
  const risk = { ...alert, kind: 'risk', key: 'risk:x' };
  assert.equal(rules.decide(risk, p, hidden, 1, night, rules.newState()).show, true);
  assert.equal(rules.decide(risk, { ...p, quiet: { ...p.quiet, riskThrough: false } }, hidden, 1, night, rules.newState()).show, false);
  assert.equal(rules.inQuiet({ enabled: true, start: '09:00', end: '17:00' }, noon), true);
});

test('a notice from a window is cleaned: known kind and panel, short plain text', () => {
  assert.equal(rules.cleanNotice(null), null);
  assert.equal(rules.cleanNotice({ kind: 'shell', title: 'x' }), null);
  assert.equal(rules.cleanNotice({ kind: 'alert', title: '' }), null);
  const n = rules.cleanNotice({ kind: 'alert', title: 'A'.repeat(500), body: 'line1\nline2\u0007', panel: 'file:///etc', key: 'k', extra: 1 });
  assert.equal(n.title.length, 80);
  assert.equal(n.body, 'line1 line2');
  assert.equal(n.panel, null);
  assert.deepEqual(Object.keys(n).sort(), ['body', 'critical', 'key', 'kind', 'panel', 'title']);
});

test('engine events become notices with stable keys (same key from every window)', () => {
  const name = (id: string) => ({ ex: 'Exness Pro' } as Record<string, string>)[id] || id;
  const a = toNotice({ type: 'alert', alert_id: 'al-1', symbol: 'XAUUSD', message: 'gold above 2650.00', time: 5 }, name)!;
  assert.deepEqual(a, { kind: 'alert', title: 'Alert: XAUUSD', body: 'gold above 2650.00', panel: 'alerts', key: 'alert:al-1:XAUUSD:5' });
  assert.equal(toNotice({ type: 'order', status: 'sent', account_id: 'ex' }), null);
  assert.equal(toNotice({ type: 'order', status: 'filled', account_id: 'ex', client_order_id: 'c1' }, name)!.title, 'Order filled: Exness Pro');
  const c = toNotice({ type: 'trade_closed', account_id: 'ex', position_id: 9, trade: { symbol: 'XAUUSD', side: 'buy', volume: 0.1, net: -12.5, r_multiple: -1 } }, name)!;
  assert.equal(c.kind, 'fill');
  assert.equal(c.title, 'XAUUSD closed -12.5');
  assert.equal(c.key, 'close:ex:9');
  assert.equal(toNotice({ type: 'notify', kind: 'manage', message: 'moved SL' }), null);
  const lock = toNotice({ type: 'notify', kind: 'lock', account_id: 'ex', key: 'lock:ex', message: 'daily loss 5% reached', severity: 'critical' }, name)!;
  assert.equal(lock.kind, 'risk');
  assert.equal(lock.critical, true);
  assert.equal(lock.panel, 'positions');
  assert.equal(toNotice({ type: 'risk_event', action: 'blocked', rule: 'risk 1%' }), null);
  assert.equal(toNotice({ type: 'risk_event', action: 'guard_flatten', rule: 'equity guard', account_id: 'ex' }, name)!.critical, true);
  assert.equal(toNotice({ type: 'ai_brief', brief: { id: 'b1', preview: 'Gold bias up' } })!.kind, 'brief');
  assert.equal(toNotice({ type: 'tick' }), null);
});
