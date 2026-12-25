// Order flow panel: depth heatmap with trade bubbles, footprint (bid x ask) bars, DOM ladder,
// session volume at price and cumulative delta. One canvas, redrawn on animation frames only when
// something changed, so it stays smooth with a fast stream.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, onEvent, watchOrderFlow } from '../lib/api';
import { toast, useApp } from '../lib/store';
import { bannerText, loadMappings, resolveFollow, type OfMapping } from './symbolMap';
import { MappingTable } from './MappingTable';
import { OrderFlowModel, TPO_LETTERS, decimalsFor, fmtQty, heatPalette, percentile, preloadBadgeLabel, tpoProfiles, type FpBar } from './model';
import { CLUSTER_MODES, barDerived, deltaPct, parseClusterMode, sourceLabel, unfinishedEdges, type ClusterMode } from './footprint';
import { FX_DEFAULT, drawFootprintOverlay, drawWalls, type FxSettings } from './analytics';
import { FlowTools, useFx } from './FlowTools';
import { DIM_LEVELS, SMOOTH_SIGMAS, classifyBook, depthSeriesWindow, dimmedLut, heatCellAt, heatHoverLines, heatRuns, heatScale, legendLabel, legendStops, newHeatScratch, parseDim, parseSmoothSigma, rasterizeHeat, rulerLabel, visibleRange, type BookInfo, type HeatRaster, type HeatScratch, type RulerPoint } from './bookmap';
import { FOOTPRINT_PRESETS, applyPreset, matchPreset, presetById } from './templates';
import { flowStaleness, heatCacheKey, heatScaleKey } from './heatStaleModel';
import { ReplayBar } from './ReplayBar';
import { clampRowH, makePriceScale, sharedPriceScale, snapCenter, syncScaleView } from './priceScale';
import { StaleNote, connectionLimitNotice, loadError } from '../panels/PanelState';
import { parseTapeSettings, tapeLabel, type TapeEntry, type TapeSettings } from './smartTape';
import {
  PROFILE_SCOPES, parseProfileScope, profileFromBars, profileFromMap, sessionSeparatorBars,
  sessionWindow, type ProfileScope, type VolumeProfile,
} from './atasLayout';
import { ATAS_MAP, CVD_ANCHORS, cvdFromBars, parseCvdAnchor, type CvdAnchor } from './atasCalibration';
import {
  VP_HEAT_MAX_COLS, parseOfMode, rasterizeVpHeat, vpBadge, vpHeatCellAt, vpHeatGrid, vpHeatHoverLines, vpLegendLabel,
  type OfMode, type VpHeatGrid, type VpHeatRaster,
} from './vpHeat';

type Mode = OfMode;
const TFS: [string, number][] = [['5s', 5000], ['15s', 15000], ['30s', 30000], ['1m', 60000], ['5m', 300000], ['15m', 900000]];
const AXIS_W = 66, DOM_W = 210, TAPE_W = 248, CVD_H = 54, DELTA_H = 42, STATS_H = 48, DEPTH_H = 46, RIGHT_PAD = 36, PROF_W = 88;
const LUT = heatPalette();
// Dimmed palettes cached per known dim level (at most DIM_LEVELS.length entries): a dim
// change re-rasters once from the cached LUT, never allocates per frame.
const DIM_LUTS = new Map<number, Uint8ClampedArray>();
const lutForDim = (dim: number): Uint8ClampedArray => {
  let lut = DIM_LUTS.get(dim);
  if (!lut) { lut = dimmedLut(LUT, dim); if (DIM_LUTS.size < 8) DIM_LUTS.set(dim, lut); }
  return lut;
};
// Legend stops cached per dim level too: draw runs per frame, so no string/array churn there.
const LEGEND_STOPS = new Map<number, string[]>();
const stopsForDim = (dim: number): string[] => {
  let stops = LEGEND_STOPS.get(dim);
  if (!stops) { stops = legendStops(LUT, dim, 8); if (LEGEND_STOPS.size < 8) LEGEND_STOPS.set(dim, stops); }
  return stops;
};
// Font generation: a width measured before the UI font finished loading is stale
// once it swaps in (legend/badge background sized for the fallback font). Bump on
// every font-load completion so cached widths re-measure once, then cache again.
let fontGen = 0;
if (typeof document !== 'undefined' && document.fonts?.addEventListener) {
  document.fonts.addEventListener('loadingdone', () => { fontGen++; });
}
// Legend caption + measured width cached per (font, scale, dim): draw runs per frame, and
// measureText + string building there is pure churn while no input changed.
const LEGEND_LABELS = new Map<string, { label: string; width: number }>();
const legendFor = (ctx: CanvasRenderingContext2D, scale: number, dim: number) => {
  const key = `${fontGen}|${ctx.font}|${scale}|${dim}`;
  let hit = LEGEND_LABELS.get(key);
  if (!hit) {
    const label = legendLabel(scale, dim);
    hit = { label, width: ctx.measureText(label).width };
    if (LEGEND_LABELS.size >= 16) LEGEND_LABELS.clear();
    LEGEND_LABELS.set(key, hit);
  }
  return hit;
};
// Same cache for the VP-heat legend (was rebuilt + measured every frame).
const VP_LEGEND_LABELS = new Map<string, { label: string; width: number }>();
const vpLegendFor = (ctx: CanvasRenderingContext2D, scale: number, merged: number) => {
  const key = `${fontGen}|${ctx.font}|${scale}|${merged}`;
  let hit = VP_LEGEND_LABELS.get(key);
  if (!hit) {
    const label = vpLegendLabel(scale, merged);
    hit = { label, width: ctx.measureText(label).width };
    if (VP_LEGEND_LABELS.size >= 16) VP_LEGEND_LABELS.clear();
    VP_LEGEND_LABELS.set(key, hit);
  }
  return hit;
};
// Badge width cached per (font, label): measured every frame before, for a
// label that only changes with source/symbol/mode.
const BADGE_WIDTHS = new Map<string, number>();
const badgeWidthFor = (ctx: CanvasRenderingContext2D, label: string) => {
  const key = `${fontGen}|${ctx.font}|${label}`;
  let w = BADGE_WIDTHS.get(key);
  if (w == null) {
    w = ctx.measureText(label).width;
    if (BADGE_WIDTHS.size >= 16) BADGE_WIDTHS.clear();
    BADGE_WIDTHS.set(key, w);
  }
  return w;
};
const C = { bg: '#151619', grid: '#1f2125', text: '#e3e5e9', muted: '#7f838c', buy: '#26a69a', sell: '#ef5350', poc: '#f0c040', last: '#3d8bfd' };

interface View { rowH: number; center: number; follow: boolean; msPerPx: number; timeOff: number; barW: number; barOff: number; vpCols: number; scaleVer: number; scaleKey: string; scaleSymbol: string }

