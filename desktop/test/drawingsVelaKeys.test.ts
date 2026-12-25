// Drawings legacy style/text keys -> Vela keys (2026-12-25): old saved
// drawings (style {fill,color,width}, text {content}) must still read, and
// everything saved from now on carries fillColor/lineColor/lineWidth + value.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { migrateDrawingKeys, readFillColor, readTextValue } from '../src/plugins/drawings/legacyKeys.ts';

describe('old-format saved drawings still load (compat read)', () => {
  it('reads legacy text content and fill when Vela keys are absent', () => {
    assert.equal(readTextValue({ content: 'old note' }), 'old note');
    assert.equal(readTextValue({ value: '', content: 'old note' }), 'old note');
    assert.equal(readFillColor({ fill: '#f23645' }), '#f23645');
    assert.equal(readTextValue(undefined), '');
    assert.equal(readFillColor(undefined), undefined);
  });
  it('a present Vela key wins over the legacy key beside it', () => {
    assert.equal(readTextValue({ value: 'new', content: 'old' }), 'new');
    assert.equal(readFillColor({ fillColor: 'transparent', fill: '#f23645' }), 'transparent');
  });
  it('migrates a whole old serialized drawing, geometry untouched, input unmutated', () => {
    const old = {
      id: 'd1', type: 'tt.anchored-note', paneId: 'main',
      anchors: [{ time: 1, price: 2 }, { time: 3, price: 4 }],
      style: { fill: 'rgba(41,98,255,0.85)', color: '#2962ff', width: 3, lineStyle: 'solid' },
      text: { content: 'Note', size: 'small' },
      locked: false, visible: true,
    };
    const migrated = migrateDrawingKeys(old);
    assert.deepEqual(migrated.style, { lineStyle: 'solid', fillColor: 'rgba(41,98,255,0.85)', lineColor: '#2962ff', lineWidth: 3 });
    assert.deepEqual(migrated.text, { size: 'small', value: 'Note' });
    assert.deepEqual(migrated.anchors, old.anchors);
    assert.equal(old.style.fill, 'rgba(41,98,255,0.85)', 'input not mutated');
    assert.equal(old.text.content, 'Note', 'input not mutated');
  });
  it('migration never overwrites a Vela key the user already set via settings', () => {
    const d = migrateDrawingKeys({
      style: { fill: '#f23645', fillColor: '#089981', color: '#111111', lineColor: '#222222', width: 1, lineWidth: 4 },
      text: { content: 'old', value: 'edited' },
    });
    assert.deepEqual(d.style, { fillColor: '#089981', lineColor: '#222222', lineWidth: 4 });
    assert.deepEqual(d.text, { value: 'edited' });
  });
});

describe('new-format save shape', () => {
  it('a migrated drawing serializes with Vela keys only (no legacy keys survive)', () => {
    const saved = JSON.parse(JSON.stringify(migrateDrawingKeys({
      style: { fill: '#f23645', color: 'transparent', width: 2 },
      text: { content: 'hi' },
    })));
    assert.deepEqual(Object.keys(saved.style).sort(), ['fillColor', 'lineColor', 'lineWidth']);
    assert.deepEqual(Object.keys(saved.text), ['value']);
  });
  it('register.ts declares defaults with Vela keys only, no legacy seam left', () => {
    const reg = readFileSync(new URL('../src/plugins/drawings/register.ts', import.meta.url), 'utf8');
    assert.ok(!/style:\s*\{[^}]*\b(fill|color|width):/.test(reg), 'legacy style default key');
    assert.ok(!/text:\s*\{\s*content:/.test(reg), 'legacy text default key');
    assert.ok(!/\.text\?\.content|\.style\?\.fill\b/.test(reg), 'direct legacy read outside compat helpers');
    assert.ok(!/Legacy(Style|Text|Definition)/.test(reg), 'legacy seam types removed');
    for (const k of ['fillColor:', 'lineColor:', 'lineWidth:', "value: 'Note'"])
      assert.ok(reg.includes(k), `missing Vela default ${k}`);
    assert.ok(reg.includes('readTextValue(c.text)') && reg.includes('readFillColor(c.style)'),
      'shapes() compat-reads old saved drawings');
  });
});
