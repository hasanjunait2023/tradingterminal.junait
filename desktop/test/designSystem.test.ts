// Design-system guard (docs/DESIGN-SYSTEM.md): tokens exist, text pairs pass
// WCAG AA on the panel surface, spacing stays on the 4px grid, panel CSS uses
// tokens instead of hardcoded colours, and nothing blinks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const src = join(import.meta.dirname, '..', 'src');
const styles = readFileSync(join(src, 'styles.css'), 'utf8');

function token(name: string): string {
  const m = styles.match(new RegExp(`${name}\\s*:\\s*([^;]+);`));
  assert.ok(m, `token ${name} is defined`);
  return m[1].trim();
}
function luminance(hex: string): number {
  const raw = hex.replace('#', '');
  const h = raw.length === 3 ? [...raw].map((c) => c + c).join('') : raw;
  const rgb = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test('spacing, type, density and radius tokens are defined on scale', () => {
  for (const [name, px] of [['--s-1', 4], ['--s-2', 8], ['--s-3', 12], ['--s-4', 16],
    ['--s-5', 20], ['--s-6', 24], ['--s-8', 32]] as const) {
    assert.equal(token(name), `${px}px`, name);
    assert.equal(px % 4, 0, `${name} on the 4px grid`);
  }
  for (const name of ['--fs-label', '--fs-small', '--fs-body', '--fs-strong', '--fs-title', '--fs-display',
    '--ctl-sm', '--ctl', '--ctl-lg', '--row', '--tab-h', '--bar-top', '--bar-status', '--panel-bar-h',
    '--r-xs', '--r-sm', '--r', '--r-lg', '--r-xl', '--r-pill',
    '--shadow-sm', '--shadow-pop', '--shadow-dialog', '--focus-ring', '--inset',
    '--accent-soft', '--good-soft', '--bad-soft', '--warn-soft']) token(name);
  assert.equal(token('--ctl'), '28px');
  assert.equal(token('--row'), '28px');
});

function lightToken(name: string): string {
  const block = styles.slice(styles.indexOf(':root[data-theme="light"]'));
  const m = block.match(new RegExp(`${name}\\s*:\\s*([^;]+);`));
  assert.ok(m, `light token ${name} is defined`);
  return m[1].trim();
}

test('text and signal colours pass AA (4.5:1) on every surface, both themes', () => {
  // Robustness audit 2026-12-23: the rendered probe found --bad text at
  // 4.32:1 on --raised and light --muted at ~4.49:1 on --bg while the old
  // test only checked dark-on-panel. Checklist is 4.5:1 everywhere text sits.
  for (const [theme, tok] of [['dark', token], ['light', lightToken]] as const) {
    for (const surface of ['--bg', '--panel', '--raised', '--hover']) {
      for (const name of ['--text', '--text-2', '--muted']) {
        const ratio = contrast(tok(name), tok(surface));
        assert.ok(ratio >= 4.5, `${theme} ${name} on ${surface} is ${ratio.toFixed(2)}:1, needs 4.5:1`);
      }
    }
    for (const surface of ['--bg', '--panel', '--raised']) {
      for (const name of ['--accent-text', '--good', '--bad', '--warn']) {
        const ratio = contrast(tok(name), tok(surface));
        assert.ok(ratio >= 4.5, `${theme} ${name} on ${surface} is ${ratio.toFixed(2)}:1, needs 4.5:1`);
      }
    }
    assert.ok(contrast(tok('--on-accent'), tok('--accent')) >= 4.5, `${theme} white on accent fill`);
    assert.ok(contrast(tok('--on-accent'), tok('--sell-fill')) >= 4.5, `${theme} white on sell fill`);
    assert.ok(contrast('#ffffff', tok('--warn')) >= 4.5 || theme === 'dark',
      `${theme} white on warn fill (count badges)`);
  }
});

test('panel and orderflow CSS carry no hardcoded colours', () => {
  for (const dir of ['panels', 'orderflow']) {
    for (const file of readdirSync(join(src, dir)).filter((f) => f.endsWith('.css'))) {
      const css = readFileSync(join(src, dir, file), 'utf8');
      const hex = css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [];
      assert.deepEqual(hex, [], `${dir}/${file} hardcodes ${hex.join(', ')}; use a token`);
    }
  }
});

test('nothing blinks: no CSS animation anywhere in the renderer', () => {
  const files = [join(src, 'styles.css')];
  for (const dir of ['panels', 'orderflow']) {
    for (const file of readdirSync(join(src, dir)).filter((f) => f.endsWith('.css'))) {
      files.push(join(src, dir, file));
    }
  }
  for (const file of files) {
    // animation:none (reduced-motion kill switch, review-system) is anti-blink, allowed
    assert.ok(!/animation\s*:\s*(?!none\b)/.test(readFileSync(file, 'utf8')), `${file} animates`);
  }
});
