// Pine Tiles: caps, sanitisation, tile: plot directives, throttled bus.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_CHART_SERIES, MAX_SERIES_POINTS, MAX_TABLE_COLS, MAX_TABLE_ROWS, MAX_TILES, MAX_TILE_SCAN,
  TileBus, cleanTileText, downsamplePoints, fmtTileCell, parseTileDirective,
  sanitizeTiles, tileCanvasPalette, tileCanvasPaletteFromDom, tileChartScale, tilesFromPlots, type ChartTile,
} from '../src/panels/pineTilesModel.ts';

const pts = (n: number, f: (i: number) => number | null = (i) => i) =>
  Array.from({ length: n }, (_, i) => ({ time: 1000 + i * 60_000, value: f(i) }));

test('caps: at most 3 tiles, junk kinds dropped', () => {
  const many = Array.from({ length: 6 }, (_, i) => ({ kind: 'table', title: `T${i}`, header: [], rows: [['a', 1]] }));
  assert.equal(sanitizeTiles(many).length, MAX_TILES);
  assert.deepEqual(sanitizeTiles([{ kind: 'nope' }, null, 42, 'x']), []);
  assert.deepEqual(sanitizeTiles('nope'), []);
  assert.deepEqual(sanitizeTiles(undefined), []);
});

test('table caps: rows/cols bounded, cells sanitised, control chars stripped', () => {
  const rows = Array.from({ length: MAX_TABLE_ROWS + 20 }, () => Array.from({ length: MAX_TABLE_COLS + 5 }, () => 'x'));
  const [t] = sanitizeTiles([{ kind: 'table', title: '  A\u0000B  ', header: ['h'.repeat(200)], rows }]) as any[];
  assert.equal(t.title, 'A B');
  assert.equal(t.rows.length, MAX_TABLE_ROWS);
  assert.equal(t.rows[0].length, MAX_TABLE_COLS);
  assert.equal(t.header[0].length, 80);
  const [u] = sanitizeTiles([{ kind: 'table', title: '', rows: [[NaN, Infinity, null, undefined, { evil: 1 }, '<script>']] }]) as any[];
  assert.equal(u.title, 'Table');
  assert.deepEqual(u.rows[0], [null, null, null, null, null, '<script>']); // text stays text; React escapes it
});

test('chart caps: 10 series, 500 points, colour whitelist, sorted by time', () => {
  const series = Array.from({ length: MAX_CHART_SERIES + 4 }, (_, i) => ({
    name: `S${i}`, color: i === 0 ? '#ff0000' : 'red; background:url(x)',
    points: pts(MAX_SERIES_POINTS + 300).reverse(),
  }));
  const [t] = sanitizeTiles([{ kind: 'chart', title: 'C', series }]) as ChartTile[];
  assert.equal(t!.series.length, MAX_CHART_SERIES);
  assert.equal(t!.series[0]!.points.length, MAX_SERIES_POINTS);
  assert.equal(t!.series[0]!.color, '#ff0000');
  assert.equal(t!.series[1]!.color, undefined);
  const times = t!.series[0]!.points.map((p) => p.time);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.equal(times[0], 1000); // first + last kept through downsampling
});

test('downsample keeps first/last and bounds length', () => {
  assert.deepEqual(downsamplePoints([1, 2, 3], 5), [1, 2, 3]);
  const d = downsamplePoints(Array.from({ length: 1001 }, (_, i) => i), 500);
  assert.equal(d.length, 500);
  assert.equal(d[0], 0);
  assert.equal(d[d.length - 1], 1000);
});

test('directives: chart/table, grouped and script-titled forms; ordinary plots ignored', () => {
  assert.deepEqual(parseTileDirective('tile:chart:RSI', 'My Script'), { kind: 'chart', tile: 'My Script', name: 'RSI' });
  assert.deepEqual(parseTileDirective('tile:table:Levels:Support'), { kind: 'table', tile: 'Levels', name: 'Support' });
  assert.deepEqual(parseTileDirective(' TILE:Chart:Momentum:MACD '), { kind: 'chart', tile: 'Momentum', name: 'MACD' });
  assert.equal(parseTileDirective('EMA 9'), null);
  assert.equal(parseTileDirective('tile:chart:'), null);
  assert.equal(parseTileDirective('tile:pie:X'), null);
});

