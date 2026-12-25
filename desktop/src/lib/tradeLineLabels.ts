/** Stagger label vertical alignment when trade lines sit close (Boss 2026-12-24
 *  screenshot: "Sell 0.18" overlapped "0.18 -10.07 USD"). Pure + tested. */
export function labelAligns(prices: number[]): string[] {
  const out = prices.map(() => 'center');
  const idx = prices.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  for (let k = 1; k < idx.length; k++) {
    const [v, i] = idx[k]; const [pv, pi] = idx[k - 1];
    if (v > 0 && Math.abs(v - pv) / v < 0.002) {
      if (out[pi] === 'center') out[pi] = 'bottom';
      out[i] = out[pi] === 'bottom' ? 'top' : 'bottom';
    }
  }
  return out;
}

/** Phantom trade-line guard (Boss 2026-12-24: "Sell 0.18 / 0.18 -10.07 USD /
 *  0.18 +20.15 USD" on an account with NO position). Those are preparation
 *  lines captured into the persisted Vela/tab document and restored later;
 *  the live order/prep maps are empty after reload, so map-only cleanup
 *  never saw them. A trade line is real ONLY while its id is owned by the
 *  live sync maps (backed by a real position / active preparation). */
export const TRADE_LINE_MARKS = ['tt-order', 'tt-prep'] as const;

const LEGACY_TRADE_LABELS = [
  /^(Buy|Sell) \d+(?:\.\d+)?$/, // prep entry: "Sell 0.18"
  /^\d+(?:\.\d+)? [+-]\d+\.\d{2} USD$/, // prep SL/TP chip: "0.18 -10.07 USD"
  /^(SL|TP) \(drag\)$/,
  /^(Open position|Open SL|Open TP|Preparing)\b/,
];

interface DrawingLike {
  id?: unknown; type?: unknown;
  props?: { tt?: unknown } | null;
  text?: string | { value?: unknown } | null;
}

export function isTradeLineDrawing(d: unknown): boolean {
  if (!d || typeof d !== 'object') return false;
  const drawing = d as DrawingLike;
  if (TRADE_LINE_MARKS.includes(drawing.props?.tt as typeof TRADE_LINE_MARKS[number])) return true;
  // Legacy persisted lines may have lost props; their exact generated label
  // on an hline is reserved for trade lines (never a Boss drawing label).
  const label = typeof drawing.text === 'string' ? drawing.text : drawing.text?.value;
  return drawing.type === 'hline' && typeof label === 'string'
    && LEGACY_TRADE_LABELS.some((re) => re.test(label.trim()));
}

export function isPhantomTradeLine(d: unknown, ownedIds: ReadonlySet<string>): boolean {
  return isTradeLineDrawing(d) && !ownedIds.has((d as DrawingLike).id as string);
}

/** Strip trade lines from a captured workspace/tab document before saving,
 *  so preparation/open-position lines can never resurrect on restore.
 *  Pure: returns a filtered clone, original untouched. */
export function stripTradeLinesFromDoc<T>(doc: T): T {
  if (Array.isArray(doc)) {
    return doc.filter((x) => !isTradeLineDrawing(x)).map((x) => stripTradeLinesFromDoc(x)) as T;
  }
  if (doc && typeof doc === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(doc as Record<string, unknown>)) {
      out[k] = stripTradeLinesFromDoc(v);
    }
    return out as T;
  }
  return doc;
}
