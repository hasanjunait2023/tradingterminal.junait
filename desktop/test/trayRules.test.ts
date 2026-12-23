// Tray and keep-alive rules (electron/trayRules.cjs): what closing a window does, and what the quit confirm says.
import test from 'node:test';
import assert from 'node:assert/strict';
import rules from '../electron/trayRules.cjs';

const base = { quitting: false, quitOnClose: false, otherWindows: 0, trayOk: true, platform: 'win32' };

test('closing the last window hides it to the tray; the engine keeps running', () => {
  assert.equal(rules.closeAction(base), 'hide');
});

test('closing one of several windows just closes that window', () => {
  assert.equal(rules.closeAction({ ...base, otherWindows: 2 }), 'close');
  assert.equal(rules.closeAction({ ...base, otherWindows: 1, quitOnClose: true }), 'close');
});

test('with "quit when the window closes" the last window asks to quit', () => {
  assert.equal(rules.closeAction({ ...base, quitOnClose: true }), 'quit');
});

test('while quitting every window closes', () => {
  assert.equal(rules.closeAction({ ...base, quitting: true }), 'close');
  assert.equal(rules.closeAction({ ...base, quitting: true, quitOnClose: true }), 'close');
});

test('no tray: minimise on Windows and Linux (taskbar and a second launch bring it back), hide on macOS (dock)', () => {
  assert.equal(rules.closeAction({ ...base, trayOk: false }), 'minimize');
  assert.equal(rules.closeAction({ ...base, trayOk: false, platform: 'linux' }), 'minimize');
  assert.equal(rules.closeAction({ ...base, trayOk: false, platform: 'darwin' }), 'hide');
});

test('prefs: defaults keep running in the tray; junk is ignored', () => {
  const notify = rules.normPrefs(null).notify;  // desktop notification settings (notifyRules.test.ts)
  assert.deepEqual(rules.normPrefs(null), { quitOnClose: false, trayNoticeShown: false, notify });
  assert.deepEqual(rules.normPrefs({ quitOnClose: 'yes', trayNoticeShown: 1, other: 5 }), { quitOnClose: false, trayNoticeShown: false, notify });
  assert.deepEqual(rules.normPrefs({ quitOnClose: true, trayNoticeShown: true }), { quitOnClose: true, trayNoticeShown: true, notify });
  assert.deepEqual(rules.settablePrefs({ quitOnClose: true, trayNoticeShown: true, x: 1 }), { quitOnClose: true });
  assert.equal(rules.settablePrefs({ notify: { enabled: false } }).notify.enabled, false);
  assert.deepEqual(rules.settablePrefs({ quitOnClose: 'no' }), {});
});

test('first close notice is shown once', () => {
  assert.equal(rules.showTrayNotice({ quitOnClose: false, trayNoticeShown: false }, 'hide'), true);
  assert.equal(rules.showTrayNotice({ quitOnClose: false, trayNoticeShown: true }, 'hide'), false);
  assert.equal(rules.showTrayNotice({ quitOnClose: false, trayNoticeShown: false }, 'close'), false);
  assert.equal(rules.showTrayNotice({ quitOnClose: false, trayNoticeShown: false }, 'minimize'), true);
  const n = rules.trayNotice('hide');
  assert.match(n.title, /still running/i);
  assert.match(n.body, /tray/i);
  assert.match(rules.trayNotice('minimize').body, /taskbar/i);
});

const empty = { accounts: [], running: [{ id: 'a', name: 'Exness Pro 1', kind: 'live', status: 'connected' }],
  totals: { positions: 0, pendings: 0, managed: 0 }, copier: { enabled: false, master: '', followers: [] }, alerts_active: 0 };

test('nothing open: quit needs no confirm', () => {
  const c = rules.quitConfirm(empty, '', true);
  assert.equal(c.needed, false);
});

test('engine not running: nothing to guard, no confirm', () => {
  assert.equal(rules.quitConfirm(null, 'engine not running', false).needed, false);
});