test('tilesFromPlots: only tile: plots, table row = latest finite value, caps hold', () => {
  const tiles = tilesFromPlots({
    'EMA 9': pts(10),
    'tile:chart:RSI': pts(10, (i) => 50 + i),
    'tile:chart:Momentum:MACD': pts(10, (i) => i - 5),
    'tile:table:Levels:ATR': [...pts(5, () => 1.25), { time: 999_999, value: NaN }],
    'tile:table:Levels:Support': pts(3, () => 1900),
    'tile:chart:Fourth:Nope': pts(3), // 4th tile: dropped by the 3-tile cap
  }, 'My Script');
  assert.equal(tiles.length, 3);
  const chart = tiles.find((t) => t.title === 'My Script') as ChartTile;
  assert.equal(chart.series[0]!.name, 'RSI');
  assert.equal(chart.series[0]!.points.length, 10);
  const mom = tiles.find((t) => t.title === 'Momentum') as ChartTile;
  assert.equal(mom.series[0]!.name, 'MACD');
  const table = tiles.find((t) => t.kind === 'table') as any;
  assert.deepEqual(table.header, ['Name', 'Value']);
  assert.deepEqual(table.rows, [['ATR', 1.25], ['Support', 1900]]);
  assert.deepEqual(tilesFromPlots(null), []);
  assert.deepEqual(tilesFromPlots({ 'EMA 9': pts(3) }), []);
});

test('tilesFromPlots: series cap per chart tile', () => {
  const plots: Record<string, ReturnType<typeof pts>> = {};
  for (let i = 0; i < MAX_CHART_SERIES + 3; i++) plots[`tile:chart:G:S${i}`] = pts(2);
  const [t] = tilesFromPlots(plots) as ChartTile[];
  assert.equal(t!.series.length, MAX_CHART_SERIES);
});

test('throwing-getter points/plots are skipped, publish replaces stale tiles (M1)', () => {
  let now = 0;
  const bus = new TileBus(() => now, (fn) => setTimeout(fn, 0), () => {});
  bus.publish([{ kind: 'table', title: 'Old', header: [], rows: [['a', 1]] }], 'OldScript');
  assert.equal(bus.getSnapshot().tiles[0]!.title, 'Old');

  const evilTime: any = { value: 999 };
  Object.defineProperty(evilTime, 'time', { get() { throw new Error('boom'); } });
  const evilValue: any = { time: 1500 };
  Object.defineProperty(evilValue, 'value', { get() { throw new Error('boom'); } });
  const plots: Record<string, any> = {
    'tile:chart:NewChart:RSI': [{ time: 1000, value: 10 }, evilTime, evilValue, { time: 2000, value: 20 }],
  };
  Object.defineProperty(plots, 'tile:chart:Evil:Nope', { enumerable: true, get() { throw new Error('boom'); } });
  plots['tile:table:NewTable:ATR'] = [{ time: 1000, value: 1.25 }, evilValue];

  now = 1000; // past the coalesce window: deferred producer runs at flush
  bus.publishLazy(() => tilesFromPlots(plots, 'NewScript'), 'NewScript');
  const snap = bus.getSnapshot();
  assert.equal(snap.source, 'NewScript'); // fresh snapshot, not the stale Old one
  assert.deepEqual(snap.tiles.map((t) => t.title), ['NewChart', 'NewTable']);
  const chart = snap.tiles[0] as ChartTile;
  assert.deepEqual(chart.series[0]!.points, [{ time: 1000, value: 10 }, { time: 2000, value: 20 }]);
  assert.deepEqual((snap.tiles[1] as any).rows, [['ATR', 1.25]]); // throwing latest skipped, earlier finite kept
  bus.dispose();
});

