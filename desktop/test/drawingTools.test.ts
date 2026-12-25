import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_TOOLS, TOOL_GROUPS, TWO_CLICK_TOOLS, parseFavourites, toggleFavourite, moveFavourite } from '../src/panels/drawingTools.ts';
import { readFileSync } from 'node:fs';

describe('drawing tools catalogue', () => {
  it('exposes every builtin + tt tool exactly once', () => {
    assert.equal(new Set(ALL_TOOLS).size, ALL_TOOLS.length);
    for (const t of ['trendline','ray','extendedline','hline','vline','parallelchannel','fibretracement','fibextension','pitchfork','box','text','position','tt.pitchfan','tt.ghost-feed'])
      assert.ok(ALL_TOOLS.includes(t), t);
    assert.ok(ALL_TOOLS.length >= 95, String(ALL_TOOLS.length));
    assert.equal(TOOL_GROUPS.length, 7);
  });
  it('favourites parse/toggle/reorder persist-shape', () => {
    assert.deepEqual(parseFavourites('["trendline","bogus","trendline","hline"]'), ['trendline','hline']);
    assert.deepEqual(parseFavourites('junk'), []);
    assert.deepEqual(toggleFavourite(['trendline'], 'hline'), ['trendline','hline']);
    assert.deepEqual(toggleFavourite(['trendline','hline'], 'trendline'), ['hline']);
    assert.deepEqual(moveFavourite(['a','trendline','hline'], 'hline', 0), ['hline','a','trendline']);
  });
});

describe('two-click drawing placement (already native in Vela)', () => {
  it('trendline/rectangle-class tools are in the catalogue for click-anchor-click-end', () => {
    for (const t of TWO_CLICK_TOOLS) assert.ok(ALL_TOOLS.includes(t), t);
    assert.ok(TWO_CLICK_TOOLS.includes('trendline') && TWO_CLICK_TOOLS.includes('box'));
  });
  it('our tt.* tools set no drag/freehand placement override, so Vela click placement applies', () => {
    const reg = readFileSync(new URL('../src/plugins/drawings/register.ts', import.meta.url), 'utf8');
    assert.ok(!/placement\s*:/.test(reg), 'a placement override would change click placement');
    const chrome = readFileSync(new URL('../src/panels/ShortcutsSheet.tsx', import.meta.url), 'utf8');
    assert.ok(chrome.includes('click anchor, click end (Esc cancels)'), 'discoverable in shortcuts sheet');
  });
});
