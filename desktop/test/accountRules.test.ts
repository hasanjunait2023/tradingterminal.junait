// Accounts without restart (Settings): live status labels, the confirm for open items, edit form, save messages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmLines, formFromAccount, needsReconnect, parseOpenItems, savedText, statusView } from '../src/panels/accountRules.ts';

test('status labels: connected, connecting, error with reason, disabled', () => {
  assert.deepEqual(statusView({ state: 'connected', error: '' }), { label: 'Connected', tone: 'good', busy: false });
  assert.equal(statusView({ state: 'connecting', error: '' }).label, 'Connecting…');
  assert.equal(statusView({ state: 'connecting', error: '' }).busy, true);
  assert.equal(statusView({ state: 'restarting', error: '' }).label, 'Reconnecting…');
  assert.equal(statusView({ state: 'stopping', error: '' }).label, 'Stopping…');
  assert.deepEqual(statusView({ state: 'error', error: 'terminal64.exe not found' }), { label: 'Error: terminal64.exe not found', tone: 'bad', busy: false });
  assert.equal(statusView({ state: 'error', error: '' }).label, 'Error: no answer from the terminal');
  assert.equal(statusView({ state: 'disabled', error: '' }).tone, 'muted');
  assert.equal(statusView({ state: 'not running', error: '' }).label, 'Not running');
  assert.equal(statusView(undefined).label, 'Not running');
});

const detail = {
  code: 'open_items', action: 'remove', message: 'x',
  open: { account_id: 'a', name: 'Exness Pro 1', kind: 'live', status: 'connected', managed: 1, copier: 'master', blocking: true,
    positions: [{ ticket: 1, symbol: 'XAUUSD', side: 'buy', volume: 0.2, profit: -12.5, sl: 2645 }],
    pendings: [{ ticket: 2, symbol: 'EURUSD', side: 'sell', type: 'limit', volume: 1, price: 1.1 }] },
};

test('a 409 from the engine is read back as the open items', () => {
  const o = parseOpenItems(JSON.stringify(detail));
  assert.equal(o?.action, 'remove');
  assert.equal(o?.open.positions.length, 1);
  assert.equal(parseOpenItems('risk settings above the ceiling'), null);
  assert.equal(parseOpenItems('{"code":"other"}'), null);
  assert.equal(parseOpenItems('{not json'), null);
});

test('confirm lists what is open and says nothing is closed', () => {
  const c = confirmLines(detail.action, detail.open);
  assert.match(c.title, /Remove Exness Pro 1/);
  assert.ok(c.items.some((x) => /XAUUSD buy 0\.2/.test(x) && /-12\.50/.test(x)));
  assert.ok(c.items.some((x) => /EURUSD sell limit 1 at 1\.1/.test(x)));
  assert.ok(c.items.some((x) => /1 trade-management rule/.test(x)));
  assert.ok(c.items.some((x) => /copier master/i.test(x)));
  assert.match(c.note, /stay open at the broker/);
  assert.match(c.button, /^Remove/);
  assert.match(confirmLines('stop', detail.open).button, /^Disable/);
  assert.match(confirmLines('restart', detail.open).note, /reconnect/i);
});

test('edit form is filled from a saved account; secrets are never filled', () => {
  const f = formFromAccount({ id: 'x1', name: 'X', kind: 'prop', platform: 'mt5', broker: 'FTMO', server: 'S', login: 123, terminal_path: 'C:/t.exe',
    color: '#ff0000', symbol_map: { XAUUSD: 'XAUUSDm', EURUSD: 'EURUSD.r' }, api_host: '', api_environment: 'demo', allow_live_trading: false, allowed_symbols: ['A', 'B'] });
  assert.equal(f.id, 'x1');
  assert.equal(f.login, '123');
  assert.equal(f.symbol_map, 'XAUUSD=XAUUSDm, EURUSD=EURUSD.r');
  assert.equal(f.allowed_symbols, 'A, B');
  assert.equal(f.password, '');
  assert.equal(f.api_key, '');
  assert.equal(f.private_key, '');
});

test('a password or key typed for an existing account reconnects it', () => {
  assert.equal(needsReconnect(true, { platform: 'mt5', password: 'p', api_key: '', private_key: '' }), true);
  assert.equal(needsReconnect(true, { platform: 'mt5', password: '', api_key: '', private_key: '' }), false);
  assert.equal(needsReconnect(false, { platform: 'mt5', password: 'p', api_key: '', private_key: '' }), false);
  assert.equal(needsReconnect(true, { platform: 'exness_api', password: '', api_key: 'k', private_key: 'p' }), true);
});

test('save messages say what happened, never "restart the app"', () => {
  for (const a of ['start', 'restart', 'update', 'stop', 'save', 'other']) assert.doesNotMatch(savedText(a), /restart the app/i);
  assert.match(savedText('start'), /connecting/i);
  assert.match(savedText('restart'), /others keep running/i);
});