test('chart scale: padded, flat series, all-na', () => {
  const mk = (vals: (number | null)[]): ChartTile => ({
    kind: 'chart', title: 'C',
    series: [{ name: 's', points: vals.map((v, i) => ({ time: i, value: v })) }],
  });
  const s = tileChartScale(mk([0, 100, null]))!;
  assert.ok(s.min < 0 && s.max > 100);
  const flat = tileChartScale(mk([50, 50]))!;
  assert.ok(flat.min < 50 && flat.max > 50);
  assert.equal(tileChartScale(mk([null, null])), null);
});

test('cell formatting + text cleaning', () => {
  assert.equal(fmtTileCell(null), 'na');
  assert.equal(fmtTileCell('abc'), 'abc');
  assert.equal(fmtTileCell(1234), '1,234');
  assert.equal(fmtTileCell(1.23456789), '1.23457');
  assert.equal(cleanTileText('  a\t b\n c '), 'a b c');
  assert.equal(cleanTileText({ x: 1 }), '');
});

test('bus: coalesces bursts, drops unchanged payloads, snapshot identity stable', () => {
  let now = 0;
  const timers: { fn: () => void; ms: number }[] = [];
  const bus = new TileBus(() => now, (fn, ms) => { timers.push({ fn, ms }); return timers.length as any; }, () => {});
  let notifies = 0;
  const unsub = bus.subscribe(() => { notifies++; });
  const table = (v: number) => [{ kind: 'table', title: 'T', header: [], rows: [['a', v]] }];

  bus.publish(table(1), 'Script'); // first publish flushes immediately
  assert.equal(notifies, 1);
  const snap1 = bus.getSnapshot();
  assert.equal(snap1.source, 'Script');

  now = 10;
  bus.publish(table(2), 'Script'); // inside the window: coalesced, not notified
  bus.publish(table(3), 'Script'); // latest wins
  assert.equal(notifies, 1);
  assert.equal(timers.length, 1);
  now = 300;
  timers[0]!.fn();
  assert.equal(notifies, 2);
  assert.deepEqual((bus.getSnapshot().tiles[0] as any).rows, [['a', 3]]);
  assert.notEqual(bus.getSnapshot(), snap1);

  bus.publish(table(3), 'Script'); // unchanged payload: no notify, same snapshot
  assert.equal(notifies, 2);
  const snap2 = bus.getSnapshot();
  bus.publish(table(3), 'Script');
  assert.equal(bus.getSnapshot(), snap2);

  now = 1000;
  bus.clear('Script');
  assert.equal(notifies, 3);
  assert.deepEqual(bus.getSnapshot().tiles, []);
  unsub();
  bus.dispose();
});

test('failed Pine re-run clears tiles + attachment on both error paths (source guard)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../src/panels/StrategyTester.tsx', import.meta.url), 'utf8');
  assert.match(src, /if \(!result\.ok\) \{ attached\.current = null; clearTiles\(\);/);
  assert.match(src, /catch \(e\) \{ attached\.current = null; clearTiles\(\); setErr/);
});

