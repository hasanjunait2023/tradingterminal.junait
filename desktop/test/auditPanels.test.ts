// Panels audit 2026-12-23: alert shortcut/delivery validation and the
// layout guards behind the screenshot findings (wrap-bar overlap, alerts
// narrow dock, news-tag contrast token).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shortcutCondition, validateDelivery } from '../src/panels/alertBuilder.ts';

test('alert shortcuts refuse empty numbers instead of alerting at 0', () => {
  assert.throws(() => shortcutCondition('price', { op: 'crosses_above', price: '' }), /Price needs a number/);
  assert.throws(() => shortcutCondition('price', { op: 'crosses_above', price: 'abc' }), /Price needs a number/);
  assert.throws(() => shortcutCondition('rsi', { op: '<', len: '14', level: '' }), /RSI level needs a number/);
  assert.throws(() => shortcutCondition('rsi', { op: '<', len: '0', level: '30' }), /1-2000/);
  assert.deepEqual(shortcutCondition('price', { op: 'crosses_above', price: '2675.5' }),
    { left: { src: 'close' }, op: 'crosses_above', right: { value: 2675.5 } });
});

test('EMA cross refuses fast >= slow and drawing refuses a missing line', () => {
  assert.throws(() => shortcutCondition('ema-cross', { op: 'crosses_above', fast: '50', slow: '20' }), /below the slow/);
  assert.throws(() => shortcutCondition('ema-cross', { op: 'crosses_above', fast: '20', slow: '20' }), /below the slow/);
  assert.deepEqual(shortcutCondition('ema-cross', { op: 'crosses_below', fast: '20', slow: '50' }),
    { left: { ind: 'ema', len: 20 }, op: 'crosses_below', right: { ind: 'ema', len: 50 } });
  assert.throws(() => shortcutCondition('drawing', { op: 'crosses_above' }), /trend line/);
  assert.throws(() => shortcutCondition('drawing', { op: 'crosses_above', line: [1, 2, 3] }), /trend line/);
});

test('advanced JSON must be a non-empty condition object', () => {
  assert.throws(() => shortcutCondition('custom', { json: '' }), /condition object/);
  assert.throws(() => shortcutCondition('custom', { json: '[]' }), /condition object/);
  assert.throws(() => shortcutCondition('custom', { json: '{bad' }));
  assert.deepEqual(shortcutCondition('custom', { json: '{"session":"London"}' }), { session: 'London' });
});

test('delivery must reach somewhere and ticked channels need addresses', () => {
  const base = { app: false, telegram: false, webhook: false, chat: '', url: '' };
  assert.throws(() => validateDelivery(base), /at least one delivery/);
  assert.throws(() => validateDelivery({ ...base, telegram: true }), /chat id/);
  assert.throws(() => validateDelivery({ ...base, webhook: true }), /needs a URL/);
  assert.throws(() => validateDelivery({ ...base, webhook: true, url: 'http://example.com/hook' }), /https/);
  assert.throws(() => validateDelivery({ ...base, webhook: true, url: 'not a url' }), /valid URL/);
  assert.deepEqual(validateDelivery({ ...base, app: true }), ['app']);
  assert.deepEqual(validateDelivery({ app: true, telegram: true, webhook: true, chat: '123', url: 'https://example.com/hook' }),
    ['app', 'telegram', 'webhook']);
});

const css = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('wrapping panel bars grow instead of painting over the list below', () => {
  const styles = css('../src/styles.css');
  assert.match(styles, /\.panel-bar \{ flex: 0 0 auto;/);
  assert.match(styles, /\.table-panel:has\(> table\):has\(> \.panel-bar\.wrap\) th \{ top: 0; \}/);
});

test('alerts narrow-dock layout and news-tag contrast token stay in place', () => {
  const panels = css('../src/panels/panels.css');
  assert.match(panels, /\.alerts-panel \.alerts-table \{ table-layout: fixed; \}/);
  assert.match(panels, /\.news-tags \{ color: var\(--accent-text\); \}/);
  assert.doesNotMatch(panels, /#[0-9a-fA-F]{3,8}\b/, 'panels.css uses design tokens only');
  assert.doesNotMatch(panels, /animation|@keyframes/, 'nothing blinks');
});

test('alert sound stays off by default and creating an alert does not enable it', () => {
  const store = css('../src/lib/store.ts');
  assert.match(store, /get alerts\(\) \{ return localStorage\.getItem\('tt\.sound\.alerts'\) === '1'; \}/);
  const alerts = css('../src/panels/Alerts.tsx');
  assert.doesNotMatch(alerts, /sounds\.set\(/);
  assert.match(alerts, /sound \{sounds\.alerts \? 'on' : 'off'\}/);
});

test('strength heat value contrast and duplicate news links stay fixed', () => {
  const panels = css('../src/panels/panels.css');
  assert.match(panels, /\.heat-val\.pos \{ color: color-mix\(in srgb, var\(--good\) 55%, var\(--text\)\); \}/);
  const market = css('../src/panels/MarketPanels.tsx');
  assert.match(market, /key=\{`\$\{n\.link\}\|\$\{n\.time_ms\}\|\$\{i\}`\}/);
  assert.match(market, /8 \+ \(20 \* Math\.abs\(v\)\) \/ pmax/);
});

test('alert editor validation is inline (toast sits under the modal) and forward Compare keeps detail open', () => {
  const alerts = css('../src/panels/Alerts.tsx');
  assert.match(alerts, /formErr && <div className="bad" role="alert">/);
  assert.doesNotMatch(alerts, /toast\(`Alert:/);
  const research = css('../src/panels/ResearchTools.tsx');
  assert.match(research, /if \(open !== r\.id\) void show\(r\.id\); void compare\(r\.id\);/);
});