test('open positions, pendings, managed rules, copier and alerts are listed', () => {
  const s = {
    ...empty,
    accounts: [
      { account_id: 'a', name: 'Exness Pro 1', kind: 'live', managed: 2,
        positions: [{ symbol: 'XAUUSD', side: 'buy', volume: 0.2, profit: 12.5 }, { symbol: 'EURUSD', side: 'sell', volume: 1, profit: -3 }],
        pendings: [{ symbol: 'GBPUSD', side: 'buy', type: 'limit', volume: 0.5, price: 1.25 }] },
    ],
    totals: { positions: 2, pendings: 1, managed: 2 },
    copier: { enabled: true, master: 'a', followers: ['p1'] }, alerts_active: 3,
  };
  const c = rules.quitConfirm(s, '', true);
  assert.equal(c.needed, true);
  assert.deepEqual(c.buttons, ['Cancel', 'Quit and stop the engine']);
  assert.equal(c.defaultId, 0);
  assert.match(c.message, /2 open positions/);
  assert.match(c.detail, /Exness Pro 1 \(live\): XAUUSD buy 0\.2/);
  assert.match(c.detail, /EURUSD sell 1/);
  assert.match(c.detail, /GBPUSD buy limit 0\.5 at 1\.25/);
  assert.match(c.detail, /2 trade-management rules/);
  assert.match(c.detail, /Trade copier is on/);
  assert.match(c.detail, /3 price alerts/);
  assert.match(c.detail, /equity guard/);
  assert.match(c.detail, /broker keeps/i);
});

test('a long list is cut with a count of the rest', () => {
  const positions = Array.from({ length: 9 }, (_, i) => ({ symbol: `S${i}`, side: 'buy', volume: 0.1, profit: 0 }));
  const s = { ...empty, accounts: [{ account_id: 'a', name: 'A', kind: 'demo', managed: 0, positions, pendings: [] }], totals: { positions: 9, pendings: 0, managed: 0 } };
  const c = rules.quitConfirm(s, '', true);
  assert.match(c.detail, /and 4 more/);
  assert.doesNotMatch(c.detail, /S8/);
});

test('summary could not be read: confirm anyway and say so', () => {
  const c = rules.quitConfirm(null, 'timeout', true);
  assert.equal(c.needed, true);
  assert.match(c.detail, /could not read/i);
  assert.match(c.detail, /timeout/);
});

test('tray tooltip names what is being guarded', () => {
  assert.equal(rules.trayTooltip(null), 'Trading Terminal');
  assert.equal(rules.trayTooltip(empty), 'Trading Terminal: engine running, 1 account, nothing open');
  assert.equal(rules.trayTooltip({ ...empty, totals: { positions: 2, pendings: 1, managed: 0 } }),
    'Trading Terminal: engine running, 1 account, 2 positions, 1 pending order');
});

// ----- security review: what a window may get and open ------------------------------------------------------------
test('a window gets the engine address and API token, never the control token that stops the engine', () => {
  const info = rules.rendererEngineInfo({ port: 8765, token: 'api-tok', control: 'ctl-secret', data_dir: 'C:/d' });
  assert.deepEqual(info, { port: 8765, token: 'api-tok', data_dir: 'C:/d' });
  assert.equal(JSON.stringify(info).includes('ctl-secret'), false);
  assert.deepEqual(rules.rendererEngineInfo({ error: 'engine did not start' }), { error: 'engine did not start' });
  assert.equal(rules.rendererEngineInfo(null), null);
});

test('only plain https links open in the system browser', () => {
  assert.equal(rules.externalUrlOk('https://platform.openai.com/api-keys'), true);
  for (const bad of ['http://example.com', 'file:///C:/Windows/system32/calc.exe', 'ms-settings:privacy', 'javascript:alert(1)',
    'https://user:pass@evil.example/', 'HTTPS:/x', `https://a.example/${'x'.repeat(3000)}`, 'https://', 42, null]) {
    assert.equal(rules.externalUrlOk(bad), false, String(bad).slice(0, 40));
  }
});

test('windows get no camera, microphone, location or notification permission', () => {
  for (const p of ['media', 'geolocation', 'notifications', 'midiSysex', 'hid', 'serial', 'usb', 'display-capture', 'openExternal']) {
    assert.equal(rules.permissionAllowed(p), false, p);
  }
  assert.equal(rules.permissionAllowed('clipboard-sanitized-write'), true);
  assert.equal(rules.permissionAllowed('fullscreen'), true);
});
