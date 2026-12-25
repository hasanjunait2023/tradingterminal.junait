// TradingView-style drawing toolbar catalogue (Boss 2026-12-22): every Vela built-in
// tool plus our tt.* tools, grouped like TradingView's left rail (lines, channels/
// pitchforks, fib/gann, patterns, forecast/measure, shapes, annotations/icons).
// Favourites: Vela stars tools in flyouts but the app never persisted the set, and two
// workspace instances share Vela's persist key, so stars were lost/clobbered. We persist
// our own copy and restore it into every cell.
export interface ToolGroup { id: string; label: string; tools: string[] }
export const TOOL_GROUPS: ToolGroup[] = [
  { id: 'lines', label: 'Lines', tools: ['trendline', 'ray', 'extendedline', 'hline', 'hray', 'vline', 'crossline', 'infoline', 'trendangle'] },
  { id: 'channels', label: 'Channels & Pitchforks', tools: ['parallelchannel', 'disjointchannel', 'flattopbottom', 'regressionchannel', 'pitchfork', 'schiffpitchfork', 'modifiedschiffpitchfork', 'insidepitchfork', 'tt.pitchfan'] },
  { id: 'fibonacci', label: 'Fibonacci & Gann', tools: ['fibretracement', 'fibextension', 'fibextensiontrend', 'fibfan', 'fibchannel', 'fibspeedfan', 'fibtimezones', 'trendfibtime', 'fibcircles', 'fibarcs', 'fibwedge', 'fibspiral', 'gannfan', 'gannbox', 'gannsquare', 'tt.gann-square-fixed', 'dedekind', 'sonic', 'supersonic', 'goldensonic', 'goldensupersonic'] },
  { id: 'patterns', label: 'Patterns', tools: ['xabcd', 'abcd', 'elliottimpulse', 'elliottcorrection', 'headshoulders', 'gartley', 'bat', 'butterfly', 'crab', 'shark', 'cypher', 'tt.triangle-pattern', 'tt.three-drives', 'tt.elliott-triangle', 'tt.elliott-double-combo', 'tt.elliott-triple-combo'] },
  { id: 'measure', label: 'Forecast & Measure', tools: ['position', 'datepricerange', 'tt.position-forecast', 'tt.bars-pattern', 'tt.ghost-feed', 'anchoredvwap', 'fixedrangevp', 'magnifier', 'fairvaluegap', 'orderblock', 'liquidity'] },
  { id: 'shapes', label: 'Shapes', tools: ['box', 'rotatedrect', 'ellipse', 'circle', 'triangle', 'polyline', 'path', 'arc', 'curve', 'tt.double-curve', 'tt.sector', 'freehand', 'highlighter', 'tt.sine-line', 'tt.cyclic-lines', 'tt.time-cycles'] },
  { id: 'annotations', label: 'Text & Icons', tools: ['text', 'note', 'callout', 'comment', 'pricenote', 'pricelabel', 'signpost', 'tt.anchored-note', 'arrow', 'tt.arrow-marker', 'arrowmarkup', 'arrowmarkdown', 'tt.arrow-mark-left', 'tt.arrow-mark-right', 'flagmark', 'iconstamp'] },
];
export const ALL_TOOLS = TOOL_GROUPS.flatMap((g) => g.tools);
// Two-click placement (Bookmap 8.1 candidate, verified 2026-12-25): Vela places most tools
// click-then-move-then-click natively (trendline/rectangle-class included; Escape cancels
// placement), and our tt.* tools set no placement override, so they inherit click placement.
// No overlay of ours intercepts chart clicks — that would fight click-to-place orders.
export const TWO_CLICK_TOOLS = ['trendline', 'ray', 'extendedline', 'box', 'ellipse', 'circle', 'triangle', 'fibretracement', 'parallelchannel'];
const LABELS: Record<string, string> = {
  trendline: 'Trend Line', ray: 'Ray', extendedline: 'Extended Line', hline: 'Horizontal Line',
  hray: 'Horizontal Ray', vline: 'Vertical Line', crossline: 'Cross Line', infoline: 'Info Line',
  trendangle: 'Trend Angle', parallelchannel: 'Parallel Channel', disjointchannel: 'Disjoint Channel',
  flattopbottom: 'Flat Top/Bottom', regressionchannel: 'Regression Channel', pitchfork: 'Pitchfork',
  fibretracement: 'Fib Retracement', fibextension: 'Fib Extension', position: 'Long/Short Position',
  datepricerange: 'Date & Price Range', box: 'Rectangle', text: 'Text', note: 'Note',
};
export const toolLabel = (t: string) => LABELS[t] ?? t.replace(/^tt\./, '').replace(/[-_]/g, ' ')
  .replace(/\b\w/g, (c) => c.toUpperCase());

export const FAV_KEY = 'tt.drawingFavourites.v1';
export function parseFavourites(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? '[]');
    if (!Array.isArray(v)) return [];
    return [...new Set(v.filter((x): x is string => typeof x === 'string' && ALL_TOOLS.includes(x)))];
  } catch { return []; }
}
export function toggleFavourite(favs: string[], tool: string): string[] {
  return favs.includes(tool) ? favs.filter((f) => f !== tool) : [...favs, tool];
}
export function moveFavourite(favs: string[], tool: string, to: number): string[] {
  const from = favs.indexOf(tool);
  if (from < 0) return favs;
  const next = [...favs];
  next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, tool);
  return next;
}

const SHORT_LABELS: Record<string, string> = {
  trendline: 'Trend', ray: 'Ray', extendedline: 'Ext Line', hline: 'H-Line', hray: 'H-Ray',
  vline: 'V-Line', crossline: 'Cross', fibretracement: 'Fib', fibextension: 'Fib Ext',
  parallelchannel: 'Channel', pitchfork: 'Pitchfork', box: 'Rect', ellipse: 'Ellipse',
  text: 'Text', note: 'Note', position: 'Position', anchoredvwap: 'AVWAP',
};
/** Compact label for the favourites bar in the tabs row (full name stays in the title). */
export const toolShortLabel = (t: string) => SHORT_LABELS[t] ?? toolLabel(t);

const TOOL_ICONS: Record<string, string> = {
  trendline: '╱', ray: '↗', extendedline: '⟷', hline: '─', hray: '→', vline: '│', crossline: '✛',
  fibretracement: '☰', fibextension: '☷', parallelchannel: '⫽', pitchfork: 'Ψ', box: '▭',
  ellipse: '◯', text: 'T', note: '🗒', position: '⇅', anchoredvwap: '⌁', arrow: '➤',
  brush: '✎', highlighter: '🖍', measure: '📏', ruler: '📐',
};
/** Icon for favourites bar (Boss 2026-12-24: icon enough, name in tooltip). */
export const toolIcon = (t: string) => TOOL_ICONS[t] ?? '✦';
