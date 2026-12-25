// Shared price scale for the order-flow views (ATAS-style): heatmap, footprint,
// TPO, VP-heat, volume-profile columns, price axis and DOM ladder in the Order
// flow panel all draw from ONE scale object per frame, and the Multi-venue panel
// adopts the same centre/row height when it shows the same symbol at the same
// cluster step — so a price row lines up across views instead of each view
// drifting on its own centre. Pure logic, no React state: panels keep the scale
// in refs and redraw on canvas/raf only.
//
// Sync is deliberately conservative: a different symbol (e.g. the GC futures
// proxy vs a crypto venue symbol) or a different cluster step cannot row-align,
// so it never adopts. Nothing here places orders or arms alerts.

export const ROWH_MIN = 3;
export const ROWH_MAX = 48;

export const clampRowH = (rowH: number) =>
  Number.isFinite(rowH) ? Math.min(ROWH_MAX, Math.max(ROWH_MIN, rowH)) : 14;

/** Low edge of the price row containing `price` (same maths as OrderFlowModel.rowOf). */
export function rowOfPrice(price: number, step: number): number {
  return Math.round(Math.floor(price / step + 1e-9) * step * 1e10) / 1e10;
}

/** Centre snapped to the middle of its row, so row boundaries are congruent
 *  (mod step) across every view that shares the centre. */
export function snapCenter(price: number, step: number): number {
  return rowOfPrice(price, step) + step / 2;
}

export interface PriceScale {
  mainH: number;
  rowH: number;
  step: number;
  center: number;
  rowsHalf: number;
  nRows: number;
  /** Low edge of the top visible row. */
  topRow: number;
  /** Visible price range covered by the rows: [bottom, top] row edges. */
  visibleBottom: number;
  visibleTop: number;
  rowPrice: (i: number) => number; // i=0 is the top row
  yOf: (price: number) => number;
  rowY: (rowLow: number) => number; // top edge y of the row whose low edge is rowLow
  priceAtY: (y: number) => number; // low edge of the row under pixel y
}

export function makePriceScale(mainH: number, rowH: number, step: number, center: number): PriceScale {
  const rowsHalf = Math.ceil(mainH / 2 / rowH) + 1;
  const nRows = rowsHalf * 2 + 1;
  const topRow = rowOfPrice(center + rowsHalf * step, step);
  const yOf = (p: number) => mainH / 2 - ((p - center) / step) * rowH;
  return {
    mainH, rowH, step, center, rowsHalf, nRows, topRow,
    visibleTop: topRow + step,
    visibleBottom: topRow - (nRows - 1) * step,
    rowPrice: (i) => Math.round((topRow - i * step) * 1e10) / 1e10,
    yOf,
    rowY: (p) => yOf(p + step),
    priceAtY: (y) => rowOfPrice(center + ((mainH / 2 - y) / rowH) * step, step),
  };
}

export interface SharedScaleState {
  symbol: string;
  step: number;
  rowH: number;
  center: number; // NaN = reset to follow-the-last-price
  follow: boolean;
  version: number;
  origin: string;
}

const sameNum = (a: number, b: number) => a === b || (Number.isNaN(a) && Number.isNaN(b));
const sameStep = (a: number, b: number) => a > 0 && b > 0 && Math.abs(a - b) <= Math.max(a, b) * 1e-9;

/** One shared scale for every order-flow view in this window. Panels publish
 *  when their own centre/row height changes and adopt a newer publish only for
 *  the same symbol at the same step. Listeners only mark a canvas dirty. */
export class SharedPriceScale {
  private state: SharedScaleState | null = null;
  private listeners = new Set<() => void>();

  current(): SharedScaleState | null { return this.state; }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Returns the resulting version. A no-change publish bumps nothing and
   *  notifies nobody, so two panels can never echo each other forever. */
  publish(next: Omit<SharedScaleState, 'version'>): number {
    if (!next.symbol || !(next.step > 0)) return this.state?.version ?? 0;
    const rowH = clampRowH(next.rowH);
    const cur = this.state;
    if (cur && cur.symbol === next.symbol && sameStep(cur.step, next.step)
      && cur.rowH === rowH && sameNum(cur.center, next.center) && cur.follow === next.follow) {
      return cur.version;
    }
    this.state = { ...next, rowH, version: (cur?.version ?? 0) + 1 };
    for (const fn of [...this.listeners]) fn();
    return this.state.version;
  }

  /** The shared state if this view should adopt it: newer than what it applied,
   *  same symbol, same cluster step. Otherwise null (keep its own scale). */
  adoptable(symbol: string, step: number, appliedVersion: number): SharedScaleState | null {
    const s = this.state;
    if (!s || s.version <= appliedVersion) return null;
    if (!symbol || s.symbol !== symbol || !sameStep(s.step, step)) return null;
    return s;
  }
}

export const sharedPriceScale = new SharedPriceScale();

/** The slice of a panel's view ref that participates in scale sync. */
export interface ScaleView {
  rowH: number;
  center: number;
  follow: boolean;
  scaleVer: number; // last shared version applied/published by this view
  scaleKey: string; // last symbol|step|rowH|center|follow this view settled on
  scaleSymbol: string; // symbol the view's centre belongs to ('' until first sync);
  // stays on the OLD symbol while a symbol switch awaits the panel's centre
  // reset, so repeated syncs keep blocking the stale centre (see below)
}

const scaleKeyOf = (symbol: string, step: number, v: ScaleView) =>
  `${symbol}|${step}|${v.rowH}|${v.center}|${v.follow}`;

/** Per-frame sync for one view: adopt a newer compatible shared scale, else
 *  publish this view's scale if it changed since it last settled. Returns true
 *  when the view adopted (its centre/row height were replaced). */
export function syncScaleView(view: ScaleView, store: SharedPriceScale, symbol: string, step: number, origin: string): boolean {
  const shared = store.adoptable(symbol, step, view.scaleVer);
  if (shared) {
    view.scaleSymbol = symbol;
    view.rowH = clampRowH(shared.rowH);
    view.center = shared.center;
    view.follow = shared.follow;
    view.scaleVer = shared.version;
    view.scaleKey = scaleKeyOf(symbol, step, view);
    return true;
  }
  if (symbol && step > 0) {
    if (view.scaleSymbol && view.scaleSymbol !== symbol && Number.isFinite(view.center)) {
      // Symbol changed but the panel has not reset yet: this finite centre
      // (and the step beside it) still belongs to the old instrument — never
      // publish it under the new symbol. Do NOT advance scaleSymbol here:
      // panels sync twice per frame (before/after the follow re-centre), so
      // advancing on the first call would let the second call publish the
      // stale centre/step under the new symbol. scaleSymbol stays on the
      // centre's owner until a NaN (reset) centre is seen; only then does
      // the view adopt the new symbol below. Flipping back to the old
      // symbol meanwhile is safe — the centre genuinely belongs to it.
      view.scaleKey = '';
      return false;
    }
    view.scaleSymbol = symbol;
    const key = scaleKeyOf(symbol, step, view);
    if (key !== view.scaleKey) {
      view.scaleVer = store.publish({ symbol, step, rowH: view.rowH, center: view.center, follow: view.follow, origin });
      view.scaleKey = key;
    }
  }
  return false;
}
