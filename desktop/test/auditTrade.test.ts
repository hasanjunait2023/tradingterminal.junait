// Audit-trade 2026-12-23 regression guards: the BUY quote button clipped at the
// right edge of the 280px ticket (even at 1920) because the quotes grid sized
// columns by min-content, and sibling narrow-panel / silent-failure defects.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = join(import.meta.dirname, '..', 'src');
const read = (p: string) => readFileSync(join(src, p), 'utf8');
const styles = read('styles.css');

test('quotes grid can shrink inside the 280px ticket (BUY clip)', () => {
  assert.match(styles, /\.quotes \{[^}]*grid-template-columns:minmax\(0,1fr\) auto minmax\(0,1fr\)/);
  assert.match(styles, /\.q \{[^}]*min-width:0/);
  assert.doesNotMatch(styles, /\.q b \{[^}]*min-width:9ch/);
  assert.match(styles, /@container \(max-width: 320px\) \{ \.q b \{ font-size: var\(--fs-strong\)/);
});

test('fallback quote digits are capped before instrument load', () => {
  for (const f of ['panels/OrderTicket.tsx', 'panels/OneClick.tsx', 'panels/ClickPlace.tsx']) {
    assert.match(read(f), /Math\.min\(5, Math\.max\(2,/, f);
  }
});

test('disabled Confirm states its reason in the panel, not tooltip-only', () => {
  assert.match(read('panels/OrderTicket.tsx'), /className="send-reason">\{gate\.reason\}/);
});

test('positions: BE failure is reported, close menu is keyboard-dismissable', () => {
  const p = read('panels/Positions.tsx');
  assert.match(p, /Break-even failed/);
  assert.match(p, /aria-haspopup="menu" aria-expanded=\{menu\}/);
  assert.match(p, /e\.key === 'Escape'\) setMenu\(false\)/);
  assert.match(styles, /\.table-panel td\.row-actions \{ position: sticky/);
});

test('calculator fits a narrow panel and throttles live entry', () => {
  assert.match(styles, /\.calc \{[^}]*repeat\(auto-fit, minmax\(min\(260px, 100%\), 1fr\)\)/);
  assert.match(read('panels/Calculator.tsx'), /now - liveAt\.current >= 1000/);
});

test('screenshot menu: plain Escape cancels, no emoji chrome', () => {
  const s = read('panels/ScreenshotMenu.tsx');
  assert.match(s, /if \(e\.key === 'Escape'\) \{ setSelecting\(false\)/);
  assert.doesNotMatch(s, /📷/);
  assert.match(s, /aria-label="Screenshot"/);
});

test('overlays clamp to their surface', () => {
  assert.match(styles, /\.oneclick \{[^}]*max-width:calc\(100% - 16px\)/);
  assert.match(read('panels/hotkeys.css'), /width:min\(280px, calc\(100% - 16px\)\)/);
  assert.match(read('panels/accountsStripRules.css'), /max-width:calc\(100vw - 16px\)/);
});

test('1366px topbar: meters yield, Kill stays on screen', () => {
  assert.match(styles, /@media \(max-width: 1420px\) \{ \.topbar \.meter \{ display: none; \}/);
});

test('preset chips are manual levels: auto-prep must not overwrite them', () => {
  const t = read('panels/OrderTicket.tsx');
  assert.match(t, /onSlTp=\{\(v\) => \{ autoFilled\.current = \{ sl: null, tp: null \}/);
  assert.match(t, /onApplyPreset=\{\(pr: OrderPreset\) => \{\s+setPreparing\(true\);\s+autoFilled\.current = \{ sl: null, tp: null \}/);
});

test('prep-line sync echo does not convert pips/R levels to price', () => {
  const b = readFileSync(join(src, 'lib/chartBridge.ts'), 'utf8');
  assert.match(b, /price !== prepState\.get\(prepKind\)\?\.price/);
  assert.match(b, /price !== prepState\.get\(kind\)\?\.price/);
});
