// Literal tile.* syntax for Pine scripts, expanded before PineTS sees the source.
//
// PineTS has no tile namespace, so a script calling tile.table(...) used to fail with
// 'Undeclared identifier "tile"'. This preprocessor rewrites the two documented calls
// onto the existing plot channel the Tiles panel already reads (pineTilesModel):
//
//   tile.table("Levels", "ATR", ta.atr(14))
//     -> plot((ta.atr(14)), "tile:table:Levels:ATR", display=display.none)
//   tile.chart("Momentum", "MACD", macdLine)
//     -> plot((macdLine), "tile:chart:Momentum:MACD", display=display.none)
//   tile.table("ATR", ta.atr(14))            // tile title omitted: script title is used
//     -> plot((ta.atr(14)), "tile:table:ATR", display=display.none)
//   tile.table(title="Levels", name="ATR", value=ta.atr(14))   // named form
//
// display=display.none keeps the series off the chart itself (verified against the
// bundled PineTS: the plot still reaches the host plots record the Tiles panel reads).
// Tiles remain a snapshot of the last run, refreshed on re-run — not per-tick.
//
// Rules, deliberately narrow so nothing else in a script can be mangled:
// - title/name must be string literals without ':' or control characters (the plot
//   directive is colon-separated); anything else is a clear error before the run,
//   never a silent rewrite.
// - tile.* inside strings and // comments is left alone; a longer identifier ending
//   in tile (mytile.table, x.tile.table) is not ours and is left alone.
// - the value expression is copied verbatim (balanced parens, strings/comments
//   honoured, nested tile.* calls expanded recursively to a small depth).
// - any other tile.* member is left untouched, so PineTS reports it as before.

const MAX_DEPTH = 4;

interface TileCall { kind: 'table' | 'chart'; argsText: string; end: number }

/** Index just past the string literal starting at `i` (quote char), or source length. */
function skipString(src: string, i: number): number {
  const q = src[i]!;
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') j++;
    else if (src[j] === q) return j + 1;
    else if (src[j] === '\n') return j; // unterminated: PineTS will report it; stop here
  }
  return src.length;
}

/** Index just past a // comment starting at `i` (the newline itself is not consumed). */
function skipComment(src: string, i: number): number {
  const nl = src.indexOf('\n', i);
  return nl < 0 ? src.length : nl;
}

/**
 * If a tile.table( / tile.chart( call starts at `i`, return its raw argument text and
 * the index just past the closing paren. Null when it is not such a call, or the parens
 * never balance (left for PineTS to report).
 */
function matchTileCall(src: string, i: number): TileCall | null {
  const m = /^tile\.(table|chart)\s*\(/.exec(src.slice(i, i + 24));
  if (!m) return null;
  const open = i + m[0].length - 1;
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    const c = src[j]!;
    if (c === '"' || c === "'") { j = skipString(src, j) - 1; continue; }
    if (c === '/' && src[j + 1] === '/') { j = skipComment(src, j) - 1; continue; }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) {
      return { kind: m[1] as 'table' | 'chart', argsText: src.slice(open + 1, j), end: j + 1 };
    }
  }
  return null;
}

/** Split an argument list on top-level commas (parens/brackets/strings/comments honoured). */
function splitArgs(text: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let j = 0; j < text.length; j++) {
    const c = text[j]!;
    if (c === '"' || c === "'") { j = skipString(text, j) - 1; continue; }
    if (c === '/' && text[j + 1] === '/') { j = skipComment(text, j) - 1; continue; }
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth--;
    else if (c === ',' && depth === 0) { out.push(text.slice(start, j)); start = j + 1; }
  }
  out.push(text.slice(start));
  // Empty parts are kept (a trailing/double comma is a malformed call, caught by the
  // arity checks) — filtering them would silently reinterpret tile.table("A","B",)
  // as the two-argument short form with "B" as the value.
  return text.trim() === '' ? [] : out.map((a) => a.trim());
}

