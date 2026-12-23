import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_TOOLS, TOOL_GROUPS, parseFavourites, toggleFavourite, moveFavourite } from '../src/panels/drawingTools.ts';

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
