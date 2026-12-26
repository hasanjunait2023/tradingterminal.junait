// What-if form and chart helpers, setup checklist status mapping, and the help page renderer (no HTML injection).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BLANK_FORM, describe, equityLines, fmtR, formToRules, rTone } from '../src/panels/whatIfRules.ts';
import { actionLabel, shouldAutoOpen, sortItems, statusLabel, statusOf, statusTone, summaryLine, type CheckItem } from '../src/panels/checklistRules.ts';
import { helpTopicFor, pageTitle, parseInline, parseMarkdown, renderBlocks } from '../src/lib/helpMarkdown.ts';

test('custom what-if form to rules', () => {
  assert.deepEqual(formToRules(BLANK_FORM).rules, { name: 'Custom', exit: 'actual' });
  const r = formToRules({ ...BLANK_FORM, name: 'Mine', tp_mode: 'r', tp_value: '2', be_on: true, be_r: '1', trail: 'atr', trail_value: '1.5', time_stop: '4', exit: 'rules', horizon: '48' }).rules!;
  assert.deepEqual(r, { name: 'Mine', exit: 'rules', tp: { mode: 'r', value: 2 }, break_even: { trigger_r: 1, offset_pips: 0 },
    trailing: { mode: 'atr', atr_mult: 1.5, atr_period: 14, timeframe: '15' }, time_stop_hours: 4, horizon_hours: 48 });
  assert.match(formToRules({ ...BLANK_FORM, sl_mode: 'pips', sl_value: '' }).error!, /Stop loss in pips/);
  assert.match(formToRules({ ...BLANK_FORM, tp_mode: 'r', tp_value: '-1' }).error!, /Take profit in R/);
  assert.match(formToRules({ ...BLANK_FORM, time_stop: '500' }).error!, /Time stop/);
  assert.match(formToRules({ ...BLANK_FORM, exit: 'rules', horizon: '0' }).error!, /Horizon/);
  assert.deepEqual(formToRules({ ...BLANK_FORM, tp_mode: 'none' }).rules!.tp, { mode: 'none' });
});

test('rule description and R formats', () => {
  assert.equal(describe({ break_even: { trigger_r: 1, offset_pips: 0 }, exit: 'actual' }), 'SL yours · TP yours · BE at 1R · else your exit');
  assert.equal(describe({ tp: { mode: 'r', value: 2 }, exit: 'rules' }), 'SL yours · TP 2R · exit by the rules (up to 24h)');
  assert.equal(describe({ tp: { mode: 'none' }, trailing: { mode: 'atr', atr_mult: 1.5, timeframe: '15' }, exit: 'rules', horizon_hours: 12 }),
    'SL yours · no TP · trail 1.5 ATR (M15) · exit by the rules (up to 12h)');
  assert.equal(fmtR(1.234), '+1.23R'); assert.equal(fmtR(-0.5), '-0.50R'); assert.equal(fmtR(null), '—');
  assert.equal(rTone(0.2), 'good'); assert.equal(rTone(-1), 'bad'); assert.equal(rTone(0), '');
});

test('equity lines share one scale with zero inside', () => {
  const eq = [{ t: 1, actual: 1, alts: [2] }, { t: 2, actual: -1, alts: [3] }];
  const l = equityLines(eq, 1, 100, 50, 0);
  assert.equal(l.min, -1); assert.equal(l.max, 3);
  assert.equal(l.actual.split(' ').length, 3); // the start at 0R plus one point per trade
  assert.equal(l.actual.split(' ')[0], '0.0,37.5'); // 0R sits a quarter up from the bottom (range -1..3)
  assert.equal(l.alts[0]!.split(' ')[2], '100.0,0.0'); // the highest point at the top right
  assert.equal(equityLines([], 2).alts.length, 2);
});

test('checklist status mapping and order', () => {
  assert.equal(statusOf('weird'), 'info');
  assert.deepEqual(['ok', 'needs_you', 'info', 'not_this_os'].map(statusLabel), ['OK', 'Needs you', 'Info', 'Not on this OS']);
  assert.equal(statusTone('needs_you'), 'warn'); assert.equal(statusTone('ok'), 'good');
  const it = (id: string, status: any): CheckItem => ({ id, title: id, status, detail: '', hint_en: '', hint_bn: '', action: null });
  assert.deepEqual(sortItems([it('a', 'ok'), it('b', 'not_this_os'), it('c', 'needs_you'), it('d', 'info'), it('e', 'needs_you')]).map((x) => x.id), ['c', 'e', 'd', 'a', 'b']);
  assert.equal(summaryLine({ items: [it('a', 'ok'), it('c', 'needs_you'), it('b', 'not_this_os')], counts: {} as any, platform: 'linux', time_ms: 0 }), '1 needs you · 1 OK · 1 not on this OS');
  assert.equal(summaryLine(null), 'Checking…');
  assert.equal(actionLabel({ panel: 'settings', section: 'Backups' }), 'Open Settings > Backups');
  assert.equal(actionLabel({ panel: 'ai_settings', section: 'providers' }), 'Open AI settings > Providers');
  assert.equal(actionLabel(null), null);
  assert.equal(shouldAutoOpen(null), true); assert.equal(shouldAutoOpen('1'), false);
});

test('help markdown: blocks, inline, safe links', () => {
  const b = parseMarkdown('# Chart\n\n> সংক্ষেপে: চার্ট।\n\nSome **bold** and `Alt+A`.\n\n- one\n- two\n  more\n\n1. first\n2. second\n\n```\ncode <b>\n```');
  assert.deepEqual(b.map((x) => x.t), ['h', 'quote', 'p', 'ul', 'ol', 'pre']);
  assert.equal(pageTitle(b), 'Chart');
  assert.deepEqual(parseInline('see [alerts](help:alerts) and [site](https://example.org/x)'), [
    { t: 'text', v: 'see ' }, { t: 'help', v: 'alerts', topic: 'alerts' }, { t: 'text', v: ' and ' }, { t: 'ext', v: 'site', href: 'https://example.org/x' }]);
  // unsafe targets keep only their label
  for (const bad of ['javascript:alert%281%29', 'data:text/html,x', 'http://plain.example', 'help:../x', 'https://a.b/"onmouseover=x']) {
    assert.deepEqual(parseInline(`[x](${bad})`), [{ t: 'text', v: 'x' }], bad);
  }
  assert.equal(helpTopicFor('backtest'), 'tester'); assert.equal(helpTopicFor('screener'), 'index'); assert.equal(helpTopicFor(undefined), 'index');
});

test('help rendering escapes HTML in every place', () => {
  const md = '# <img src=x onerror=alert(1)>\n\n<script>alert(1)</script> **<b>x</b>** `<i>` [<u>l</u>](help:chart)\n\n> <iframe>\n\n- <a href="javascript:1">y</a>\n\n```\n</pre><script>1</script>\n```';
  const html = renderToStaticMarkup(createElement('div', null, ...renderBlocks(parseMarkdown(md))));
  assert.ok(!/<script|<img|<iframe|<u>|<i>|<a href="javascript/i.test(html), html);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('<a href="#help-chart">&lt;u&gt;l&lt;/u&gt;</a>'));
  assert.ok(html.includes('<blockquote lang="bn">&lt;iframe&gt;</blockquote>'));
});