/** The literal value of a Pine string literal, or null when `text` is not exactly one. */
function stringLiteral(text: string): string | null {
  const t = text.trim();
  if ((t[0] !== '"' && t[0] !== "'") || skipString(t, 0) !== t.length) return null;
  // Minimal unescape: the escapes a title can plausibly carry. Unknown escapes keep
  // their character (Pine would reject some; a title is display text, not code).
  return t.slice(1, -1).replace(/\\(.)/g, (_m, c: string) =>
    c === 'n' ? '\n' : c === 't' ? '\t' : c === 'r' ? '\r' : c);
}

function tileTitle(text: string, what: string, kind: string): string {
  const v = stringLiteral(text);
  if (v === null) {
    throw new Error(`tile.${kind}: ${what} must be a string literal, e.g. tile.${kind}("Levels", "ATR", value)`);
  }
  const clean = v.trim();
  if (!clean || /[:\u0000-\u001f\u007f]/.test(clean)) {
    throw new Error(`tile.${kind}: ${what} must be non-empty and contain no ':' or control characters`);
  }
  return clean;
}

function expandCall(call: TileCall, depth: number): string {
  const positional: string[] = [];
  const named = new Map<string, string>();
  for (const arg of splitArgs(call.argsText)) {
    const nm = /^(title|name|value)\s*=(?!=)\s*/.exec(arg);
    if (nm) named.set(nm[1]!, arg.slice(nm[0].length).trim());
    else positional.push(arg);
  }
  // Named arguments fill their slots; positional ones fill the rest in order
  // (title, name, value) — or (name, value) when only two are given in total.
  const slots: Array<string | undefined> = [named.get('title'), named.get('name'), named.get('value')];
  const free = slots.map((s, i) => (s === undefined ? i : -1)).filter((i) => i >= 0);
  if (positional.length > free.length) {
    throw new Error(`tile.${call.kind}: expected tile.${call.kind}("Tile", "Name", value) or tile.${call.kind}("Name", value)`);
  }
  // Two positional args and no named title means the (name, value) short form.
  const shortForm = positional.length === 2 && !named.has('title') && !named.has('name') && !named.has('value');
  const order = shortForm ? [1, 2] : free;
  positional.forEach((p, k) => { slots[order[k]!] = p; });
  const [titleText, nameText, valueText] = slots;
  if (nameText === undefined || valueText === undefined || valueText === '') {
    throw new Error(`tile.${call.kind}: expected tile.${call.kind}("Tile", "Name", value) or tile.${call.kind}("Name", value)`);
  }
  const name = tileTitle(nameText, 'name', call.kind);
  const title = titleText === undefined ? null : tileTitle(titleText, 'title', call.kind);
  const directive = title === null ? `tile:${call.kind}:${name}` : `tile:${call.kind}:${title}:${name}`;
  const value = expandTileCalls(valueText, depth + 1).source;
  return `plot((${value}), ${JSON.stringify(directive)}, display=display.none)`;
}

/**
 * Expand every tile.table(...) / tile.chart(...) call in Pine source onto the plot
 * channel. Returns the rewritten source and how many calls were expanded (0 = the
 * source is returned unchanged, byte for byte). Throws a plain-language Error for a
 * malformed tile call, before anything runs.
 */
export function expandTileCalls(source: string, depth = 0): { source: string; expanded: number } {
  if (depth > MAX_DEPTH) throw new Error('tile.* calls nested too deeply');
  if (!source.includes('tile.')) return { source, expanded: 0 };
  let out = '';
  let expanded = 0;
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (c === '"' || c === "'") {
      const end = skipString(source, i);
      out += source.slice(i, end); i = end; continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      const end = skipComment(source, i);
      out += source.slice(i, end); i = end; continue;
    }
    // Word boundary: not preceded by an identifier character or a dot, so
    // mytile.table(...) and x.tile.table(...) are someone else's code.
    if (c === 't' && !/[A-Za-z0-9_.]/.test(source[i - 1] ?? '')) {
      const call = matchTileCall(source, i);
      if (call) {
        out += expandCall(call, depth);
        expanded++;
        i = call.end;
        continue;
      }
    }
    out += c;
    i++;
  }
  return expanded ? { source: out, expanded } : { source, expanded: 0 };
}