export function OrderFlowPanel() {
  const [source, setSource] = useState(() => localStorage.getItem('tt.of.src') || 'binance-futures');
  const [symbol, setSymbol] = useState(() => localStorage.getItem('tt.of.sym') || 'BTCUSDT');
  const [symInput, setSymInput] = useState(symbol);
  const [tf, setTf] = useState(() => Number(localStorage.getItem('tt.of.tf')) || 60000);
  const [step, setStep] = useState(() => localStorage.getItem('tt.of.step') || 'auto');
  const [mode, setMode] = useState<Mode>(() => parseOfMode(localStorage.getItem('tt.of.mode'))); // default heatmap; VP heat is opt-in
  const [showDom, setShowDom] = useState(true);
  const [profileScope, setProfileScope] = useState<ProfileScope>(() => parseProfileScope(localStorage.getItem('tt.of.profile')));
  const [cvdAnchor, setCvdAnchor] = useState<CvdAnchor>(() => parseCvdAnchor(localStorage.getItem('tt.of.cvd')));
  const [showAtasMap, setShowAtasMap] = useState(false);
  const [showDepth, setShowDepth] = useState(() => localStorage.getItem('tt.of.depth') !== '0');
  const [showTape, setShowTape] = useState(() => localStorage.getItem('tt.of.tape.on') !== '0');
  const [tapeCfg, setTapeCfg] = useState<TapeSettings>(() => parseTapeSettings(localStorage.getItem('tt.of.tape')));
  const [tapePaused, setTapePaused] = useState(false);
  const [sources, setSources] = useState<{ id: string; label: string }[]>([]);
  const [status, setStatus] = useState('');
  const [srcErr, setSrcErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [streamKey, setStreamKey] = useState('');
  const [fx, setFx] = useFx();
  const [cluster, setCluster] = useState<ClusterMode>(() => parseClusterMode(localStorage.getItem('tt.of.cluster')));
  // Heatmap display aids (both off by default): Gaussian smoothing is display-only (hover reads
  // the exact cell), the ruler only measures. Neither can place an order or arm an alert.
  const [smoothSigma, setSmoothSigma] = useState(() => parseSmoothSigma(localStorage.getItem('tt.of.smooth')));
  // Background dimming (off by default): one value feeds raster palette + cache key, hover
  // label and legend, so a change re-rasters once and all three stay in sync. Display only.
  const [dim, setDim] = useState(() => parseDim(localStorage.getItem('tt.of.dim')));
  const [rulerOn, setRulerOn] = useState(false);
  // UX-04: follow the chart symbol by default (XAUUSD -> GC futures proxy, bannered as a proxy).
  // Manual source/symbol above are kept for when Follow is off; replay overrides follow while it runs.
  const [follow, setFollow] = useState(() => localStorage.getItem('tt.of.follow') !== '0');
  const [mappings, setMappings] = useState<OfMapping[]>(() => loadMappings(localStorage.getItem('tt.of.map')));
  const [showMap, setShowMap] = useState(false);
  const chartSymbol = useApp((st) => st.activeSymbol);
  const resolution = resolveFollow(chartSymbol, mappings);
  const following = follow && source !== 'replay';
  const eff = following
    ? (resolution.kind === 'mapped' ? { source: resolution.mapping.source, symbol: resolution.mapping.symbol } : null)
    : { source, symbol };
  const effSource = eff?.source ?? '', effSymbol = eff?.symbol ?? '';
  // Book kind is labelled in EVERY mode (follow or manual): real crypto venue book vs
  // FX/gold futures proxy vs sim/replay. A proxy must never read as the broker instrument.
  const book: BookInfo | null = effSource && effSymbol ? classifyBook(effSource, effSymbol, {
    chart: following && resolution.kind === 'mapped' ? resolution.chart : undefined,
    proxy: following && resolution.kind === 'mapped' ? resolution.mapping.proxy : undefined,
    note: following && resolution.kind === 'mapped' ? resolution.mapping.note : undefined,
  }) : null;
  const saveMappings = (rows: OfMapping[] | null) => {
    if (rows === null) { localStorage.removeItem('tt.of.map'); setMappings(loadMappings(null)); }
    else { localStorage.setItem('tt.of.map', JSON.stringify(rows)); setMappings(rows); }
  };
  const pickManual = (src: string, sym: string) => { setFollow(false); setSource(src); setSymbol(sym); setSymInput(sym); };
  const applyTemplate = (id: string) => {
    const preset = presetById(id);
    if (!preset) return;
    const next = applyPreset(preset, fx);
    setCluster(next.cluster); setFx(next.fx);
    view.current.rowH = next.view.rowH; view.current.barW = next.view.barW;
    ui.current.dirty = true;
  };

  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const preloadBadge = useRef<HTMLSpanElement>(null); // text synced from the RAF loop, never React state per column
  const model = useRef(new OrderFlowModel());
  const view = useRef<View>({ rowH: 14, center: NaN, follow: true, msPerPx: 250, timeOff: 0, barW: 110, barOff: 0, vpCols: 160, scaleVer: 0, scaleKey: '', scaleSymbol: '' });
  const tapeProxyFor = following && resolution.kind === 'mapped' && resolution.mapping.proxy ? resolution.chart : null;
  const tapeHead = tapeLabel(effSource || source, effSymbol || symbol, tapeProxyFor);
  const ui = useRef({
    mode, showDom, showDepth, book, showTape, tapeHead, profileScope, cvdAnchor, dirty: true,
    hover: null as null | { x: number; y: number }, fx, cluster,
    tapeFrozen: null as TapeEntry[] | null,
    smoothSigma, rulerOn, dim, symbol: effSymbol,
    // ruler endpoints + last drawn geometry live in refs: mouse-move never touches React state
    ruler: null as null | { a: RulerPoint; b: RulerPoint; dragging: boolean },
    geom: null as null | { mainW: number; mainH: number; center: number; rowH: number; step: number; now: number; msPerPx: number; profL?: number },
  });
  ui.current.mode = mode; ui.current.showDom = showDom; ui.current.showDepth = showDepth; ui.current.book = book;
  ui.current.showTape = showTape; ui.current.tapeHead = tapeHead; ui.current.profileScope = profileScope; ui.current.cvdAnchor = cvdAnchor;
  ui.current.fx = fx; ui.current.cluster = cluster; ui.current.dirty = true;
  ui.current.smoothSigma = smoothSigma; ui.current.rulerOn = rulerOn; ui.current.dim = dim; ui.current.symbol = effSymbol;
  if (!rulerOn) ui.current.ruler = null;
  model.current.tape.settings = tapeCfg;
  const toggleTapePause = () => {
    if (tapePaused) { ui.current.tapeFrozen = null; setTapePaused(false); }
    else { ui.current.tapeFrozen = model.current.tape.visible(200); setTapePaused(true); }
    ui.current.dirty = true;
  };
  const markDirty = useCallback(() => { ui.current.dirty = true; }, []);
  const openReplay = (sid: string) => {
    if (source !== 'replay') localStorage.setItem('tt.of.prev', JSON.stringify({ source, symbol }));
    setSource('replay'); setSymbol(sid); setSymInput(sid);
  };
  const exitReplay = () => {
    let prev = { source: 'binance-futures', symbol: 'BTCUSDT' };
    try { prev = { ...prev, ...JSON.parse(localStorage.getItem('tt.of.prev') || '{}') }; } catch { /* keep the default */ }
    setSource(prev.source === 'replay' ? 'binance-futures' : prev.source); setSymbol(prev.symbol); setSymInput(prev.symbol);
  };

  useEffect(() => {
    localStorage.setItem('tt.of.src', source); localStorage.setItem('tt.of.sym', symbol);
    localStorage.setItem('tt.of.tf', String(tf)); localStorage.setItem('tt.of.step', step); localStorage.setItem('tt.of.mode', mode);
    localStorage.setItem('tt.of.follow', follow ? '1' : '0'); localStorage.setItem('tt.of.cluster', cluster);
    localStorage.setItem('tt.of.depth', showDepth ? '1' : '0');
    localStorage.setItem('tt.of.tape.on', showTape ? '1' : '0');
    localStorage.setItem('tt.of.tape', JSON.stringify(tapeCfg));
    localStorage.setItem('tt.of.smooth', String(smoothSigma));
    localStorage.setItem('tt.of.dim', String(dim));
    localStorage.setItem('tt.of.profile', profileScope);
    localStorage.setItem('tt.of.cvd', cvdAnchor);
  }, [source, symbol, tf, step, mode, follow, cluster, showDepth, showTape, tapeCfg, smoothSigma, dim, profileScope, cvdAnchor]);

  useEffect(() => { api('/orderflow/sources').then((s) => { setSources(s); setSrcErr(''); })
    .catch((e) => setSrcErr(connectionLimitNotice(e) ?? loadError('Order-flow sources', e))); }, []);

  // Open (or join) the stream and keep it watched while this panel shows it.
  useEffect(() => {
    let key = '';
    let cancelled = false;
    if (!effSource || !effSymbol) { // following an unmapped chart symbol: explain, never show stale/BTC flow
      model.current = new OrderFlowModel(); ui.current.dirty = true;
      setBusy(false); setStatus('unmapped'); setStreamKey('');
      return;
    }
    setBusy(true);
    setStatus('connecting');
    const stepNum = step === 'auto' ? null : Number(step);
    api('/orderflow/open', { json: { source: effSource, symbol: effSymbol, bar_ms: tf, step: stepNum && stepNum > 0 ? stepNum : null } })
      .then((st) => {
        if (cancelled) return;
        model.current.load(st);
        key = st.key;
        setStreamKey(st.key);
        watchOrderFlow(key, true);
        view.current.center = NaN; view.current.follow = true;
        view.current.msPerPx = Math.max(50, (st.heat_every_ms || 500) / 2);
        setStatus(st.status);
      })
      .catch((e) => { if (!cancelled) { setStatus('error'); toast(connectionLimitNotice(e) ?? `Order flow: ${(e as Error).message}`, 'bad'); } })
      .finally(() => { if (!cancelled) setBusy(false); });
    const off = onEvent((e) => {
      if (e.type === 'of' && model.current.apply(e)) {
        ui.current.dirty = true;
        if (e.status) setStatus(e.status);
      } else if (e.type === 'engine_connected' && key) {
        // engine restarted: the stream is gone there, reopen it; a failed
        // reopen must not leave a frozen heatmap reading as live
        setStatus('reconnecting');
        api('/orderflow/open', { json: { source: effSource, symbol: effSymbol, bar_ms: tf, step: stepNum } })
          .then((st) => { model.current.load(st); setStatus(st.status || 'live'); })
          .catch((e) => { setStatus('error'); toast(connectionLimitNotice(e) ?? `Order flow stream could not be reopened after the engine restart: ${(e as Error).message}. The heatmap is frozen, not live.`, 'bad'); });
      }
    });
    return () => { cancelled = true; off(); if (key) watchOrderFlow(key, false); setStreamKey(''); };
  }, [effSource, effSymbol, tf, step]);

  // Render loop.
  useEffect(() => {
    const cv = canvas.current!, hostEl = host.current!;
    const ctx = cv.getContext('2d')!;
    const off = document.createElement('canvas');
    const offCtx = off.getContext('2d')!;
    const heatCache: HeatCache = { key: '', raster: null, img: null, scale: 1, scaleAt: '', scratch: newHeatScratch(), smoothed: false, stride: 1, profKey: '', profSession: null, profVisible: null, profLabel: '', vpKey: '', vpGrid: null, vpRaster: null, vpImg: null, offOwner: '' };
    let raf = 0, lastDraw = 0, w = 0, h = 0, dpr = 1, staleLabel = '', preloadLeft = -1;
    const resize = () => {
      const r = hostEl.getBoundingClientRect();
      dpr = window.devicePixelRatio || 1;
      w = Math.max(0, Math.floor(r.width)); h = Math.max(0, Math.floor(r.height));
      cv.width = w * dpr; cv.height = h * dpr; cv.style.width = `${w}px`; cv.style.height = `${h}px`;
      ui.current.dirty = true;
    };
    const ro = new ResizeObserver(resize);
    ro.observe(hostEl);
    resize();
    const offScale = sharedPriceScale.subscribe(() => { ui.current.dirty = true; });
    const loop = (ts: number) => {
      raf = requestAnimationFrame(loop);
      if (w < 50 || h < 50) return;
      const live = (ui.current.mode === 'heatmap' && ts - lastDraw > 100) // time axis moves on its own
        || (ui.current.showTape && !ui.current.tapeFrozen && ts - lastDraw > 250); // tape speed decays
      // Silent-stall label: cheap age arithmetic per frame (no React state); a stale
      // flip — or its age ticking each second, or recovery on the next good push —
      // forces one redraw even in footprint mode, where nothing else moves when data stops.
      const stale = staleOf(model.current);
      if (stale.label !== staleLabel && (stale.stale !== (staleLabel !== '') || ts - lastDraw > 1000)) {
        staleLabel = stale.label; ui.current.dirty = true;
      }
      // Preload badge: remaining preloaded columns, synced straight to the span
      // when the count moves (a column ageing out), no React state per column.
      // Clears itself once the prime has fully aged out of the heat window.
      const left = model.current.preloadColsLeft;
      if (left !== preloadLeft) {
        preloadLeft = left;
        const el = preloadBadge.current, label = preloadBadgeLabel(left, model.current.preload);
        if (el) { el.textContent = label ?? ''; el.style.display = label ? '' : 'none'; }
      }
      if (!ui.current.dirty && !live) return;
      ui.current.dirty = false; lastDraw = ts;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw(ctx, off, offCtx, heatCache, w, h, model.current, view.current, ui.current.mode, ui.current.showDom, ui.current.showDepth, ui.current.book, ui.current.hover, ui.current.fx, ui.current.cluster, ui.current.showTape, ui.current.tapeHead, ui.current.tapeFrozen, ui.current, ui.current.profileScope, ui.current.cvdAnchor);
    };
    raf = requestAnimationFrame(loop);

    // Interaction: wheel zooms price rows, shift+wheel zooms time, drag pans, double-click follows again.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = view.current, f = e.deltaY > 0 ? 1 / 1.12 : 1.12;
      if (e.shiftKey || e.ctrlKey) {
        if (ui.current.mode === 'heatmap') v.msPerPx = Math.min(60000, Math.max(20, v.msPerPx / f));
        else if (ui.current.mode === 'footprint') v.barW = Math.min(260, Math.max(24, v.barW * f));
        else if (ui.current.mode === 'vpheat') v.vpCols = Math.min(VP_HEAT_MAX_COLS, Math.max(12, Math.round(v.vpCols / f)));
      } else v.rowH = clampRowH(v.rowH * f);
      ui.current.dirty = true;
    };
    let drag: null | { x: number; y: number; center: number; timeOff: number; barOff: number } = null;
    const pointAt = (e: MouseEvent): RulerPoint | null => {
      const g = ui.current.geom;
      if (!g) return null;
      const r = cv.getBoundingClientRect();
      const x = e.clientX - r.left - (g.profL ?? 0), y = e.clientY - r.top;
      if (x < 0 || x >= g.mainW || y < 0 || y >= g.mainH) return null;
      return {
        t: g.now - (g.mainW - RIGHT_PAD - x) * g.msPerPx,
        price: model.current.rowOf(g.center + ((g.mainH / 2 - y) / g.rowH) * g.step),
      };
    };
    const onDown = (e: MouseEvent) => {
      if (ui.current.rulerOn && ui.current.mode === 'heatmap') {
        const pt = pointAt(e);
        if (pt) { ui.current.ruler = { a: pt, b: pt, dragging: true }; ui.current.dirty = true; return; }
      }
      const v = view.current; drag = { x: e.clientX, y: e.clientY, center: v.center, timeOff: v.timeOff, barOff: v.barOff };
    };
    const onMove = (e: MouseEvent) => {
      const r = cv.getBoundingClientRect();
      ui.current.hover = { x: e.clientX - r.left, y: e.clientY - r.top };
      if (ui.current.ruler?.dragging) {
        const pt = pointAt(e);
        if (pt) ui.current.ruler.b = pt;
      } else if (drag) {
        const v = view.current, m = model.current;
        const dy = e.clientY - drag.y, dx = e.clientX - drag.x;
        if (Math.abs(dy) > 3) { v.follow = false; v.center = drag.center + (dy / v.rowH) * m.step; }
        if (ui.current.mode === 'heatmap') v.timeOff = Math.max(0, drag.timeOff + dx * v.msPerPx);
        else v.barOff = Math.max(0, drag.barOff + dx / v.barW);
      }
      ui.current.dirty = true;
    };
    const onUp = () => { drag = null; if (ui.current.ruler) ui.current.ruler.dragging = false; };
    const onLeave = () => { ui.current.hover = null; ui.current.dirty = true; drag = null; if (ui.current.ruler) ui.current.ruler.dragging = false; };
    const onDbl = () => { const v = view.current; v.follow = true; v.center = NaN; v.timeOff = 0; v.barOff = 0; ui.current.ruler = null; ui.current.dirty = true; };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && ui.current.ruler) { ui.current.ruler = null; ui.current.dirty = true; } };
    cv.addEventListener('wheel', onWheel, { passive: false });
    cv.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    cv.addEventListener('mouseleave', onLeave);
    cv.addEventListener('dblclick', onDbl);
    window.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(raf); ro.disconnect(); offScale();
      cv.removeEventListener('wheel', onWheel); cv.removeEventListener('mousedown', onDown);
      window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
      cv.removeEventListener('mouseleave', onLeave); cv.removeEventListener('dblclick', onDbl);
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  const tone = status === 'live' ? 'good' : status === 'error' ? 'bad' : 'warn';
  return (
    <div className="of-panel">
      <div className="panel-bar wrap">
        <label className="inline" title="Order flow follows the chart symbol via the mapping table (XAUUSD shows the GC futures proxy, bannered). Picking a source/symbol manually turns this off.">
          <input type="checkbox" checked={follow} disabled={source === 'replay'} onChange={(e) => setFollow(e.target.checked)} />
          Follow chart ({chartSymbol})
        </label>
        <select value={effSource || source} onChange={(e) => pickManual(e.target.value, effSymbol || symbol)} title="Data source (manual pick turns Follow chart off)">
          {(sources.length ? sources : [{ id: effSource || source, label: effSource || source }]).map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
        </select>
        <form onSubmit={(e) => { e.preventDefault(); const s = symInput.trim().toUpperCase(); if (s) pickManual(effSource || source, s); }}>
          <input value={following && effSymbol ? effSymbol : symInput} onChange={(e) => { if (follow) setFollow(false); setSymInput(e.target.value.toUpperCase()); }} style={{ width: 84 }} title="Flow symbol, e.g. GC or BTCUSDT (typing + Enter turns Follow chart off)" />
        </form>
        <button className={showMap ? 'on' : ''} onClick={() => setShowMap(!showMap)} title="Edit the chart-symbol to order-flow mapping table">Mapping</button>
        <select value={tf} onChange={(e) => setTf(Number(e.target.value))} title="Footprint bar length">
          {TFS.map(([l, ms]) => <option key={ms} value={ms}>{l}</option>)}
        </select>
        <label className="inline" title="Cluster step: price units per footprint row. To match ATAS values set this to the ATAS tick aggregation (e.g. BTCUSDT 10), same venue/TF — auto will not match ATAS rows/POC">Cluster step <input value={step} onChange={(e) => setStep(e.target.value)} onBlur={(e) => { const v = e.target.value.trim(); setStep(v === '' || !(Number(v) > 0) ? 'auto' : v); }} style={{ width: 52 }} /></label>
        <div className="ws-switch">
          <button className={mode === 'heatmap' ? 'on' : ''} onClick={() => setMode('heatmap')}>Heatmap</button>
          <button className={mode === 'footprint' ? 'on' : ''} onClick={() => setMode('footprint')}>Footprint</button>
          <button className={mode === 'tpo' ? 'on' : ''} onClick={() => setMode('tpo')} title="Market profile: one letter per 30 minutes at each price traded">TPO</button>
          <button className={mode === 'vpheat' ? 'on' : ''} onClick={() => setMode('vpheat')} title="Volume profile as heatmap (ATAS-style): traded volume per price row x footprint bar, heat-coloured. Hover shows the exact bid x ask cell; FX/gold flow is the futures proxy, labelled. Shift+wheel: bars shown">VP heat</button>
        </div>
        <select value={profileScope} onChange={(e) => setProfileScope(e.target.value as ProfileScope)}
          title="Volume profile columns (ATAS-style): left = session profile with POC/VAH/VAL lines, right = visible-range profile. London = London session (07:00-16:00 UTC)">
          {PROFILE_SCOPES.map(([sc, l]) => <option key={sc} value={sc}>{l}</option>)}
        </select>
        <select value={cvdAnchor} onChange={(e) => setCvdAnchor(e.target.value as CvdAnchor)}
          title="CVD reset anchor (ATAS CVD accumulates from a session start): match the ATAS period or the CVD level will differ even when every bar delta matches">
          {CVD_ANCHORS.map(([a, l]) => <option key={a} value={a}>{l}</option>)}
        </select>
        <button className={showAtasMap ? 'on' : ''} onClick={() => setShowAtasMap(!showAtasMap)}
          title="Which ATAS indicator each tool here is, and what must match for the same value">ATAS map</button>
        {mode === 'footprint' ? (<>
          <select aria-label="Footprint template" value={matchPreset(cluster, fx, view.current) ?? 'custom'} onChange={(e) => applyTemplate(e.target.value)}
            title="Footprint template: one-click preset cluster configuration. Tweaking cluster/analytics/row or bar size afterwards reads Custom. Display only — never orders or alerts.">
            <option value="custom">Template: Custom</option>
            {FOOTPRINT_PRESETS.map((pr) => <option key={pr.id} value={pr.id} title={pr.detail}>Template: {pr.label}</option>)}
          </select>
          <select value={cluster} onChange={(e) => setCluster(e.target.value as ClusterMode)} title="Cluster cell contents (ATAS modes): Bid x Ask, Delta, Volume, or Profile volume bars">
            {CLUSTER_MODES.map(([m, l]) => <option key={m} value={m}>{l}</option>)}
          </select>
        </>) : null}
        {mode === 'heatmap' ? (<>
          <button className={smoothSigma > 0 ? 'on' : ''} aria-pressed={smoothSigma > 0} onClick={() => setSmoothSigma(smoothSigma > 0 ? 0 : 1.0)}
            title="Gaussian smoothing of the heatmap display only (Bookmap-style). Hover always shows the exact unsmoothed resting size.">Smooth</button>
          {smoothSigma > 0 ? (
            <select aria-label="Heatmap smoothing strength (sigma, in cells)" value={smoothSigma} onChange={(e) => setSmoothSigma(Number(e.target.value))} title="Smoothing strength (sigma, in cells)">
              {SMOOTH_SIGMAS.map((sg) => <option key={sg} value={sg}>σ {sg.toFixed(1)}</option>)}
            </select>
          ) : null}
          <select aria-label="Heatmap background dimming" value={dim} onChange={(e) => setDim(Number(e.target.value))}
            title="Dim the heatmap background so bubbles, walls and the last-price line read first (Bookmap-style). Display only: hover always shows the exact resting size, and the legend dims with the raster.">
            {DIM_LEVELS.map((d) => <option key={d} value={d}>Dim {Math.round(d * 100)}%</option>)}
          </select>
          <button className={rulerOn ? 'on' : ''} aria-pressed={rulerOn} onClick={() => setRulerOn(!rulerOn)}
            title="Ruler: drag on the heatmap to measure price, % , rows and time between two points. Esc or double-click clears. Display only.">Ruler</button>
        </>) : null}
        <FlowTools fx={fx} setFx={setFx} streamKey={streamKey} model={model.current} markDirty={markDirty} />
        {mode !== 'heatmap' && effSource && effSymbol ? (() => { const sl = sourceLabel(effSource, effSymbol); return (
          <span className={sl.kind === 'proxy' ? 'warn' : sl.kind === 'real' ? 'good' : 'muted'} title={sl.title}>{sl.text}</span>
        ); })() : null}
        <button className={showDom ? 'on' : ''} onClick={() => setShowDom(!showDom)} title="Show the DOM ladder (display only — clicking it never places an order)">DOM · display only</button>
        <button className={showDepth ? 'on' : ''} onClick={() => setShowDepth(!showDepth)} title="Depth-history strip under the heatmap: total resting bid vs ask size in the visible band over time">Depth history</button>
        {book ? <span className={`of-book-badge of-book-${book.kind}`} title={mode === 'vpheat' ? `${book.detail} VP-heat cells are traded volume from that stream, not resting orders.` : book.detail}>{mode === 'vpheat' ? vpBadge(book) : book.badge}</span> : null}
        {mode === 'heatmap' && model.current.preload ? (() => { const hp = model.current.preload; return (
          <span ref={preloadBadge} className={hp.proxy ? 'warn' : 'muted'}
            style={model.current.preloadColsLeft > 0 ? undefined : { display: 'none' }}
            title={(hp.proxy
            ? `Depth history before the live columns was preloaded from the recorded session ${hp.session} — ${hp.label || `${hp.symbol} futures via Rithmic, a recorded proxy book`}. It is not your broker/FX spot book and its levels carry the futures basis.`
            : `Depth history before the live columns was preloaded from the recorded session ${hp.session} — the real venue book as recorded, sampled before this panel opened.`)
            + ' The count is preloaded columns still in the window; it drops as live columns age them out. Hover a column to see whether it is preloaded or live.'}>
            {preloadBadgeLabel(model.current.preloadColsLeft, hp) ?? ''}
          </span>); })() : null}
        <button className={showTape ? 'on' : ''} onClick={() => setShowTape(!showTape)} title="Smart Tape: filtered time & sales — clustered big prints, absorption hints, tape speed (ATAS-style)">Smart tape</button>
        <span className={tone} title={model.current.detail}>{busy ? 'loading…' : status}</span>
        <span className="muted of-hint">Wheel: price zoom · Shift+wheel: time zoom · drag: pan{rulerOn && mode === 'heatmap' ? ' · ruler drag: measure' : ''} · double-click: follow</span>
      </div>
      {book?.warn
        ? <div className="of-banner" role="note">{following && resolution.kind === 'mapped' && resolution.mapping.proxy ? bannerText(resolution) : book.detail}{mode === 'vpheat' ? ' VP-heat cells are traded volume from that stream, not resting orders.' : ''}</div> : null}
      {following && resolution.kind === 'unmapped'
        ? <div className="of-banner of-banner-bad" role="note">{resolution.message}</div> : null}
      {srcErr && <StaleNote message={`${srcErr} Only the current source is listed.`} />}
      {showAtasMap ? (
        <div className="of-banner" role="note" style={{ textAlign: 'left', lineHeight: 1.5 }}>
          <b>ATAS map — same value needs same venue + symbol + TF + cluster step + period.</b>{' '}
          Binance spot ≠ USD-M futures; GC/6E flow is a futures proxy for spot gold/FX, never identical levels.
          {ATAS_MAP.map((r) => (
            <div key={r.atas}><b>{r.atas}</b> → {r.terminal} · <i>{r.exactness}</i> · {r.match}</div>
          ))}
        </div>
      ) : null}
      {showMap ? <MappingTable mappings={mappings} onChange={saveMappings} /> : null}
      {showTape ? (
        <div className="of-tape-bar">
          <b>Smart tape</b>
          <span className="of-tape-label" title={tapeHead}>{tapeHead}</span>
          <label>Min
            <select value={tapeCfg.minMult} onChange={(e) => setTapeCfg({ ...tapeCfg, minMult: Number(e.target.value) })} title="Minimum size as a multiple of the stream's big-trade size (p99.5 of seed history). Absorption prints always show.">
              {[0, 0.5, 1, 2, 3, 5, 10].map((x) => <option key={x} value={x}>{x === 0 ? 'all' : `${x}× big`}</option>)}
            </select>
          </label>
          <label>Side
            <select value={tapeCfg.side} onChange={(e) => setTapeCfg({ ...tapeCfg, side: e.target.value as TapeSettings['side'] })}>
              <option value="all">both</option><option value="buy">buys</option><option value="sell">sells</option>
            </select>
          </label>
          <label>Cluster
            <select value={tapeCfg.clusterMs} onChange={(e) => setTapeCfg({ ...tapeCfg, clusterMs: Number(e.target.value) })} title="Merge consecutive same-side prints at the same price row within this window">
              {[0, 100, 250, 500, 1000].map((x) => <option key={x} value={x}>{x === 0 ? 'off' : `${x}ms`}</option>)}
            </select>
          </label>
          <label className="inline" title="Only prints flagged as possible absorption (heavy aggressive volume, price held)">
            <input type="checkbox" checked={tapeCfg.absorptionOnly} onChange={(e) => setTapeCfg({ ...tapeCfg, absorptionOnly: e.target.checked })} /> absorption only
          </label>
          <button className={tapePaused ? 'on' : ''} onClick={toggleTapePause} title="Freeze the tape display (the stream keeps recording underneath)">{tapePaused ? 'Resume live' : 'Pause'}</button>
          {tapePaused ? <span className="warn">paused — display frozen</span> : null}
        </div>
      ) : null}
      <ReplayBar source={effSource} symbol={effSymbol} streamKey={streamKey} model={model.current} onReplay={openReplay} onExit={exitReplay} markDirty={markDirty} />
      <div className="of-canvas" ref={host}><canvas ref={canvas} /></div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
/** Silent-stall state for the canvas badge (pure logic in heatStaleModel.ts). */
function staleOf(m: OrderFlowModel) {
  return flowStaleness({
    // key prefix too: the replay clock poll lands a beat after the snapshot, and
    // session-time columns would otherwise read as ancient against the wall axis
    status: m.status, replay: !!m.clock || m.key.startsWith('replay:'), nowWallMs: Date.now(),
    lastPushWallMs: m.lastPushWallMs, nowAxisMs: m.nowMs(),
    lastColT: m.heat.length ? m.heat[m.heat.length - 1].t : null,
    heatEveryMs: m.heatEveryMs,
  });
}

interface HeatCache { key: string; raster: HeatRaster | null; img: ImageData | null; scale: number; scaleAt: string; scratch: HeatScratch; smoothed: boolean; stride: number;
  profKey: string; profSession: VolumeProfile | null; profVisible: VolumeProfile | null; profLabel: string;
  vpKey: string; vpGrid: VpHeatGrid | null; vpRaster: VpHeatRaster | null; vpImg: ImageData | null;
  offOwner: 'heat' | 'vp' | '' } // the shared offscreen canvas holds one raster at a time
interface HeatUi {
  smoothSigma: number; rulerOn: boolean; dim?: number;
  ruler: { a: RulerPoint; b: RulerPoint; dragging: boolean } | null;
  geom: { mainW: number; mainH: number; center: number; rowH: number; step: number; now: number; msPerPx: number; profL?: number } | null;
  symbol?: string;
}

function draw(ctx: CanvasRenderingContext2D, off: HTMLCanvasElement, offCtx: CanvasRenderingContext2D, cache: HeatCache,
  w: number, h: number, m: OrderFlowModel, v: View, mode: Mode, showDom: boolean, showDepth: boolean,
  book: BookInfo | null, hover: { x: number; y: number } | null,
  fx: FxSettings = FX_DEFAULT, cluster: ClusterMode = 'bidask',
  showTape = false, tapeHead = '', tapeFrozen: TapeEntry[] | null = null,
  heatUi: HeatUi = { smoothSigma: 0, rulerOn: false, ruler: null, geom: null, dim: 0 },
  profileScope: ProfileScope = 'london', cvdAnchor: CvdAnchor = 'utc-day') {
  const domW = showDom ? DOM_W : 0;
  const tapeW = showTape && w > 760 ? TAPE_W : 0; // never squeeze the chart out for the tape
  // ATAS layout: session profile left, visible profile right of the chart,
  // then price axis, DOM ladder, tape. Narrow panels drop the right profile
  // first, then the left — the chart itself never gets squeezed out.
  const profL = profileScope !== 'off' && w > 640 ? PROF_W : 0;
  const profR = profileScope !== 'off' && w > 980 ? PROF_W : 0;
  const mainW = w - AXIS_W - domW - tapeW - profL - profR;
  const statsH = mode === 'footprint' ? STATS_H : 0;
  const depthH = mode === 'heatmap' && showDepth ? DEPTH_H : 0;
  const mainH = h - CVD_H - DELTA_H - statsH - depthH;
  ctx.fillStyle = C.bg; ctx.fillRect(0, 0, w, h);
  ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  if (!isFinite(m.last) || mainW < 40 || mainH < 40) {
    ctx.fillStyle = C.muted; ctx.textAlign = 'center';
    ctx.fillText(m.status ? `${m.status} ${m.detail}` : 'Waiting for data…', (w - tapeW) / 2, h / 2);
    if (tapeW) drawTape(ctx, w - tapeW, tapeW, h, m, tapeHead, tapeFrozen);
    return;
  }
  const step = m.step, dec = decimalsFor(step);
  // Price-scale sync (ATAS-style): adopt a newer centre/row height published by
  // another order-flow view of the same symbol+step, else publish ours below.
  syncScaleView(v, sharedPriceScale, heatUi.symbol ?? '', step, 'orderflow');
  // keep the last price in the middle band while following
  if (!isFinite(v.center)) v.center = snapCenter(m.last, step);
  let scale = makePriceScale(mainH, v.rowH, step, v.center);
  if (v.follow) {
    const y = scale.yOf(m.last);
    if (y < mainH * 0.2 || y > mainH * 0.8) { v.center = snapCenter(m.last, step); scale = makePriceScale(mainH, v.rowH, step, v.center); }
  }
  syncScaleView(v, sharedPriceScale, heatUi.symbol ?? '', step, 'orderflow');
  // ONE scale object feeds heatmap, footprint, TPO, VP-heat, profile columns,
  // price axis and DOM ladder this frame — their rows cannot drift apart.
  const { topRow, nRows, rowPrice, rowY, yOf } = scale;

  // Volume profiles (cached: recomputed only when a bar lands / scope changes)
  let profSession: VolumeProfile | null = null, profVisible: VolumeProfile | null = null, profLabel = '';
  if (profL || profR) {
    const win = sessionWindow(profileScope, m.nowMs());
    const lastBar = m.bars[m.bars.length - 1];
    const visBars = mode === 'heatmap'
      ? m.bars.filter((b) => b.t >= m.nowMs() - v.timeOff - mainW * v.msPerPx)
      : mode === 'vpheat'
        ? m.bars.slice(Math.max(0, m.bars.length - Math.floor(v.barOff) - v.vpCols), Math.max(0, m.bars.length - Math.floor(v.barOff)))
        : m.bars.slice(Math.max(0, m.bars.length - Math.ceil(mainW / Math.max(24, v.barW)) - Math.floor(v.barOff)));
    // developing-bar volume changes per tick: bucket to 2s so the profile
    // aggregation never runs per frame (no-lag rule)
    const key = `${profileScope}|${win?.startMs}|${m.bars.length}|${lastBar?.t}|${Math.floor(m.nowMs() / 2000)}|${visBars.length}|${m.profile.size}`;
    if (cache.profKey !== key) {
      cache.profKey = key;
      cache.profSession = win
        ? (m.bars.length ? profileFromBars(m.bars, win.startMs, win.endMs) : profileFromMap(m.profile))
        : null;
      cache.profVisible = visBars.length
        ? profileFromBars(visBars, -Infinity, Infinity)
        : profileFromMap(m.profile);
      cache.profLabel = win ? `${win.name} profile` : 'Profile';
    }
    profSession = cache.profSession; profVisible = cache.profVisible; profLabel = cache.profLabel;
  }

  if (profL && profSession) drawProfileColumn(ctx, 0, profL, mainH, profSession, rowY, v.rowH, 'left', profLabel);
  ctx.save();
  ctx.translate(profL, 0);
  ctx.beginPath(); ctx.rect(0, 0, mainW, mainH); ctx.clip();
  // horizontal grid every few rows
  ctx.strokeStyle = C.grid; ctx.lineWidth = 1;
  const every = Math.max(1, Math.ceil(18 / v.rowH));
  for (let i = 0; i < nRows; i++) {
    const p = rowPrice(i);
    if (Math.round(p / step) % every !== 0) continue;
    const y = Math.round(rowY(p)) + 0.5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(mainW, y); ctx.stroke();
  }
  heatUi.geom = { mainW, mainH, center: v.center, rowH: v.rowH, step, now: m.nowMs() - v.timeOff, msPerPx: v.msPerPx, profL };
  if (mode === 'heatmap') drawHeatmap(ctx, off, offCtx, cache, mainW, mainH, m, v, topRow, nRows, rowY, book, heatUi.smoothSigma, heatUi.dim ?? 0);
  else if (mode === 'tpo') drawTpo(ctx, mainW, mainH, m, v, rowY);
  else if (mode === 'vpheat') drawVpHeat(ctx, off, offCtx, cache, mainW, mainH, m, v, topRow, nRows, rowY, book);
  else drawFootprint(ctx, mainW, mainH, m, v, rowY, cluster, fx.ratio);
  if (mode === 'footprint') {
    const n = m.bars.length, first = Math.floor(v.barOff), bw = v.barW;
    const xOfIndex = (i: number) => mainW - RIGHT_PAD / 2 - (n - first - i) * bw + (v.barOff - first) * bw;
    drawFootprintOverlay(ctx, { mainW, mainH, rowH: v.rowH, barW: bw, xOfIndex, rowY }, m.bars, m.analytics, fx);
  }
  // STALE badge: data aged out while the engine status still claims live (silent
  // stall/flush). Canvas-only, clears itself on the next good push/column.
  const stale = staleOf(m);
  if (stale.stale) {
    ctx.font = 'bold 11px Inter, system-ui, sans-serif'; ctx.textAlign = 'right';
    const tw = ctx.measureText(stale.label).width;
    ctx.fillStyle = '#5a1616e6'; ctx.fillRect(mainW - tw - 18, 6, tw + 12, 20);
    ctx.fillStyle = '#ffb3ab'; ctx.fillText(stale.label, mainW - 12, 16);
    ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif';
  }
  if (fx.walls && m.analytics && mode !== 'tpo') drawWalls(ctx, mainW, mainH, rowY, v.rowH, m.analytics.walls, fmtQty, 70, m.nowMs(), dec);
  if (mode === 'heatmap' && heatUi.ruler) drawRuler(ctx, mainW, mainH, m, v, yOf, heatUi.ruler, dec);
  // session POC / VAH / VAL extended across the chart (ATAS profile levels)
  if (profSession?.poc != null) {
    const levels: [number, string, string][] = [
      [profSession.poc, C.poc, 'POC'],
      ...(profSession.vah != null && profSession.vah !== profSession.poc ? [[profSession.vah, '#7fb3ff', 'VAH'] as [number, string, string]] : []),
      ...(profSession.val != null && profSession.val !== profSession.poc ? [[profSession.val, '#7fb3ff', 'VAL'] as [number, string, string]] : []),
    ];
    ctx.font = 'bold 10px Inter, system-ui, sans-serif'; ctx.textAlign = 'right';
    for (const [price, color, label] of levels) {
      const y = Math.round(rowY(price) + v.rowH / 2) + 0.5;
      if (y < 0 || y > mainH) continue;
      ctx.strokeStyle = color; ctx.globalAlpha = label === 'POC' ? 0.85 : 0.55;
      ctx.setLineDash(label === 'POC' ? [] : [6, 4]);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(mainW, y); ctx.stroke();
      ctx.setLineDash([]); ctx.globalAlpha = 1;
      ctx.fillStyle = color;
      ctx.fillText(`${label} ${price.toFixed(dec)}`, mainW - 4, y - 7);
    }
    ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif';
  }
  // session-open vertical separators (footprint bars)
  if (mode === 'footprint') {
    const n = m.bars.length, first = Math.floor(v.barOff);
    ctx.font = '10px Inter, system-ui, sans-serif'; ctx.textAlign = 'left';
    for (const sep of sessionSeparatorBars(m.bars)) {
      const k = n - 1 - first - sep.index;
      if (k < 0) continue;
      const x = mainW - RIGHT_PAD / 2 - (k + 1) * v.barW + (v.barOff - first) * v.barW;
      if (x < 0 || x > mainW) continue;
      ctx.strokeStyle = '#8b909966'; ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, mainH); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#b2b6bf';
      ctx.fillText(sep.name, x + 4, 12);
    }
    ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif';
  }
  // last price line
  const ly = Math.round(yOf(m.last)) + 0.5;
  ctx.strokeStyle = C.last; ctx.setLineDash([4, 3]);
  ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(mainW, ly); ctx.stroke(); ctx.setLineDash([]);
  ctx.restore();

  if (profR && profVisible) drawProfileColumn(ctx, profL + mainW, profR, mainH, profVisible, rowY, v.rowH, 'right', 'Visible');
  drawAxis(ctx, profL + mainW + profR, mainH, m, v, nRows, rowPrice, rowY, yOf, dec, every);
  if (showDom) drawDom(ctx, profL + mainW + profR + AXIS_W, domW, mainH, m, v, nRows, rowPrice, rowY);
  if (tapeW) drawTape(ctx, w - tapeW, tapeW, h, m, tapeHead, tapeFrozen);
  ctx.save();
  ctx.translate(profL, 0);
  if (mode === 'footprint') drawStats(ctx, mainW + profR, mainH, m, v);
  if (depthH) drawDepthHistory(ctx, mainW + profR, mainH, depthH, m, v, book);
  const subView = mode === 'vpheat' ? { ...v, barW: (mainW - RIGHT_PAD / 2) / Math.max(1, v.vpCols) } : v;
  drawCvd(ctx, mainW + profR, mainH + statsH + depthH, m, subView, mode, cvdAnchor);
  drawDeltaPanel(ctx, mainW + profR, mainH + statsH + depthH + CVD_H, m, subView, mode);
  ctx.restore();

  if (hover && hover.x >= profL && hover.x < profL + mainW && hover.y < mainH) {
    hover = { x: hover.x - profL, y: hover.y };
    const p = m.rowOf(v.center + ((mainH / 2 - hover.y) / v.rowH) * step);
    ctx.strokeStyle = '#ffffff30';
    ctx.beginPath(); ctx.moveTo(profL, hover.y + 0.5); ctx.lineTo(profL + mainW, hover.y + 0.5); ctx.moveTo(profL + hover.x + 0.5, 0); ctx.lineTo(profL + hover.x + 0.5, mainH); ctx.stroke();
    const vol = m.profile.get(p);
    const g = m.groupedBook();
    let txt = `${p.toFixed(dec)}  book ${fmtQty(g.bids.get(p) || g.asks.get(p) || 0)}  traded ${vol ? fmtQty(vol[0] + vol[1]) : '0'}`;
    let txt2 = '';
    if (mode === 'heatmap') { // exact recorded cell under the crosshair + real/proxy kind
      const now = m.nowMs() - v.timeOff;
      const t = now - (mainW - RIGHT_PAD - hover.x) * v.msPerPx;
      const cell = heatCellAt(m.heat, t, p, m.heatEveryMs);
      [txt, txt2] = heatHoverLines(cell, book, dec, heatUi.smoothSigma, cache.smoothed, cache.stride, heatUi.dim ?? 0);
      const traded = vol ? ` · traded here ${fmtQty(vol[0] + vol[1])}` : '';
      txt += traded;
    }
    if (mode === 'vpheat') { // exact traded cell under the crosshair + real/proxy kind
      const grid = cache.vpGrid;
      const colW = (mainW - RIGHT_PAD / 2) / Math.max(1, v.vpCols);
      const col = grid ? grid.cols - 1 - Math.floor((mainW - RIGHT_PAD / 2 - hover.x) / colW) : -1;
      [txt, txt2] = vpHeatHoverLines(grid ? vpHeatCellAt(grid, col, p) : null, book, dec);
    }
    if (mode === 'footprint') { // the hovered cluster cell: bid x ask, delta, POC/VA membership
      const n = m.bars.length, first = Math.floor(v.barOff);
      const k = Math.floor((mainW - RIGHT_PAD / 2 + (v.barOff - first) * v.barW - hover.x) / v.barW);
      const bar = m.bars[n - 1 - first - k];
      if (bar) {
        let bid = 0, ask = 0;
        for (let j = 0; j + 2 < bar.rows.length; j += 3) if (bar.rows[j] === p) { bid = bar.rows[j + 1]; ask = bar.rows[j + 2]; }
        const va = barDerived(bar, m.step, fx.ratio).va;
        const tag = va && p === va.poc ? ' · POC' : va && p >= va.val && p <= va.vah ? ' · in VA' : '';
        txt = `${new Date(bar.t).toTimeString().slice(0, 5)} @ ${p.toFixed(dec)}  ${fmtQty(bid)} x ${fmtQty(ask)}  Δ ${ask - bid >= 0 ? '+' : '-'}${fmtQty(Math.abs(ask - bid))}${tag}`;
      }
    }
    const boxW = Math.max(ctx.measureText(txt).width, ctx.measureText(txt2).width) + 12;
    ctx.fillStyle = '#000000b0'; ctx.fillRect(profL + 6, 6, boxW, txt2 ? 36 : 20);
    ctx.fillStyle = C.text; ctx.textAlign = 'left'; ctx.fillText(txt, profL + 12, 16);
    if (txt2) { ctx.fillStyle = book?.kind === 'real' ? '#7ee2a8' : '#ffd479'; ctx.fillText(txt2, profL + 12, 32); }
  }
}

/** Book-kind corner label: the canvas itself says real vs proxy, even in a screenshot.
 *  `label` overrides the badge text (VP-heat: VOLUME, not BOOK — cells are traded). */
function drawBookBadge(ctx: CanvasRenderingContext2D, book: BookInfo | null, label?: string) {
  if (!book) return;
  const text = label ?? book.badge;
  ctx.font = 'bold 10px Inter, system-ui, sans-serif'; ctx.textAlign = 'left';
  const tw = badgeWidthFor(ctx, text);
  ctx.fillStyle = book.kind === 'real' ? '#12351fdc' : '#4a3410dc';
  ctx.fillRect(6, 6, tw + 12, 18);
  ctx.fillStyle = book.kind === 'real' ? '#7ee2a8' : '#ffd479';
  ctx.fillText(text, 12, 15);
  ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif';
}

/** Volume-profile-as-heatmap (ATAS-style): traded volume per price row x footprint
 *  bar, heat-coloured with the shared palette. Grid + raster are cache-keyed like
 *  the depth heatmap (stream/generation/bar window/geometry, developing bar
 *  bucketed to 2 s) so a frame with nothing new is one drawImage — no per-tick
 *  React, no re-raster per frame. Columns are fixed-width and right-aligned at
 *  the footprint subpanels' right edge, so a new bar shifts by one column
 *  instead of reflowing every column (no blinking). Cells are traded volume:
 *  real on a crypto venue, futures-proxy for FX/gold — the badge + hover say
 *  which, exactly as the depth heatmap does. */
function drawVpHeat(ctx: CanvasRenderingContext2D, off: HTMLCanvasElement, offCtx: CanvasRenderingContext2D,
  cache: HeatCache, mainW: number, mainH: number, m: OrderFlowModel, v: View, topRow: number, nRows: number,
  rowY: (p: number) => number, book: BookInfo | null) {
  const end = m.bars.length - Math.floor(v.barOff);
  const bars = m.bars.slice(Math.max(0, end - v.vpCols), Math.max(0, end));
  const lastBar = bars[bars.length - 1];
  // Stream + load generation in the key: this cache outlives snapshot loads and
  // symbol switches, and bar count/geometry alone can repeat across a flush.
  const key = `${m.key}|${m.generation}|${bars.length}|${lastBar?.t}|${Math.floor(m.nowMs() / 2000)}|${topRow}|${nRows}|${m.step}|${v.vpCols}|${Math.floor(v.barOff)}`;
  if (cache.vpKey !== key || cache.offOwner !== 'vp') {
    cache.offOwner = 'vp';
    cache.vpKey = key;
    cache.vpGrid = vpHeatGrid(bars, topRow, m.step, nRows, v.vpCols);
    cache.vpRaster = rasterizeVpHeat(cache.vpGrid, LUT, cache.vpRaster);
    if (cache.vpRaster.width > 0 && cache.vpRaster.height > 0) {
      if (off.width !== cache.vpRaster.width || off.height !== cache.vpRaster.height) {
        off.width = cache.vpRaster.width; off.height = cache.vpRaster.height; cache.vpImg = null;
      }
      if (!cache.vpImg) cache.vpImg = offCtx.createImageData(cache.vpRaster.width, cache.vpRaster.height);
      cache.vpImg.data.set(cache.vpRaster.data);
      offCtx.putImageData(cache.vpImg, 0, 0);
    }
  }
  const grid = cache.vpGrid;
  if (!grid || !grid.cols || !cache.vpRaster) {
    ctx.fillStyle = C.muted; ctx.textAlign = 'center';
    ctx.fillText('Waiting for footprint bars…', mainW / 2, mainH / 2);
    drawBookBadge(ctx, book, vpBadge(book));
    return;
  }
  const colW = (mainW - RIGHT_PAD / 2) / Math.max(1, v.vpCols);
  const x1 = mainW - RIGHT_PAD / 2, x0 = x1 - grid.cols * colW;
  ctx.imageSmoothingEnabled = false; // exact cells stay crisp, like the depth raster
  ctx.drawImage(off, 0, 0, grid.cols, grid.rows, x0, rowY(topRow), grid.cols * colW, nRows * v.rowH);
  drawBookBadge(ctx, book, vpBadge(book));
  // Legend from the same palette + scale the raster used; hover is the exact cell.
  // Label + width cached per (font, scale, merged) like the heat legend.
  if (mainW > 220 && mainH > 60) {
    const stops = stopsForDim(0);
    const lw = 96, lx = 6, ly = mainH - 22;
    ctx.font = '10px Inter, system-ui, sans-serif';
    const { label, width: labelW } = vpLegendFor(ctx, grid.scale, grid.merged);
    ctx.fillStyle = '#000000a8'; ctx.fillRect(lx, ly - 4, lw + 16 + labelW, 20);
    const seg = lw / stops.length;
    for (let i = 0; i < stops.length; i++) { ctx.fillStyle = stops[i]; ctx.fillRect(lx + 4 + i * seg, ly, seg, 8); }
    ctx.fillStyle = C.muted; ctx.textAlign = 'left';
    ctx.fillText(label, lx + lw + 8, ly + 4);
    ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif';
  }
  // time labels under the newest/oldest columns shown
  ctx.fillStyle = C.muted; ctx.textAlign = 'center';
  const tickEvery = Math.max(1, Math.ceil(grid.cols / 6));
  for (let c = 0; c < grid.cols; c += tickEvery) {
    const x = x0 + (c + 0.5) * colW;
    if (x > 20 && x < mainW - 20) ctx.fillText(new Date(grid.colTimes[c]).toTimeString().slice(0, 8), x, mainH - 8);
  }
}

function drawHeatmap(ctx: CanvasRenderingContext2D, off: HTMLCanvasElement, offCtx: CanvasRenderingContext2D,
  cache: HeatCache, mainW: number, mainH: number, m: OrderFlowModel, v: View, topRow: number, nRows: number,
  rowY: (p: number) => number, book: BookInfo | null, smoothSigma = 0, dim = 0) {
  const now = m.nowMs() - v.timeOff;
  const xOf = (t: number) => mainW - RIGHT_PAD - (now - t) / v.msPerPx;
  const step = m.step;
  // visible columns by binary search (no scan/slice/filter allocation per frame)
  const [i0, i1] = visibleRange(m.heat, now - (mainW + 8) * v.msPerPx, now + RIGHT_PAD * v.msPerPx);
  cache.smoothed = false; cache.stride = 1; // until a raster below proves what THIS view did
  if (i1 > i0) {
    // Colour scale + raster are recomputed only when a column lands or the price window
    // moves — a pure time-scroll frame reuses the raster and costs one drawImage.
    // Key on column TIMES, not indices/length: at MAX_HEAT the model splices old columns, so
    // length and visible indices stay constant while the columns themselves move — an
    // index-keyed cache would freeze the raster (and scale) for the rest of the session.
    const lastT = m.heat[i1 - 1].t;
    // Stream + load generation + heat revision in both keys: this cache outlives
    // snapshot loads, replay resets, reconnects and symbol switches, and endpoints/
    // count/geometry alone can repeat across such a flush with different sizes behind
    // them — the old raster (and scale) would keep painting as if current.
    const scaleKey = heatScaleKey(m.key, m.generation, m.heatRev, lastT);
    if (cache.scaleAt !== scaleKey) { cache.scale = heatScale(m.heat, i0, i1); cache.scaleAt = scaleKey; }
    const key = heatCacheKey({
      streamKey: m.key, generation: m.generation, heatRev: m.heatRev, heatEveryMs: m.heatEveryMs,
      firstT: m.heat[i0].t, lastT, count: i1 - i0, topRow, step, nRows,
      scale: cache.scale, smoothSigma, dim,
    });
    if (cache.key !== key || cache.offOwner !== 'heat') {
      cache.offOwner = 'heat';
      cache.raster = rasterizeHeat(m.heat, i0, i1, topRow, step, nRows, cache.scale, lutForDim(dim), cache.raster,
        { smoothSigma, scratch: cache.scratch, everyMs: m.heatEveryMs });
      if (off.width !== cache.raster.width || off.height !== cache.raster.height) {
        off.width = cache.raster.width; off.height = cache.raster.height; cache.img = null;
      }
      if (!cache.img) cache.img = offCtx.createImageData(cache.raster.width, cache.raster.height);
      cache.img.data.set(cache.raster.data);
      offCtx.putImageData(cache.img, 0, 0);
      cache.key = key;
    }
    cache.smoothed = cache.raster?.smoothed ?? false;
    cache.stride = cache.raster?.stride ?? 1;
    ctx.imageSmoothingEnabled = cache.smoothed; // Gaussian already blurred the raster; exact (incl. over-cap) stays crisp
    const yTop = rowY(topRow), hPx = nRows * v.rowH;
    // One drawImage per evenly-spaced run, never per column: a single disconnect gap used
    // to flip a 3600-column view to 3600 drawImages per live frame until it scrolled out.
    // Runs are stretched only over their own time span, so nothing smears across a gap;
    // source buckets follow the raster's stride (bucket alignment restarts at each run).
    let sx = 0;
    for (const [a, b] of heatRuns(m.heat, i0, i1, m.heatEveryMs)) {
      const sw = Math.ceil((b - a) / cache.stride);
      const x0 = xOf(m.heat[a].t);
      const x1 = b < i1 ? xOf(m.heat[b].t)
        : Math.min(mainW - RIGHT_PAD, xOf(m.heat[b - 1].t) + m.heatEveryMs / v.msPerPx);
      if (x1 > x0) ctx.drawImage(off, sx, 0, sw, nRows, x0, yTop, Math.max(1, x1 - x0), hPx);
      sx += sw;
    }
  }
  drawBookBadge(ctx, book); // canvas itself says real vs proxy, even in a screenshot
  // Legend: gradient from the SAME dimmed palette + colour scale the raster used, so a dim
  // change moves raster, hover label and legend together — never a bright legend over a
  // dimmed raster. Top stop = the scale (p97) size; hover remains the exact cell value.
  if (i1 > i0 && mainW > 220 && mainH > 60) {
    const stops = stopsForDim(dim);
    const lw = 96, lx = 6, ly = mainH - 22;
    ctx.font = '10px Inter, system-ui, sans-serif';
    const { label, width: labelW } = legendFor(ctx, cache.scale, dim);
    // background sized to the measured label: a large exact scale never spills past it
    ctx.fillStyle = '#000000a8'; ctx.fillRect(lx, ly - 4, lw + 16 + labelW, 20);
    const seg = lw / stops.length;
    for (let i = 0; i < stops.length; i++) { ctx.fillStyle = stops[i]; ctx.fillRect(lx + 4 + i * seg, ly, seg, 8); }
    ctx.fillStyle = C.muted; ctx.textAlign = 'left';
    ctx.fillText(label, lx + lw + 8, ly + 4);
    ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif';
  }
  // trade bubbles (visible window only, newest 800)
  const ref = m.bigTrade > 0 ? m.bigTrade : percentile(m.dots.slice(-800).map((d) => d.qty), 0.98);
  let d0 = m.dots.length;
  while (d0 > 0 && xOf(m.dots[d0 - 1].t) > -24) d0--;
  for (let di = Math.max(d0, m.dots.length - 800); di < m.dots.length; di++) {
    const d = m.dots[di];
    const x = xOf(d.t);
    if (x < -20 || x > mainW) continue;
    const y = rowY(m.rowOf(d.price)) + v.rowH / 2;
    const r = Math.max(1.5, Math.min(22, 3 + 14 * Math.sqrt(d.qty / ref)));
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = d.buy ? '#26a69aa0' : '#ef5350a0';
    ctx.fill();
    if (d.qty >= ref) { ctx.strokeStyle = '#ffffffc0'; ctx.lineWidth = 1; ctx.stroke(); }
  }
  // liquidations: diamonds, orange = longs liquidated (forced sells), violet = shorts liquidated
  if (m.liqs.length) {
    const lref = percentile(m.liqs.slice(-300).map((l) => l.qty), 0.9);
    for (const l of m.liqs) {
      const x = xOf(l.t);
      if (x < -20 || x > mainW) continue;
      const y = rowY(m.rowOf(l.price)) + v.rowH / 2, r = Math.max(4, Math.min(16, 5 + 9 * Math.sqrt(l.qty / lref)));
      ctx.beginPath(); ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y); ctx.closePath();
      ctx.fillStyle = l.side === 'SELL' ? '#ff9800d0' : '#c158ffd0'; ctx.fill();
      ctx.strokeStyle = '#000000a0'; ctx.stroke();
    }
  }
  // time labels
  ctx.fillStyle = C.muted; ctx.textAlign = 'center';
  const span = mainW * v.msPerPx, tick = niceTime(span / 6);
  for (let t = Math.ceil((now - span) / tick) * tick; t <= now; t += tick) {
    const x = xOf(t);
    if (x > 20 && x < mainW - 20) ctx.fillText(new Date(t).toTimeString().slice(0, 8), x, mainH - 8);
  }
}

/** Ruler overlay: line + end ticks + measure label. Canvas only, endpoints in a ref. */
function drawRuler(ctx: CanvasRenderingContext2D, mainW: number, mainH: number, m: OrderFlowModel, v: View,
  yOf: (p: number) => number, ruler: { a: RulerPoint; b: RulerPoint }, dec: number) {
  const now = m.nowMs() - v.timeOff;
  const xOf = (t: number) => mainW - RIGHT_PAD - (now - t) / v.msPerPx;
  const ax = xOf(ruler.a.t), bx = xOf(ruler.b.t);
  const ay = yOf(ruler.a.price + m.step / 2), by = yOf(ruler.b.price + m.step / 2);
  ctx.strokeStyle = '#6e9fff'; ctx.lineWidth = 1.5; // --accent-text mirror
  ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.stroke();
  ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, ay); ctx.moveTo(bx, ay); ctx.lineTo(bx, by); ctx.stroke();
  ctx.setLineDash([]);
  for (const [x, y] of [[ax, ay], [bx, by]] as const) {
    ctx.beginPath(); ctx.arc(x, y, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = '#151619'; ctx.fill(); ctx.strokeStyle = '#6e9fff'; ctx.stroke();
  }
  const label = rulerLabel(ruler.a, ruler.b, m.step, dec);
  ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif'; ctx.textAlign = 'left';
  const tw = ctx.measureText(label).width;
  const lx = Math.min(Math.max(6, (ax + bx) / 2 - tw / 2), Math.max(6, mainW - tw - 18));
  const ly = Math.min(Math.max(14, Math.min(ay, by) - 14), mainH - 14);
  ctx.fillStyle = '#000000b0'; ctx.fillRect(lx - 6, ly - 10, tw + 12, 20);
  ctx.fillStyle = C.text; ctx.fillText(label, lx, ly);
}

/** Depth-history strip: resting bid vs ask totals in the heatmap band over the visible time
 *  window (same x axis as the heatmap), with the current imbalance. History is the sampled
 *  columns the engine already sends — up to 30 min held live. */
function drawDepthHistory(ctx: CanvasRenderingContext2D, mainW: number, y0: number, hgt: number,
  m: OrderFlowModel, v: View, book: BookInfo | null) {
  ctx.fillStyle = '#141518'; ctx.fillRect(0, y0, mainW + AXIS_W, hgt);
  ctx.strokeStyle = '#27292e'; ctx.beginPath(); ctx.moveTo(0, y0 + 0.5); ctx.lineTo(mainW + AXIS_W, y0 + 0.5); ctx.stroke();
  const now = m.nowMs() - v.timeOff;
  const xOf = (t: number) => mainW - RIGHT_PAD - (now - t) / v.msPerPx;
  const pts = depthSeriesWindow(m.heat, now - mainW * v.msPerPx, now, Math.max(60, Math.floor(mainW / 2)));
  ctx.font = '10px Inter, system-ui, sans-serif'; ctx.textAlign = 'left'; ctx.fillStyle = C.muted;
  const last = pts[pts.length - 1];
  const label = last
    ? `Depth history${book?.kind === 'proxy' ? ' (proxy book)' : ''}  bid ${fmtQty(last.bid)}  ask ${fmtQty(last.ask)}  imbalance ${last.imbalance >= 0 ? '+' : ''}${(last.imbalance * 100).toFixed(0)}%`
    : 'Depth history — waiting for book columns…';
  ctx.fillText(label, 6, y0 + 9);
  if (pts.length < 2) return;
  let hi = 1;
  for (const p of pts) hi = Math.max(hi, p.bid, p.ask);
  const yOf = (q: number) => y0 + hgt - 3 - (q / hi) * (hgt - 20);
  const line = (pick: (p: typeof pts[number]) => number, color: string, fill: string) => {
    ctx.beginPath();
    pts.forEach((p, i) => { const x = xOf(p.t), y = yOf(pick(p)); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.stroke(); ctx.lineWidth = 1;
    ctx.lineTo(xOf(pts[pts.length - 1].t), y0 + hgt - 3); ctx.lineTo(xOf(pts[0].t), y0 + hgt - 3); ctx.closePath();
    ctx.fillStyle = fill; ctx.fill();
  };
  line((p) => p.bid, '#3d8bfd', '#3d8bfd22');
  line((p) => p.ask, '#ff6b6b', '#ff6b6b22');
}

function drawFootprint(ctx: CanvasRenderingContext2D, mainW: number, mainH: number, m: OrderFlowModel, v: View,
  rowY: (p: number) => number, cluster: ClusterMode, ratio: number) {
  const step = m.step, bw = v.barW;
  const n = m.bars.length;
  const first = Math.floor(v.barOff);
  const visible: { bar: FpBar; x: number; i: number }[] = [];
  for (let k = 0; ; k++) {
    const i = n - 1 - first - k;
    if (i < 0) break;
    const x = mainW - RIGHT_PAD / 2 - (k + 1) * bw + (v.barOff - first) * bw;
    if (x + bw < 0) break;
    visible.push({ bar: m.bars[i], x, i });
  }
  // colour scales across the visible bars; per-bar maths (VA, diagonal imbalances) is cached
  // on the bar object, so unchanged bars cost nothing per frame (no per-tick React, no re-scan)
  let maxRow = 1, maxAbsDelta = 1;
  const derived = visible.map(({ bar }) => barDerived(bar, step, ratio));
  for (const d of derived) { maxRow = Math.max(maxRow, d.maxRow); maxAbsDelta = Math.max(maxAbsDelta, d.maxAbsDelta); }
  const showText = v.rowH >= 11 && bw >= 44;
  const fontPx = Math.max(8, Math.min(12, v.rowH - 3));
  const mono = (bold = false) => `${bold ? 'bold ' : ''}${fontPx}px "JetBrains Mono", Consolas, monospace`;
  ctx.font = mono();
  visible.forEach(({ bar, x, i }, vi) => {
    const d = derived[vi], va = d.va;
    const cx = x + 2, cellX = x + 12, cellW = bw - 16;
    // candle
    ctx.strokeStyle = bar.c >= bar.o ? C.buy : C.sell; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(cx + 4.5, rowY(m.rowOf(bar.h))); ctx.lineTo(cx + 4.5, rowY(m.rowOf(bar.l)) + v.rowH); ctx.stroke();
    ctx.fillStyle = bar.c >= bar.o ? C.buy : C.sell;
    const yo = rowY(m.rowOf(bar.o)) + v.rowH / 2, yc = rowY(m.rowOf(bar.c)) + v.rowH / 2;
    ctx.fillRect(cx + 1, Math.min(yo, yc) - 1, 7, Math.max(2, Math.abs(yc - yo) + 2));
    for (let j = 0; j + 2 < bar.rows.length; j += 3) {
      const p = bar.rows[j], bid = bar.rows[j + 1], ask = bar.rows[j + 2];
      const y = rowY(p);
      if (y > mainH || y + v.rowH < 0) continue;
      const tot = bid + ask, delta = ask - bid;
      const inVa = va != null && p >= va.val && p <= va.vah;
      // cell background: delta sign, intensity by size; value-area rows read brighter
      const a = (cluster === 'delta' ? 0.10 + 0.60 * (Math.abs(delta) / maxAbsDelta) : 0.10 + 0.50 * (tot / maxRow)) * (inVa ? 1.25 : 0.75);
      ctx.fillStyle = delta >= 0 ? `rgba(38,166,154,${Math.min(0.85, a)})` : `rgba(239,83,80,${Math.min(0.85, a)})`;
      if (cluster === 'profile') ctx.fillRect(cellX, y + 0.5, Math.max(2, (tot / maxRow) * cellW), v.rowH - 1);
      else ctx.fillRect(cellX, y + 0.5, cellW, v.rowH - 1);
      // diagonal imbalance: solid tint on the heavy side, not just coloured text
      if (d.buyImb.has(p)) { ctx.fillStyle = 'rgba(77,208,192,0.35)'; ctx.fillRect(cellX + cellW / 2, y + 0.5, cellW / 2, v.rowH - 1); }
      if (d.sellImb.has(p)) { ctx.fillStyle = 'rgba(255,107,107,0.35)'; ctx.fillRect(cellX, y + 0.5, cellW / 2, v.rowH - 1); }
      if (va && p === va.poc) { // POC: gold frame + tick, the bar's fair-price row
        ctx.strokeStyle = C.poc; ctx.lineWidth = 1.5;
        ctx.strokeRect(cellX + 0.5, y + 1, cellW - 1, v.rowH - 2); ctx.lineWidth = 1;
        ctx.fillStyle = C.poc; ctx.fillRect(cellX - 3, y + v.rowH / 2 - 1, 3, 2);
      }
      if (showText) {
        const half = cellX + cellW / 2, cy = y + v.rowH / 2;
        if (cluster === 'bidask') {
          ctx.textAlign = 'right'; ctx.fillStyle = d.sellImb.has(p) ? '#ffb3b3' : C.text; ctx.font = mono(d.sellImb.has(p));
          ctx.fillText(fmtQty(bid), half - 4, cy);
          ctx.fillStyle = C.muted; ctx.textAlign = 'center'; ctx.font = mono();
          ctx.fillText('x', half, cy);
          ctx.textAlign = 'left'; ctx.fillStyle = d.buyImb.has(p) ? '#b2f2e8' : C.text; ctx.font = mono(d.buyImb.has(p));
          ctx.fillText(fmtQty(ask), half + 4, cy);
        } else if (cluster === 'delta') {
          ctx.textAlign = 'center'; ctx.font = mono(d.buyImb.has(p) || d.sellImb.has(p));
          ctx.fillStyle = delta >= 0 ? '#b2f2e8' : '#ffb3b3';
          ctx.fillText(`${delta >= 0 ? '+' : '-'}${fmtQty(Math.abs(delta))}`, half, cy);
        } else { // volume / profile: total, right-aligned in profile so bars stay readable
          ctx.font = mono(p === va?.poc); ctx.fillStyle = C.text;
          if (cluster === 'profile') { ctx.textAlign = 'right'; ctx.fillText(fmtQty(tot), cellX + cellW - 3, cy); }
          else { ctx.textAlign = 'center'; ctx.fillText(fmtQty(tot), half, cy); }
        }
      } else if (d.buyImb.has(p) || d.sellImb.has(p)) {
        ctx.fillStyle = d.buyImb.has(p) ? '#4dd0c0' : '#ff6b6b';
        ctx.fillRect(d.buyImb.has(p) ? cellX + cellW - 3 : cellX, y + 0.5, 3, v.rowH - 1);
      }
    }
    // value-area edges (VAH/VAL) as short gold-blue ticks on the cell's left edge
    if (va && va.vah !== va.val) {
      ctx.fillStyle = '#7fb3ff';
      ctx.fillRect(cellX - 3, rowY(va.vah) + 0.5, 3, 2);
      ctx.fillRect(cellX - 3, rowY(va.val) + v.rowH - 2.5, 3, 2);
    }
    // unfinished auction on the forming bar (closed bars come from the engine overlay)
    if (i === n - 1) {
      ctx.strokeStyle = '#b388ff'; ctx.lineWidth = 2;
      for (const edge of unfinishedEdges(bar, step)) {
        const y = edge === 'high' ? rowY(m.rowOf(bar.h)) : rowY(m.rowOf(bar.l)) + v.rowH;
        ctx.beginPath(); ctx.moveTo(x + 10, Math.round(y) + 0.5); ctx.lineTo(x + bw - 4, Math.round(y) + 0.5); ctx.stroke();
      }
      ctx.lineWidth = 1;
    }
    ctx.fillStyle = C.muted; ctx.textAlign = 'center'; ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.fillText(new Date(bar.t).toTimeString().slice(0, 5), x + bw / 2, mainH - 8);
  });
}

function drawTpo(ctx: CanvasRenderingContext2D, mainW: number, mainH: number, m: OrderFlowModel, v: View, rowY: (p: number) => number) {
  const profiles = tpoProfiles(m.bars, m.step);
  const lw = Math.max(5, Math.min(9, v.rowH * 0.7));
  ctx.font = `${Math.max(8, Math.min(12, v.rowH - 2))}px "JetBrains Mono", Consolas, monospace`;
  ctx.textAlign = 'left';
  let right = mainW - RIGHT_PAD / 2 + v.barOff * 120;
  for (let k = profiles.length - 1; k >= 0 && right > 0; k--) {
    const p = profiles[k];
    let widest = 1;
    for (const l of p.rows.values()) widest = Math.max(widest, l.length);
    const w = widest * lw + 24, x0 = right - w;
    // value area and initial balance
    if (p.vaLow != null && p.vaHigh != null) {
      ctx.fillStyle = '#3d8bfd18';
      ctx.fillRect(x0, rowY(p.vaHigh), w - 12, rowY(p.vaLow) + v.rowH - rowY(p.vaHigh));
    }
    if (p.ibLow != null && p.ibHigh != null) {
      ctx.fillStyle = '#f0a020'; ctx.fillRect(x0 + 2, rowY(p.ibHigh), 3, rowY(p.ibLow) + v.rowH - rowY(p.ibHigh));
    }
    for (const [price, pers] of p.rows) {
      const y = rowY(price);
      if (y > mainH || y + v.rowH < 0) continue;
      if (price === p.poc) { ctx.fillStyle = '#f0c04040'; ctx.fillRect(x0, y, w - 12, v.rowH); }
      pers.sort((a, b) => a - b).forEach((per, i) => {
        const hue = 200 + (per / Math.max(1, p.periods - 1)) * 140;
        if (v.rowH >= 9) { ctx.fillStyle = `hsl(${hue} 70% 65%)`; ctx.fillText(TPO_LETTERS[per % TPO_LETTERS.length], x0 + 8 + i * lw, y + v.rowH / 2); }
        else { ctx.fillStyle = `hsl(${hue} 60% 50%)`; ctx.fillRect(x0 + 8 + i * lw, y + 0.5, lw - 1, Math.max(1, v.rowH - 1)); }
      });
    }
    ctx.fillStyle = C.muted; ctx.textAlign = 'center'; ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.fillText(new Date(p.day).toISOString().slice(5, 10), x0 + w / 2, mainH - 8);
    ctx.textAlign = 'left'; ctx.font = `${Math.max(8, Math.min(12, v.rowH - 2))}px "JetBrains Mono", Consolas, monospace`;
    ctx.strokeStyle = C.grid; ctx.beginPath(); ctx.moveTo(x0 - 0.5, 0); ctx.lineTo(x0 - 0.5, mainH); ctx.stroke();
    right = x0 - 6;
  }
}

function drawAxis(ctx: CanvasRenderingContext2D, mainW: number, mainH: number, m: OrderFlowModel, v: View, nRows: number,
  rowPrice: (i: number) => number, rowY: (p: number) => number, yOf: (p: number) => number, dec: number, every: number) {
  ctx.fillStyle = '#1a1b1e'; ctx.fillRect(mainW, 0, AXIS_W, mainH);
  ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif'; ctx.textAlign = 'right'; ctx.fillStyle = C.muted;
  const y = Math.min(mainH - 9, Math.max(9, yOf(m.last)));
  for (let i = 0; i < nRows; i++) {
    const p = rowPrice(i);
    if (Math.round(p / m.step) % every !== 0) continue;
    const yy = rowY(p) + v.rowH / 2;
    if (yy > 6 && yy < mainH - 6 && Math.abs(yy - y) > 14) ctx.fillText(p.toFixed(dec), mainW + AXIS_W - 6, yy);
  }
  ctx.fillStyle = C.last; ctx.fillRect(mainW, y - 9, AXIS_W, 18);
  ctx.fillStyle = '#fff'; ctx.fillText(m.last.toFixed(dec), mainW + AXIS_W - 6, y);
}

function drawDom(ctx: CanvasRenderingContext2D, x0: number, w: number, mainH: number, m: OrderFlowModel, v: View, nRows: number,
  rowPrice: (i: number) => number, rowY: (p: number) => number) {
  ctx.fillStyle = '#18191c'; ctx.fillRect(x0, 0, w, mainH);
  const g = m.groupedBook();
  const colW = Math.floor(w / 3);
  let maxBook = 1, maxVol = 1;
  const rows: { p: number; bid: number; ask: number; vol: number; y: number }[] = [];
  for (let i = 0; i < nRows; i++) {
    const p = rowPrice(i), y = rowY(p);
    if (y + v.rowH < 0 || y > mainH) continue;
    const pr = m.profile.get(p);
    const r = { p, bid: g.bids.get(p) || 0, ask: g.asks.get(p) || 0, vol: pr ? pr[0] + pr[1] : 0, y };
    maxBook = Math.max(maxBook, r.bid, r.ask); maxVol = Math.max(maxVol, r.vol);
    rows.push(r);
  }
  const [bb, ba] = [m.bids.prices[0], m.asks.prices[0]];
  const bbRow = bb != null ? m.rowOf(bb) : NaN, baRow = ba != null ? m.rowOf(ba) : NaN;
  const text = v.rowH >= 10;
  ctx.font = `${Math.max(8, Math.min(11, v.rowH - 3))}px "JetBrains Mono", Consolas, monospace`;
  for (const r of rows) {
    const hh = Math.max(1, v.rowH - 1);
    if (r.bid > 0) {
      ctx.fillStyle = r.p === bbRow ? '#2f7fd0' : '#1d4f80';
      const bw = (r.bid / maxBook) * (colW - 2);
      ctx.fillRect(x0 + colW - 1 - bw, r.y + 0.5, bw, hh);
      if (text) { ctx.fillStyle = C.text; ctx.textAlign = 'right'; ctx.fillText(fmtQty(r.bid), x0 + colW - 4, r.y + v.rowH / 2); }
    }
    if (r.ask > 0) {
      ctx.fillStyle = r.p === baRow ? '#c0504d' : '#7a2c2c';
      const aw = (r.ask / maxBook) * (colW - 2);
      ctx.fillRect(x0 + colW + 1, r.y + 0.5, aw, hh);
      if (text) { ctx.fillStyle = C.text; ctx.textAlign = 'left'; ctx.fillText(fmtQty(r.ask), x0 + colW + 4, r.y + v.rowH / 2); }
    }
    if (r.vol > 0) {
      const vw = (r.vol / maxVol) * (w - 2 * colW - 4);
      ctx.fillStyle = '#4a5568'; ctx.fillRect(x0 + 2 * colW + 2, r.y + 0.5, vw, hh);
      if (text) { ctx.fillStyle = C.muted; ctx.textAlign = 'left'; ctx.fillText(fmtQty(r.vol), x0 + 2 * colW + 4, r.y + v.rowH / 2); }
    }
  }
  ctx.fillStyle = '#1a1b1e'; ctx.fillRect(x0, 0, w, 16);
  ctx.font = '10px Inter, system-ui, sans-serif'; ctx.fillStyle = C.muted; ctx.textAlign = 'center';
  ctx.fillText('Bids', x0 + colW / 2, 8); ctx.fillText('Asks', x0 + colW * 1.5, 8); ctx.fillText('Traded', x0 + colW * 2.5, 8);
  ctx.fillStyle = '#1a1b1e'; ctx.fillRect(x0, mainH - 16, w, 16);
  ctx.fillStyle = C.muted;
  const bidTot = rows.reduce((a, r) => a + r.bid, 0), askTot = rows.reduce((a, r) => a + r.ask, 0);
  const imb = bidTot + askTot > 0 ? ((bidTot - askTot) / (bidTot + askTot)) * 100 : 0;
  const spread = bb != null && ba != null ? `spread ${fmtQty(ba - bb)} · ` : '';
  ctx.fillText(`${spread}imb ${imb >= 0 ? '+' : ''}${imb.toFixed(0)}% · DOM display only`, x0 + w / 2, mainH - 8);
}

function drawStats(ctx: CanvasRenderingContext2D, mainW: number, y0: number, m: OrderFlowModel, v: View) {
  ctx.fillStyle = '#1a1b1e'; ctx.fillRect(0, y0, mainW + AXIS_W, STATS_H);
  ctx.font = '10px "JetBrains Mono", Consolas, monospace'; ctx.textAlign = 'center';
  const signed = (q: number) => `${q >= 0 ? '+' : '-'}${fmtQty(Math.abs(q))}`;
  const n = m.bars.length, first = Math.floor(v.barOff);
  for (let k = 0; ; k++) {
    const i = n - 1 - first - k;
    if (i < 0) break;
    const x = mainW - RIGHT_PAD / 2 - (k + 1) * v.barW + (v.barOff - first) * v.barW;
    if (x + v.barW < 0) break;
    const b = m.bars[i], cx = x + v.barW / 2, wide = v.barW >= 76;
    ctx.fillStyle = b.delta >= 0 ? C.buy : C.sell;
    ctx.fillText(wide ? `Δ ${signed(b.delta)} (${deltaPct(b) >= 0 ? '+' : ''}${deltaPct(b).toFixed(0)}%)` : `Δ ${signed(b.delta)}`, cx, y0 + 9);
    ctx.fillStyle = C.muted;
    ctx.fillText(wide ? `V ${fmtQty(b.volume)} · ${b.trades} tr` : `V ${fmtQty(b.volume)}`, cx, y0 + 22);
    if (wide) { // intrabar delta extremes: how far buyers/sellers pushed before the close
      ctx.fillStyle = '#7f838c';
      ctx.fillText(`max ${signed(b.max_delta)} min ${signed(b.min_delta)}`, cx, y0 + 35);
    }
    // delta% bar: a quick read of one-sidedness under each cluster
    const pct = Math.abs(deltaPct(b)) / 100;
    ctx.fillStyle = b.delta >= 0 ? C.buy : C.sell;
    ctx.fillRect(cx - (v.barW / 2 - 6) * pct, y0 + STATS_H - 5, (v.barW - 12) * pct, 3);
  }
  ctx.textAlign = 'left'; ctx.fillStyle = C.muted;
  ctx.fillText('Delta', mainW + 6, y0 + 9); ctx.fillText('Volume', mainW + 6, y0 + 22); ctx.fillText('Δ max/min', mainW + 6, y0 + 35);
}

function drawCvd(ctx: CanvasRenderingContext2D, mainW: number, y0: number, m: OrderFlowModel, v: View, mode: Mode, anchor: CvdAnchor = 'utc-day') {
  ctx.fillStyle = '#18191c'; ctx.fillRect(0, y0, mainW + AXIS_W, CVD_H);
  ctx.strokeStyle = '#27292e'; ctx.beginPath(); ctx.moveTo(0, y0 + 0.5); ctx.lineTo(mainW + AXIS_W, y0 + 0.5); ctx.stroke();
  const pts: [number, number][] = [];
  if (mode === 'heatmap') {
    const now = m.nowMs() - v.timeOff;
    for (const [t, c] of m.cvdLine) { const x = mainW - RIGHT_PAD - (now - t) / v.msPerPx; if (x >= -2 && x <= mainW) pts.push([x, c]); }
  } else {
    // CVD anchored like ATAS (session/day start), not visible-bars-only:
    // accumulate from the anchor over all loaded bars, then plot the visible
    // window at its true anchored level. 'visible' keeps the old behaviour.
    const n = m.bars.length, first = Math.floor(v.barOff);
    const visibleIdx: [number, number][] = []; // [x, bar index]
    for (let k = 0; ; k++) {
      const i = n - 1 - first - k;
      if (i < 0) break;
      const x = mainW - RIGHT_PAD / 2 - (k + 1) * v.barW + (v.barOff - first) * v.barW;
      if (x + v.barW < 0) break;
      visibleIdx.push([x + v.barW / 2, i]);
    }
    visibleIdx.reverse();
    if (anchor === 'visible') {
      let cum = 0;
      for (const [x, i] of visibleIdx) { cum += m.bars[i].delta; pts.push([x, cum]); }
    } else {
      const series = cvdFromBars(m.bars, anchor, m.nowMs());
      const byT = new Map(series.map((p) => [p.t, p.cvd]));
      for (const [x, i] of visibleIdx) {
        const c = byT.get(m.bars[i].t);
        if (c !== undefined) pts.push([x, c]);
      }
    }
  }
  ctx.fillStyle = C.muted; ctx.textAlign = 'left'; ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.fillText(mode === 'heatmap' ? `CVD (stream) ${fmtQty(Math.abs(m.cvd)).replace(/^/, m.cvd < 0 ? '-' : '')}` : `CVD (${anchor})${pts.length ? ' ' + fmtQty(Math.abs(pts[pts.length - 1][1])).replace(/^/, pts[pts.length - 1][1] < 0 ? '-' : '') : ''}`, mainW + 6, y0 + 10);
  if (pts.length < 2) return;
  let lo = Infinity, hi = -Infinity;
  for (const [, c] of pts) { lo = Math.min(lo, c); hi = Math.max(hi, c); }
  if (hi - lo < 1e-12) { hi += 1; lo -= 1; }
  const yOf = (c: number) => y0 + 6 + (1 - (c - lo) / (hi - lo)) * (CVD_H - 12);
  ctx.strokeStyle = pts[pts.length - 1][1] >= pts[0][1] ? C.buy : C.sell; ctx.lineWidth = 1.5;
  ctx.beginPath();
  pts.forEach(([x, c], i) => (i ? ctx.lineTo(x, yOf(c)) : ctx.moveTo(x, yOf(c))));
  ctx.stroke(); ctx.lineWidth = 1;
}

function niceTime(ms: number) {
  const steps = [1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 900000, 1800000, 3600000];
  return steps.find((s) => s >= ms) ?? 3600000;
}

/** Smart Tape column: provenance + speed gauge + newest filtered prints. Canvas only, bounded rows. */
function drawTape(ctx: CanvasRenderingContext2D, x0: number, w: number, h: number, m: OrderFlowModel,
  head: string, frozen: TapeEntry[] | null) {
  ctx.save();
  ctx.fillStyle = '#17181b'; ctx.fillRect(x0, 0, w, h);
  ctx.strokeStyle = '#27292e'; ctx.beginPath(); ctx.moveTo(x0 + 0.5, 0); ctx.lineTo(x0 + 0.5, h); ctx.stroke();
  ctx.textBaseline = 'middle';
  const pad = 8, innerW = w - pad * 2;
  // header: provenance first — real venue prints, proxy named, never broker flow
  ctx.fillStyle = '#1d1e22'; ctx.fillRect(x0, 0, w, 52);
  ctx.font = 'bold 11px Inter, system-ui, sans-serif'; ctx.fillStyle = C.text; ctx.textAlign = 'left';
  ctx.fillText(frozen ? 'SMART TAPE — paused' : 'SMART TAPE', x0 + pad, 11);
  ctx.font = '10px Inter, system-ui, sans-serif'; ctx.fillStyle = '#f0c040';
  const words = head.split(' ');
  let line = '', ly = 26;
  for (const word of words) {
    if (ctx.measureText(`${line} ${word}`).width > innerW && line) {
      ctx.fillText(line, x0 + pad, ly); ly += 12; line = word;
      if (ly > 46) break;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line && ly <= 46) ctx.fillText(line, x0 + pad, ly);
  // speed gauge
  const sp = m.tape.speed(m.nowMs());
  const gy = 62;
  ctx.font = '10px "JetBrains Mono", Consolas, monospace'; ctx.fillStyle = C.muted;
  ctx.fillText(`${sp.tps1}/s · avg ${sp.tps5.toFixed(1)}/s · qty ${fmtQty(sp.qps5)}/s`, x0 + pad, gy);
  const ratio = sp.ratio > 0 ? sp.ratio : 0;
  ctx.fillStyle = '#26282d'; ctx.fillRect(x0 + pad, gy + 8, innerW, 6);
  const fill = Math.min(1, ratio / 4);
  ctx.fillStyle = sp.burst ? '#ff9800' : ratio >= 1.5 ? '#f0c040' : C.buy;
  ctx.fillRect(x0 + pad, gy + 8, innerW * fill, 6);
  const bigTxt = m.bigTrade > 0 ? `big ≥${fmtQty(m.bigTrade)} · huge ≥${fmtQty(m.bigTrade * 3)}` : 'big size unknown yet';
  ctx.fillStyle = C.muted; ctx.fillText(bigTxt, x0 + pad, gy + 24);
  // ratio on its own line end — sharing the speed line overlapped at tape width
  ctx.fillStyle = sp.burst ? '#ff9800' : C.muted; ctx.textAlign = 'right';
  ctx.fillText(sp.burst ? `BURST ×${ratio.toFixed(1)}` : ratio > 0 ? `×${ratio.toFixed(1)}` : 'warming up', x0 + w - pad, gy);
  ctx.textAlign = 'left';
  // column heads
  const top = gy + 38, rowH = 17;
  ctx.fillStyle = C.muted; ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.fillText('time', x0 + pad, top - 8);
  ctx.textAlign = 'right';
  ctx.fillText('price', x0 + w - 118, top - 8);
  ctx.fillText('qty', x0 + w - 52, top - 8);
  ctx.fillText('×big', x0 + w - pad, top - 8);
  ctx.textAlign = 'left';
  const dec = decimalsFor(m.step);
  const rows = frozen ?? m.tape.visible(Math.ceil((h - top) / rowH) + 2);
  if (!rows.length) {
    ctx.fillStyle = C.muted; ctx.font = '11px Inter, system-ui, sans-serif';
    ctx.fillText('No prints pass the filter yet.', x0 + pad, top + 12);
    ctx.fillText('Lower Min, or wait for a big print.', x0 + pad, top + 28);
  }
  ctx.font = '11px "JetBrains Mono", Consolas, monospace';
  rows.forEach((e, i) => {
    const y = top + i * rowH;
    if (y + rowH > h) return;
    const c = e.buy ? C.buy : C.sell;
    // intensity by size multiple; absorption gets a gold frame, huge a solid side bar
    const a = e.huge ? 0.34 : e.big ? 0.2 : 0.07;
    ctx.fillStyle = e.buy ? `rgba(38,166,154,${a})` : `rgba(239,83,80,${a})`;
    ctx.fillRect(x0 + 2, y, w - 4, rowH - 2);
    ctx.fillStyle = c; ctx.fillRect(x0 + 2, y, e.huge ? 4 : 2, rowH - 2);
    if (e.absorption) { ctx.strokeStyle = '#f0c040'; ctx.strokeRect(x0 + 2.5, y + 0.5, w - 5, rowH - 3); }
    const cy = y + rowH / 2 - 1;
    ctx.fillStyle = C.muted; ctx.textAlign = 'left';
    ctx.fillText(new Date(e.t).toTimeString().slice(0, 8), x0 + pad + 2, cy);
    ctx.textAlign = 'right'; ctx.fillStyle = C.text;
    ctx.fillText(e.price.toFixed(dec), x0 + w - 118, cy);
    ctx.fillStyle = c;
    ctx.font = `${e.big ? 'bold ' : ''}11px "JetBrains Mono", Consolas, monospace`;
    ctx.fillText(fmtQty(e.qty) + (e.n > 1 ? ` ×${e.n}` : ''), x0 + w - 52, cy);
    ctx.font = '11px "JetBrains Mono", Consolas, monospace';
    ctx.fillStyle = e.huge ? '#ff9800' : e.big ? C.text : C.muted;
    ctx.fillText(e.mult > 0 ? e.mult.toFixed(1) : '—', x0 + w - pad, cy);
    if (e.absorption || e.huge) {
      ctx.textAlign = 'left'; ctx.font = 'bold 9px Inter, system-ui, sans-serif';
      ctx.fillStyle = e.absorption ? '#f0c040' : '#ff9800';
      ctx.fillText(e.absorption ? 'ABS?' : 'HUGE', x0 + pad + 62, cy);
      ctx.font = '11px "JetBrains Mono", Consolas, monospace';
    }
  });
  ctx.restore();
}

/** ATAS-style volume-profile column: bid/ask split bars per price row, POC row
 *  gold, value-area rows brighter. Left column grows rightward from the edge,
 *  right column grows leftward toward the chart. Canvas only. */
function drawProfileColumn(ctx: CanvasRenderingContext2D, x0: number, w: number, mainH: number,
  prof: VolumeProfile, rowY: (p: number) => number, rowH: number, side: 'left' | 'right', label: string) {
  ctx.save();
  ctx.fillStyle = '#17181b'; ctx.fillRect(x0, 0, w, mainH);
  ctx.strokeStyle = '#27292e';
  ctx.beginPath();
  ctx.moveTo(side === 'left' ? x0 + w - 0.5 : x0 + 0.5, 0);
  ctx.lineTo(side === 'left' ? x0 + w - 0.5 : x0 + 0.5, mainH);
  ctx.stroke();
  ctx.fillStyle = '#1d1e22'; ctx.fillRect(x0, 0, w, 16);
  ctx.font = 'bold 10px Inter, system-ui, sans-serif'; ctx.fillStyle = C.muted; ctx.textAlign = 'center';
  ctx.fillText(label, x0 + w / 2, 8);
  if (!prof.rows.length || prof.maxRow <= 0) {
    ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.fillText('no volume', x0 + w / 2, 30);
    ctx.fillText('yet', x0 + w / 2, 43);
    ctx.restore();
    return;
  }
  const inner = w - 8;
  for (const r of prof.rows) {
    const y = rowY(r.price);
    if (y + rowH < 0 || y > mainH) continue;
    const hh = Math.max(1, rowH - 1);
    const inVa = prof.vah != null && prof.val != null && r.price >= prof.val && r.price <= prof.vah;
    const isPoc = r.price === prof.poc;
    const totW = Math.max(1, (r.total / prof.maxRow) * inner);
    const bidW = r.total > 0 ? totW * (r.bid / r.total) : 0;
    const askW = totW - bidW;
    const baseX = side === 'left' ? x0 + 4 : x0 + w - 4 - totW;
    const a = isPoc ? 0.95 : inVa ? 0.75 : 0.38;
    ctx.fillStyle = `rgba(239,83,80,${a})`;
    ctx.fillRect(baseX, y + 0.5, bidW, hh);
    ctx.fillStyle = `rgba(38,166,154,${a})`;
    ctx.fillRect(baseX + bidW, y + 0.5, askW, hh);
    if (isPoc) {
      ctx.strokeStyle = C.poc; ctx.lineWidth = 1.5;
      ctx.strokeRect(baseX + 0.5, y + 1, totW - 1, Math.max(1, rowH - 2));
      ctx.lineWidth = 1;
    }
  }
  // footer: total volume in profile
  ctx.fillStyle = '#1d1e22'; ctx.fillRect(x0, mainH - 16, w, 16);
  ctx.font = '10px "JetBrains Mono", Consolas, monospace'; ctx.fillStyle = C.muted; ctx.textAlign = 'center';
  ctx.fillText(`Σ ${fmtQty(prof.total)}`, x0 + w / 2, mainH - 8);
  ctx.restore();
}

/** Delta subpanel under CVD (ATAS): per-bar delta histogram, green/red bars
 *  around a zero line; heatmap mode buckets CVD diffs into time columns. */
function drawDeltaPanel(ctx: CanvasRenderingContext2D, mainW: number, y0: number, m: OrderFlowModel, v: View, mode: Mode) {
  ctx.fillStyle = '#151619'; ctx.fillRect(0, y0, mainW + AXIS_W, DELTA_H);
  ctx.strokeStyle = '#27292e'; ctx.beginPath(); ctx.moveTo(0, y0 + 0.5); ctx.lineTo(mainW + AXIS_W, y0 + 0.5); ctx.stroke();
  const bars: { x: number; w: number; d: number }[] = [];
  if (mode === 'heatmap') {
    const now = m.nowMs() - v.timeOff;
    const bucketMs = Math.max(1000, v.msPerPx * 14);
    const buckets = new Map<number, number>();
    for (let i = 1; i < m.cvdLine.length; i++) {
      const [t, c] = m.cvdLine[i];
      const x = mainW - RIGHT_PAD - (now - t) / v.msPerPx;
      if (x < -20 || x > mainW) continue;
      const b = Math.floor(t / bucketMs);
      buckets.set(b, (buckets.get(b) || 0) + (c - m.cvdLine[i - 1][1]));
    }
    for (const [b, d] of buckets) {
      const x = mainW - RIGHT_PAD - (now - b * bucketMs) / v.msPerPx;
      bars.push({ x: x - 6, w: 12, d });
    }
  } else {
    const n = m.bars.length, first = Math.floor(v.barOff);
    for (let k = 0; ; k++) {
      const i = n - 1 - first - k;
      if (i < 0) break;
      const x = mainW - RIGHT_PAD / 2 - (k + 1) * v.barW + (v.barOff - first) * v.barW;
      if (x + v.barW < 0) break;
      bars.push({ x: x + 6, w: Math.max(3, v.barW - 12), d: m.bars[i].delta });
    }
  }
  ctx.fillStyle = C.muted; ctx.textAlign = 'left'; ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.fillText('Delta', mainW + 6, y0 + 10);
  if (!bars.length) return;
  const max = Math.max(1e-9, ...bars.map((b) => Math.abs(b.d)));
  const midY = y0 + DELTA_H / 2;
  ctx.strokeStyle = '#33363d';
  ctx.beginPath(); ctx.moveTo(0, midY + 0.5); ctx.lineTo(mainW, midY + 0.5); ctx.stroke();
  for (const b of bars) {
    const hgt = Math.max(1, (Math.abs(b.d) / max) * (DELTA_H / 2 - 4));
    ctx.fillStyle = b.d >= 0 ? C.buy : C.sell;
    ctx.fillRect(b.x, b.d >= 0 ? midY - hgt : midY + 1, b.w, hgt);
  }
}