test('source line is a footer under the tiles row, not a flex column (source guard)', async () => {
  const { readFileSync } = await import('node:fs');
  const tsx = readFileSync(new URL('../src/panels/PineTiles.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(tsx, /className="pine-tiles-wrap">\s*<div className="pine-tiles">/);
  assert.ok(tsx.indexOf('pine-tiles-source') > tsx.indexOf('</div>', tsx.indexOf('pine-tiles">')));
  assert.match(css, /\.pine-tiles-wrap \{ display:flex; flex-direction:column;/);
  assert.doesNotMatch(css, /\.pine-tiles-source \{[^}]*align-self/);
});

test('bus: publish work coalesced — producer runs once at flush, latest wins', () => {
  let now = 0;
  const timers: { fn: () => void }[] = [];
  const bus = new TileBus(() => now, (fn) => { timers.push({ fn }); return timers.length as any; }, () => {});
  let notifies = 0, produced = 0;
  bus.subscribe(() => { notifies++; });
  const lazy = (v: number) => () => { produced++; return [{ kind: 'table', title: 'T', header: [], rows: [['a', v]] }]; };
  bus.publishLazy(lazy(1), 'S'); // first flush immediate
  assert.equal(produced, 1); assert.equal(notifies, 1);
  now = 10;
  for (let v = 2; v <= 20; v++) bus.publishLazy(lazy(v), 'S'); // burst inside window
  assert.equal(produced, 1); // superseded producers never ran: no repeated sanitise work
  assert.equal(notifies, 1);
  now = 300; timers[0]!.fn();
  assert.equal(produced, 2); // exactly one build for the whole burst
  assert.equal(notifies, 2);
  assert.deepEqual((bus.getSnapshot().tiles[0] as any).rows, [['a', 20]]); // latest wins
  // throwing producer keeps the previous snapshot, no notify
  now = 1000;
  bus.publishLazy(() => { throw new Error('boom'); }, 'S');
  assert.equal(notifies, 2);
  assert.deepEqual((bus.getSnapshot().tiles[0] as any).rows, [['a', 20]]);
  bus.dispose();
});

test('sanitiser edges: huge strings, odd cell types, NaN/Infinity, bidi controls', () => {
  assert.equal(cleanTileText('x'.repeat(1_000_000)).length, 80);
  assert.equal(cleanTileText('a\u202eb\u200bc\ufeffd'), 'a b c d');
  assert.equal(cleanTileText('a\u2066b\u2069c\u061cd'), 'a b c d'); // bidi isolates + ALM stripped too
  assert.equal(cleanTileText(NaN), '');
  assert.equal(cleanTileText(Infinity), '');
  const [t] = sanitizeTiles([{ kind: 'table', title: 'T', rows: [[true, 10n, Symbol('s'), [1, 2], new Date(0), () => 1, ' ok ']] }]) as any[];
  assert.deepEqual(t.rows[0], [null, null, null, null, null, null, 'ok']);
  assert.equal(fmtTileCell(NaN), 'na');
  assert.equal(fmtTileCell(Infinity), 'na');
  const scale = tileChartScale({ kind: 'chart', title: 'C', series: [{ name: 's', points: [
    { time: 0, value: Infinity }, { time: 1, value: 10 }, { time: 2, value: 20 }] }] })!;
  assert.ok(scale.min < 10 && scale.max > 20 && Number.isFinite(scale.max));
});

test('sanitiser bounds: junk scan capped, throwing getters skipped, huge series bounded', () => {
  const junk = Array.from({ length: MAX_TILE_SCAN }, () => ({ kind: 'nope' }));
  const valid = { kind: 'table', title: 'Late', header: [], rows: [['a', 1]] };
  assert.deepEqual(sanitizeTiles([...junk, valid]), []); // past scan cap: ignored, bounded work
  const evil: any = { kind: 'table', header: [], rows: [['a', 1]] };
  Object.defineProperty(evil, 'title', { get() { throw new Error('nope'); } });
  const [kept] = sanitizeTiles([evil, valid]) as any[];
  assert.equal(kept.title, 'Late'); // evil tile skipped, next tile survives
  const [chart] = sanitizeTiles([{ kind: 'chart', title: 'C', series: [
    { name: 's', points: pts(200_000) }] }]) as ChartTile[];
  assert.equal(chart!.series[0]!.points.length, MAX_SERIES_POINTS);
  assert.equal(chart!.series[0]!.points[0]!.time, 1000);
});

test('canvas palette: theme fallbacks, CSS vars win', () => {
  assert.deepEqual(tileCanvasPalette('light', '', ''), { muted: '#5f646e', line: '#eff0f3' });
  assert.deepEqual(tileCanvasPalette('dark', '', ''), { muted: '#8b9099', line: '#1d1f23' });
  assert.deepEqual(tileCanvasPalette(undefined, ' #abc ', ' #def '), { muted: '#abc', line: '#def' });
});

test('chart tile redraws on theme change without React state (source guard)', async () => {
  const { readFileSync } = await import('node:fs');
  const tsx = readFileSync(new URL('../src/panels/PineTiles.tsx', import.meta.url), 'utf8');
  assert.match(tsx, /window\.addEventListener\('tt-theme', redraw\)/);
  assert.match(tsx, /window\.removeEventListener\('tt-theme', redraw\)/);
  assert.match(tsx, /tileCanvasPaletteFromDom\(\s*document\.documentElement/);
  assert.doesNotMatch(tsx, /useState/); // redraw is canvas-only, never per-tick/theme React state
});

// ----- literal tile.* syntax (lib/pineTileSyntax) --------------------------------

test('expandTileCalls: table/chart/short/named forms rewrite onto the plot channel', async () => {
  const { expandTileCalls } = await import('../src/lib/pineTileSyntax.ts');
  const src = [
    '//@version=5',
    'indicator("T")',
    'tile.table("Levels", "ATR", ta.atr(14))',
    'tile.chart("Momentum", "MACD", ta.ema(close, 12) - ta.ema(close, 26))',
    'tile.table("RSI", ta.rsi(close, 14))',
    'tile.chart(title="Osc", name="CCI", value=ta.cci(close, 20))',
    'plot(close, "c")',
  ].join('\n');
  const { source, expanded } = expandTileCalls(src);
  assert.equal(expanded, 4);
  assert.match(source, /plot\(\(ta\.atr\(14\)\), "tile:table:Levels:ATR", display=display\.none\)/);
  assert.match(source, /plot\(\(ta\.ema\(close, 12\) - ta\.ema\(close, 26\)\), "tile:chart:Momentum:MACD", display=display\.none\)/);
  assert.match(source, /plot\(\(ta\.rsi\(close, 14\)\), "tile:table:RSI", display=display\.none\)/);
  assert.match(source, /plot\(\(ta\.cci\(close, 20\)\), "tile:chart:Osc:CCI", display=display\.none\)/);
  assert.match(source, /plot\(close, "c"\)/); // ordinary code untouched
});

test('expandTileCalls: strings, comments and lookalike identifiers are left alone', async () => {
  const { expandTileCalls } = await import('../src/lib/pineTileSyntax.ts');
  const src = [
    's = "tile.table(\\"X\\", \\"Y\\", close)"',
    '// tile.chart("A", "B", close)',
    'mytile.table("A", "B", close)',
    'x.tile.table("A", "B", close)',
    'tile.other("A", close)',
  ].join('\n');
  const { source, expanded } = expandTileCalls(src);
  assert.equal(expanded, 0);
  assert.equal(source, src); // byte for byte
  // a value expression carrying commas/parens inside strings and nested calls survives verbatim
  const tricky = 'tile.table("L", "F", str.format("{0},({1})", close, math.max(high, low)))';
  assert.match(expandTileCalls(tricky).source,
    /plot\(\(str\.format\("\{0\},\(\{1\}\)", close, math\.max\(high, low\)\)\), "tile:table:L:F", display=display\.none\)/);
});

test('expandTileCalls: malformed tile calls fail plainly before anything runs', async () => {
  const { expandTileCalls } = await import('../src/lib/pineTileSyntax.ts');
  assert.throws(() => expandTileCalls('tile.table(myTitle, "ATR", close)'), /must be a string literal/);
  assert.throws(() => expandTileCalls('tile.table("Lev:els", "ATR", close)'), /no ':'/);
  assert.throws(() => expandTileCalls('tile.table("Levels")'), /expected tile\.table/);
  assert.throws(() => expandTileCalls('tile.chart("A", "B", close, extra)'), /expected tile\.chart/);
  assert.throws(() => expandTileCalls('tile.table("A", "B", )'), /expected tile\.table/);
});

test('tile.* end to end: expanded source runs in PineTS and lands as tiles', async () => {
  const { expandTileCalls } = await import('../src/lib/pineTileSyntax.ts');
  const { PineTS } = await import('pinets');
  const bars: any[] = [];
  let p = 100;
  const t0 = Date.UTC(2026, 0, 1);
  for (let i = 0; i < 200; i++) {
    const o = p;
    p = p * (1 + Math.sin(i / 11) * 0.004);
    bars.push({
      openTime: t0 + i * 3_600_000, closeTime: t0 + (i + 1) * 3_600_000,
      open: o, high: Math.max(o, p) * 1.002, low: Math.min(o, p) * 0.998, close: p, volume: 1000,
    });
  }
  const src = [
    '//@version=5',
    'indicator("Tile demo")',
    'tile.table("Levels", "ATR", ta.atr(14))',
    'tile.chart("Momentum", "EMA gap", ta.ema(close, 12) - ta.ema(close, 26))',
    'plot(close, "Close")',
  ].join('\n');
  const ctx: any = await new PineTS(bars, 'EURUSD', '60').run(expandTileCalls(src).source);
  // Raw PineTS plots are {title: {data: points}}; the vela-pinets wrapper the app runs
  // through normalises them to {title: points} before StrategyTester publishes tiles.
  const plots = Object.fromEntries(Object.entries(ctx.plots).map(([k, v]: any) => [k, v.data]));
  const tiles = tilesFromPlots(plots, 'Tile demo');
  assert.equal(tiles.length, 2);
  const table = tiles.find((t) => t.kind === 'table') as any;
  const chart = tiles.find((t) => t.kind === 'chart') as any;
  assert.equal(table.title, 'Levels');
  assert.equal(table.rows[0][0], 'ATR');
  assert.ok(typeof table.rows[0][1] === 'number' && table.rows[0][1] > 0);
  assert.equal(chart.title, 'Momentum');
  assert.equal(chart.series[0].name, 'EMA gap');
  assert.ok(chart.series[0].points.length > 100);
});

test('theme DOM contract: palette follows data-theme flip + CSS vars (fake DOM root)', () => {
  // The store flips html[data-theme] and the CSS vars with it; the tile
  // canvas redraws on 'tt-theme' and re-reads both through this helper.
  const root: { dataset: { theme?: string } } = { dataset: { theme: 'dark' } };
  const vars: Record<string, string> = { '--muted': '', '--line-soft': '' };
  const cssVar = (name: string) => vars[name] ?? '';
  assert.deepEqual(tileCanvasPaletteFromDom(root, cssVar),
    { muted: '#8b9099', line: '#1d1f23' }); // dark fallbacks
  root.dataset.theme = 'light'; // theme toggle, as the store applies it
  assert.deepEqual(tileCanvasPaletteFromDom(root, cssVar),
    { muted: '#5f646e', line: '#eff0f3' }); // light fallbacks, no stale dark colours
  vars['--muted'] = ' #123456 ';
  vars['--line-soft'] = '#abcdef';
  assert.deepEqual(tileCanvasPaletteFromDom(root, cssVar),
    { muted: '#123456', line: '#abcdef' }); // live CSS vars win in either theme
  root.dataset.theme = 'dark';
  assert.deepEqual(tileCanvasPaletteFromDom(root, cssVar),
    { muted: '#123456', line: '#abcdef' });
  // Missing/odd DOM shapes degrade to the dark fallbacks, never throw.
  assert.deepEqual(tileCanvasPaletteFromDom(null, () => ''),
    { muted: '#8b9099', line: '#1d1f23' });
  assert.deepEqual(tileCanvasPaletteFromDom({}, () => ''),
    { muted: '#8b9099', line: '#1d1f23' });
  assert.deepEqual(tileCanvasPaletteFromDom({ dataset: {} }, () => ''),
    { muted: '#8b9099', line: '#1d1f23' });
});
