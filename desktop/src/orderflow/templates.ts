// Footprint templates (clean-room, ATAS-inspired): one-click preset cluster configurations.
// A preset is only a bundle of display settings the panel already has — cluster mode, analytics
// overlays, row/bar size. It never touches orders, alerts, risk or sound settings, and tweaking
// any covered setting afterwards makes the panel honestly read "Custom" (matchPreset -> null).
import type { FxSettings } from './analytics.ts';
import type { ClusterMode } from './footprint.ts';

export type PresetId = 'bidask' | 'delta' | 'volume' | 'imbalance' | 'profile';

export interface FootprintPreset {
  id: PresetId;
  label: string;
  /** one plain sentence for the tooltip: what this view is for */
  detail: string;
  cluster: ClusterMode;
  /** analytics overlay fields the preset owns (sound fields are deliberately not owned) */
  fx: Pick<FxSettings, 'stacked' | 'ratio' | 'count' | 'npoc' | 'unfinished' | 'walls' | 'absorption'>;
  view: { rowH: number; barW: number };
}

export const FOOTPRINT_PRESETS: FootprintPreset[] = [
  {
    id: 'bidask', label: 'Bid × Ask',
    detail: 'Classic cluster: bid × ask per row, POC/value area, stacked imbalances, walls and absorption hints.',
    cluster: 'bidask',
    fx: { stacked: true, ratio: 3, count: 3, npoc: 'both', unfinished: true, walls: true, absorption: true },
    view: { rowH: 14, barW: 110 },
  },
  {
    id: 'delta', label: 'Delta',
    detail: 'Net aggressor delta per row — who is pushing, and whether price follows. Bar POCs and absorption stay on.',
    cluster: 'delta',
    fx: { stacked: false, ratio: 3, count: 3, npoc: 'bar', unfinished: true, walls: false, absorption: true },
    view: { rowH: 14, barW: 92 },
  },
  {
    id: 'volume', label: 'Volume',
    detail: 'Total traded volume per row with POC/value area and liquidity walls — where business was done.',
    cluster: 'volume',
    fx: { stacked: false, ratio: 3, count: 3, npoc: 'both', unfinished: false, walls: true, absorption: false },
    view: { rowH: 12, barW: 84 },
  },
  {
    id: 'imbalance', label: 'Imbalance',
    detail: 'Bid × Ask tuned for diagonal imbalances: stacked zones from 2 rows at 300%, no POC/wall clutter.',
    cluster: 'bidask',
    fx: { stacked: true, ratio: 3, count: 2, npoc: 'none', unfinished: true, walls: false, absorption: true },
    view: { rowH: 16, barW: 120 },
  },
  {
    id: 'profile', label: 'Profile / POC',
    detail: 'Volume-profile bars per cluster with bar+day naked POCs — fair price and unfinished business.',
    cluster: 'profile',
    fx: { stacked: false, ratio: 3, count: 3, npoc: 'both', unfinished: true, walls: false, absorption: false },
    view: { rowH: 12, barW: 96 },
  },
];

export function presetById(id: string | null | undefined): FootprintPreset | null {
  return FOOTPRINT_PRESETS.find((p) => p.id === id) ?? null;
}

/** Apply a preset over current settings. Sound on/off, sound threshold and wall tuning are the
 *  user's own choices and survive every preset; nothing here can arm an alert or an order. */
export function applyPreset(preset: FootprintPreset, fx: FxSettings):
  { cluster: ClusterMode; fx: FxSettings; view: { rowH: number; barW: number } } {
  return { cluster: preset.cluster, fx: { ...fx, ...preset.fx }, view: { ...preset.view } };
}

/** The preset the current settings exactly match, or null ("Custom") after any covered tweak —
 *  cluster mode, analytics overlays AND row/bar size (zooming either reads Custom). */
export function matchPreset(cluster: ClusterMode, fx: FxSettings, view: { rowH: number; barW: number }): PresetId | null {
  for (const p of FOOTPRINT_PRESETS) {
    if (p.cluster !== cluster) continue;
    if (view.rowH !== p.view.rowH || view.barW !== p.view.barW) continue;
    const f = p.fx;
    if (fx.stacked === f.stacked && fx.ratio === f.ratio && fx.count === f.count && fx.npoc === f.npoc
      && fx.unfinished === f.unfinished && fx.walls === f.walls && fx.absorption === f.absorption) return p.id;
  }
  return null;
}
