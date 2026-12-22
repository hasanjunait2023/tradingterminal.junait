// A native indicator as plain data + a pure compute function. register.ts turns each spec into a
// Vela registerNativeIndicator descriptor; tests call `compute` directly.
import type { Bar, Num } from './math.ts';

export type PlotKind = 'line' | 'histogram' | 'area' | 'step' | 'circles' | 'columns' | 'cross';
export interface Plot {
  title: string;
  values: Num[];
  color: string;
  kind?: PlotKind;
  width?: number;
  /** per-bar color override */
  colors?: Array<string | null>;
  dashed?: boolean;
}
export interface Level { price: number; title?: string; color?: string; style?: 'solid' | 'dashed' | 'dotted' }
export interface Marker { index: number; position: 'aboveBar' | 'belowBar' | 'inBar'; shape: string; color: string; text?: string }
export interface Seg { x1: number; y1: number; x2: number; y2: number; color: string; width?: number; style?: 'solid' | 'dashed' | 'dotted'; extend?: 'none' | 'left' | 'right' | 'both' }
export interface Box { left: number; right: number; top: number; bottom: number; bg: string; border?: string; text?: string }
export interface Label { index: number; price: number; text: string; color: string; textColor?: string; style?: 'label_up' | 'label_down' | 'label_left' | 'label_right' | 'none' }
export interface Table { position: 'top_right' | 'bottom_right' | 'top_left' | 'bottom_left' | 'middle_right'; rows: string[][]; colors?: Array<Array<string | null>> }
export interface Bg { from: number; to: number; color: string } // times (ms)

/** Everything an indicator can paint. Bar indexes (`index`, `x1`, `left`) refer to the input bars. */
export interface Output {
  plots?: Plot[];
  levels?: Level[];
  markers?: Marker[];
  segs?: Seg[];
  boxes?: Box[];
  labels?: Label[];
  table?: Table;
  /** several tables at once (e.g. strength board + mini panel) */
  tables?: Table[];
  backgrounds?: Bg[];
  /** candles painted over the price pane, one per input bar, with an optional per-bar color */
  candles?: { colors: Array<string | null> };
  /** fill between two plots, by plot index */
  fills?: Array<{ a: number; b: number; color: string }>;
}

export type InputVal = number | string | boolean;
export interface InputDef {
  key: string;
  title: string;
  type: 'int' | 'float' | 'bool' | 'string' | 'source' | 'color' | 'symbol';
  defval: InputVal;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
}

export interface ExtraSeries { symbol: string; timeframe: string }
export interface ComputeEnv {
  /** other series the spec asked for (see `series`), keyed `${symbol}|${timeframe}` */
  series: Record<string, Bar[]>;
  /** visible bar index range, for viewport-aware indicators */
  visible?: { from: number; to: number };
  timeframe: string;
  /** chart symbol, when the host provides it (crypto vs FX/gold labelling) */
  symbol?: string;
}

export interface Spec {
  type: string;
  title: string;
  short?: string;
  overlay: boolean;
  inputs: InputDef[];
  multi?: boolean;
  viewport?: boolean;
  /** extra symbols/timeframes to fetch before compute */
  series?: (inputs: Record<string, InputVal>, chart: { symbol: string; timeframe: string }) => ExtraSeries[];
  /** re-fetch the extra series this often (ms), so higher-timeframe panels stay current */
  refreshMs?: number;
  compute: (bars: readonly Bar[], inputs: Record<string, InputVal>, env: ComputeEnv) => Output;
}

export const num = (v: InputVal | undefined, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v ?? d) || d);
export const str = (v: InputVal | undefined, d: string) => (v == null || v === '' ? d : String(v));
export const bool = (v: InputVal | undefined, d: boolean) => (typeof v === 'boolean' ? v : v == null ? d : v === 'true');
export const defaults = (s: Spec) => Object.fromEntries(s.inputs.map((i) => [i.key, i.defval])) as Record<string, InputVal>;

export const C = {
  blue: '#2962ff', orange: '#ff9800', red: '#f23645', green: '#089981', purple: '#9c27b0', teal: '#00bcd4',
  yellow: '#ffeb3b', gray: '#787b86', white: '#d1d4dc', pink: '#e91e63', lime: '#8bc34a',
};
