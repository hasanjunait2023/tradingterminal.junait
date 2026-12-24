// Audit 2026-12-23 (tt/audit-ai): guards for the defects the screenshot pass
// proved — top-bar wrap/clip, settings fold, quant scroll, onboarding ovals,
// warnings/signals chrome, MCP token masking. Source-level, like
// designSystem.test.ts; rendered proof is tests-ui/audit_ai_shots.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const styles = read('src/styles.css');

test('top bar children cannot shrink-wrap; readouts step aside by width', () => {
  assert.match(styles, /\.topbar > \* \{ flex: none; \}/);
  assert.match(styles, /\.topbar \.kv, \.topbar \.meter, \.topbar \.guard-meter \{ white-space: nowrap; \}/);
  assert.match(styles, /@media \(max-width: 1720px\) \{ \.topbar \.kv-broker \{ display: none; \} \}/);
  assert.match(styles, /@media \(max-width: 1240px\)/);
  const top = read('src/panels/TopBar.tsx');
  for (const cls of ['kv-equity', 'kv-today', 'kv-broker']) assert.ok(top.includes(cls), cls);
});

test('settings card fits the viewport and Save sticks above the fold', () => {
  assert.match(styles, /\.modal:has\(> \.settings-card\) \{ padding-top: var\(--s-4\); \}/);
  assert.match(styles, /\.modal-card\.settings-card \{ max-height: calc\(100dvh - 32px\); \}/);
  assert.match(styles, /\.settings-body \{ flex: 1; min-height: 0; \}/);
  assert.match(styles, /\.settings-scroll \.settings-sec \.modal-actions \{ position: sticky;/);
});

test('quant/all tabs scroll instead of clipping their flows', () => {
  const ai = read('src/panels/ai.css');
  assert.match(ai, /\.aiq-all\{[^}]*overflow-y:auto\}/);
  assert.match(ai, /\.aiq-all>\*\{flex:none\}/);
});

test('onboarding dots are round with a real hit area', () => {
  const css = read('src/panels/onboarding.css');
  assert.match(css, /\.onboarding-dots button \{[^}]*min-height: 0;/);
  assert.match(css, /\.onboarding-dots button::after/);
});

test('warnings centre: badge-only, Escape closes, phone-safe width', () => {
  const tsx = read('src/panels/WarningsCentre.tsx');
  assert.match(tsx, /aria-expanded=\{open\}/);
  assert.match(tsx, /e\.key === 'Escape'/);
  assert.ok(!tsx.includes('⚠'), 'no glyph icon in chrome');
  assert.match(read('src/panels/warnings.css'), /width:min\(360px, calc\(100vw - 16px\)\)/);
});

test('signals strip: GO/WAIT pair chips always, SKIP in title, no emoji in chrome', () => {
  const tsx = read('src/panels/SignalsStrip.tsx');
  for (const e of ['🎯', '🟢', '🟡', '🔴']) assert.ok(!tsx.includes(e), e);
  // Boss 2026-12-24: strip shows top GO + WAIT pairs with score; counts/clock in title
  assert.match(tsx, /pairChips\('go', sum\.goTop, sum\.go\)/);
  assert.match(tsx, /pairChips\('wait', sum\.waitTop, sum\.wait\)/);
  assert.match(tsx, /SKIP \$\{sum\.skip\}/);
  assert.match(read('src/styles.css'), /\.signals-strip \{[^}]*height:34px/);
});

test('MCP connect masks the token in snippets; copy inserts the real one', () => {
  const tsx = read('src/panels/McpConnect.tsx');
  assert.match(tsx, /const shown = '<token>';/);
  assert.match(tsx, /propose-only, it can never place an order/);
  assert.ok(!/Bearer \$\{token/.test(tsx), 'token never interpolated into a snippet string');
});

test('AI panel: one provider select, no emoji chrome, menu closes', () => {
  const tsx = read('src/panels/AIChat.tsx');
  assert.equal(tsx.split('aria-label="AI provider"').length - 1, 1);
  for (const e of ['✦', '🎙', '◎']) assert.ok(!tsx.includes(e), e);
  assert.match(tsx, /closest\('\.aiq-menuwrap'\)/);
  assert.match(tsx, /No chat matches/);
});

test('bell and app menu close on Escape with aria-expanded', () => {
  const tsx = read('src/panels/AppChrome.tsx');
  assert.equal(tsx.split("e.key === 'Escape'").length - 1 >= 2, true);
  assert.match(tsx, /aria-label="Notifications"[^>]*aria-expanded/);
  assert.match(tsx, /aria-label="Menu"[^>]*aria-expanded/);
  assert.match(styles, /\.bell-panel \{[^}]*width:min\(420px, calc\(100vw - 16px\)\)/);
  assert.match(styles, /\.bell-panel \.panel-bar \{ flex-wrap: wrap; \}/);
  assert.match(styles, /\.bell-panel \.tabs \{ order: 3; flex-basis: 100%;/);
});

test('AI settings knowledge tab survives a missing embeddings block', () => {
  const tsx = read('src/panels/AISettings.tsx');
  assert.match(tsx, /Array\.isArray\(r\?\.items\)/);
  assert.match(tsx, /if \(r\?\.embeddings\) setEmb/);
  assert.ok(!tsx.includes('setEmb(r.embeddings)'), 'unguarded setEmb blanks the app');
  const prov = read('src/panels/AIProviders.tsx');
  assert.match(prov, /Array\.isArray\(data\.providers\)/);
  assert.match(prov, /Array\.isArray\(data\.presets\)/);
});
