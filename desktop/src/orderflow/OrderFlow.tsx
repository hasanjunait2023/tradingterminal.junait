// Order flow panel: depth heatmap with trade bubbles, footprint (bid x ask) bars, DOM ladder,
// session volume at price and cumulative delta. One canvas, redrawn on animation frames only when
// something changed, so it stays smooth with a fast stream.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, onEvent, watchOrderFlow } from '../lib/api';
import { toast, useApp } from '../lib/store';
import { bannerText, loadMappings, resolveFollow, type OfMapping } from './symbolMap';
import { MappingTable } from './MappingTable';
import { OrderFlowModel, TPO_LETTERS, decimalsFor, fmtQty, heatPalette, imbalances, percentile, tpoProfiles, type FpBar } from './model';
import { FX_DEFAULT, drawFootprintOverlay, drawWalls, type FxSettings } from './analytics';
import { FlowTools, useFx } from './FlowTools';
import { ReplayBar } from './ReplayBar';
import { parseTapeSettings, tapeLabel, type TapeEntry, type TapeSettings } from './smartTape';

type Mode = 'heatmap' | 'footprint' | 'tpo';
const TFS: [string, number][] = [['5s', 5000], ['15s', 15000], ['30s', 30000], ['1m', 60000], ['5m', 300000], ['15m', 900000]];
const AXIS_W = 66, DOM_W = 210, TAPE_W = 248, CVD_H = 60, STATS_H = 34, RIGHT_PAD = 36;
const LUT = heatPalette();
const C = { bg: '#151619', grid: '#1f2125', text: '#e3e5e9', muted: '#7f838c', buy: '#26a69a', sell: '#ef5350', poc: '#f0c040', last: '#3d8bfd' };

interface View { rowH: number; center: number; follow: boolean; msPerPx: number; timeOff: number; barW: number; barOff: number }

export function OrderFlowPanel() {
  const [source, setSource] = useState(() => localStorage.getItem('tt.of.src') || 'binance-futures');
  const [symbol, setSymbol] = useState(() => localStorage.getItem('tt.of.sym') || 'BTCUSDT');
  const [symInput, setSymInput] = useState(symbol);
  const [tf, setTf] = useState(() => Number(localStorage.getItem('tt.of.tf')) || 60000);
  const [step, setStep] = useState(() => localStorage.getItem('tt.of.step') || 'auto');
  const [mode, setMode] = useState<Mode>(() => (localStorage.getItem('tt.of.mode') as Mode) || 'heatmap');
  const [showDom, setShowDom] = useState(true);
  const [showTape, setShowTape] = useState(() => localStorage.getItem('tt.of.tape.on') !== '0');
  const [tapeCfg, setTapeCfg] = useState<TapeSettings>(() => parseTapeSettings(localStorage.getItem('tt.of.tape')));
  const [tapePaused, setTapePaused] = useState(false);
  const [sources, setSources] = useState<{ id: string; label: string }[]>([]);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [streamKey, setStreamKey] = useState('');
  const [fx, setFx] = useFx();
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
  const saveMappings = (rows: OfMapping[] | null) => {
    if (rows === null) { localStorage.removeItem('tt.of.map'); setMappings(loadMappings(null)); }
    else { localStorage.setItem('tt.of.map', JSON.stringify(rows)); setMappings(rows); }
  };
  const pickManual = (src: string, sym: string) => { setFollow(false); setSource(src); setSymbol(sym); setSymInput(sym); };

  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const model = useRef(new OrderFlowModel());
  const view = useRef<View>({ rowH: 14, center: NaN, follow: true, msPerPx: 250, timeOff: 0, barW: 110, barOff: 0 });
  const tapeProxyFor = following && resolution.kind === 'mapped' && resolution.mapping.proxy ? resolution.chart : null;
  const tapeHead = tapeLabel(effSource || source, effSymbol || symbol, tapeProxyFor);
  const ui = useRef({
    mode, showDom, showTape, tapeHead, dirty: true, hover: null as null | { x: number; y: number }, fx,
    tapeFrozen: null as TapeEntry[] | null,
  });
  ui.current.mode = mode; ui.current.showDom = showDom; ui.current.showTape = showTape;
  ui.current.tapeHead = tapeHead; ui.current.fx = fx; ui.current.dirty = true;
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
    localStorage.setItem('tt.of.follow', follow ? '1' : '0');
    localStorage.setItem('tt.of.tape.on', showTape ? '1' : '0');
    localStorage.setItem('tt.of.tape', JSON.stringify(tapeCfg));
  }, [source, symbol, tf, step, mode, follow, showTape, tapeCfg]);

  useEffect(() => { api('/orderflow/sources').then(setSources).catch(() => {}); }, []);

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
      .catch((e) => { if (!cancelled) { setStatus('error'); toast(`Order flow: ${(e as Error).message}`, 'bad'); } })
      .finally(() => { if (!cancelled) setBusy(false); });
    const off = onEvent((e) => {
      if (e.type === 'of' && model.current.apply(e)) {
        ui.current.dirty = true;
        if (e.status) setStatus(e.status);
      } else if (e.type === 'engine_connected' && key) {
        // engine restarted: the stream is gone there, reopen it
        api('/orderflow/open', { json: { source: effSource, symbol: effSymbol, bar_ms: tf, step: stepNum } }).then((st) => { model.current.load(st); }).catch(() => {});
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
    let raf = 0, lastDraw = 0, w = 0, h = 0, dpr = 1;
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
    const loop = (ts: number) => {
      raf = requestAnimationFrame(loop);
      if (w < 50 || h < 50) return;
      const live = (ui.current.mode === 'heatmap' && ts - lastDraw > 100) // time axis moves on its own
        || (ui.current.showTape && !ui.current.tapeFrozen && ts - lastDraw > 250); // tape speed decays
      if (!ui.current.dirty && !live) return;
      ui.current.dirty = false; lastDraw = ts;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw(ctx, off, offCtx, w, h, model.current, view.current, ui.current.mode, ui.current.showDom, ui.current.hover, ui.current.fx, ui.current.showTape, ui.current.tapeHead, ui.current.tapeFrozen);
    };
    raf = requestAnimationFrame(loop);

    // Interaction: wheel zooms price rows, shift+wheel zooms time, drag pans, double-click follows again.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = view.current, f = e.deltaY > 0 ? 1 / 1.12 : 1.12;
      if (e.shiftKey || e.ctrlKey) {
        if (ui.current.mode === 'heatmap') v.msPerPx = Math.min(60000, Math.max(20, v.msPerPx / f));
        else if (ui.current.mode === 'footprint') v.barW = Math.min(260, Math.max(24, v.barW * f));
      } else v.rowH = Math.min(48, Math.max(3, v.rowH * f));
      ui.current.dirty = true;
    };
    let drag: null | { x: number; y: number; center: number; timeOff: number; barOff: number } = null;
    const onDown = (e: MouseEvent) => { const v = view.current; drag = { x: e.clientX, y: e.clientY, center: v.center, timeOff: v.timeOff, barOff: v.barOff }; };
    const onMove = (e: MouseEvent) => {
      const r = cv.getBoundingClientRect();
      ui.current.hover = { x: e.clientX - r.left, y: e.clientY - r.top };
      if (drag) {
        const v = view.current, m = model.current;
        const dy = e.clientY - drag.y, dx = e.clientX - drag.x;
        if (Math.abs(dy) > 3) { v.follow = false; v.center = drag.center + (dy / v.rowH) * m.step; }
        if (ui.current.mode === 'heatmap') v.timeOff = Math.max(0, drag.timeOff + dx * v.msPerPx);
        else v.barOff = Math.max(0, drag.barOff + dx / v.barW);
      }
      ui.current.dirty = true;
    };
    const onUp = () => { drag = null; };
    const onLeave = () => { ui.current.hover = null; ui.current.dirty = true; drag = null; };
    const onDbl = () => { const v = view.current; v.follow = true; v.center = NaN; v.timeOff = 0; v.barOff = 0; ui.current.dirty = true; };
    cv.addEventListener('wheel', onWheel, { passive: false });
    cv.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    cv.addEventListener('mouseleave', onLeave);
    cv.addEventListener('dblclick', onDbl);
    return () => {
      cancelAnimationFrame(raf); ro.disconnect();
      cv.removeEventListener('wheel', onWheel); cv.removeEventListener('mousedown', onDown);
      window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp);
      cv.removeEventListener('mouseleave', onLeave); cv.removeEventListener('dblclick', onDbl);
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
          <input value={following && effSymbol ? effSymbol : symInput} onChange={(e) => { if (follow) setFollow(false); setSymInput(e.target.value.toUpperCase()); }} style={{ width: 110 }} title="Flow symbol, e.g. GC or BTCUSDT (typing + Enter turns Follow chart off)" />
        </form>
        <button className={showMap ? 'on' : ''} onClick={() => setShowMap(!showMap)} title="Edit the chart-symbol to order-flow mapping table">Mapping</button>
        <select value={tf} onChange={(e) => setTf(Number(e.target.value))} title="Footprint bar length">
          {TFS.map(([l, ms]) => <option key={ms} value={ms}>{l}</option>)}
        </select>
        <input value={step} onChange={(e) => setStep(e.target.value)} onBlur={(e) => { const v = e.target.value.trim(); setStep(v === '' || !(Number(v) > 0) ? 'auto' : v); }} style={{ width: 64 }} title="Row size in price units, or auto" />
        <div className="ws-switch">
          <button className={mode === 'heatmap' ? 'on' : ''} onClick={() => setMode('heatmap')}>Heatmap</button>
          <button className={mode === 'footprint' ? 'on' : ''} onClick={() => setMode('footprint')}>Footprint</button>
          <button className={mode === 'tpo' ? 'on' : ''} onClick={() => setMode('tpo')} title="Market profile: one letter per 30 minutes at each price traded">TPO</button>
        </div>
        <FlowTools fx={fx} setFx={setFx} streamKey={streamKey} model={model.current} markDirty={markDirty} />
        <button className={showDom ? 'on' : ''} onClick={() => setShowDom(!showDom)} title="Show the DOM ladder (display only — clicking it never places an order)">DOM · display only</button>
        <button className={showTape ? 'on' : ''} onClick={() => setShowTape(!showTape)} title="Smart Tape: filtered time & sales — clustered big prints, absorption hints, tape speed (ATAS-style)">Smart tape</button>
        <span className={tone} title={model.current.detail}>{busy ? 'loading…' : status}</span>
        <span className="muted of-hint">Wheel: price zoom · Shift+wheel: time zoom · drag: pan · double-click: follow</span>
      </div>
      {following && resolution.kind === 'mapped' && resolution.mapping.proxy
        ? <div className="of-banner" role="note">⚠ {bannerText(resolution)}</div> : null}
      {following && resolution.kind === 'unmapped'
        ? <div className="of-banner of-banner-bad" role="note">{resolution.message}</div> : null}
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
          <button className={tapePaused ? 'on' : ''} onClick={toggleTapePause} title="Freeze the tape display (the stream keeps recording underneath)">{tapePaused ? '▶ live' : '❚❚ pause'}</button>
          {tapePaused ? <span className="warn">paused — display frozen</span> : null}
        </div>
      ) : null}
      <ReplayBar source={effSource} symbol={effSymbol} streamKey={streamKey} model={model.current} onReplay={openReplay} onExit={exitReplay} markDirty={markDirty} />
      <div className="of-canvas" ref={host}><canvas ref={canvas} /></div>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------
function draw(ctx: CanvasRenderingContext2D, off: HTMLCanvasElement, offCtx: CanvasRenderingContext2D,
  w: number, h: number, m: OrderFlowModel, v: View, mode: Mode, showDom: boolean, hover: { x: number; y: number } | null,
  fx: FxSettings = FX_DEFAULT, showTape = false, tapeHead = '', tapeFrozen: TapeEntry[] | null = null) {
  const domW = showDom ? DOM_W : 0;
  const tapeW = showTape && w > 760 ? TAPE_W : 0; // never squeeze the chart out for the tape
  const mainW = w - AXIS_W - domW - tapeW;
  const statsH = mode === 'footprint' ? STATS_H : 0;
  const mainH = h - CVD_H - statsH;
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
  // keep the last price in the middle band while following
  if (!isFinite(v.center)) v.center = m.rowOf(m.last) + step / 2;
  const yOf = (p: number) => mainH / 2 - ((p - v.center) / step) * v.rowH;
  if (v.follow) {
    const y = yOf(m.last);
    if (y < mainH * 0.2 || y > mainH * 0.8) v.center = m.rowOf(m.last) + step / 2;
  }
  const rowsHalf = Math.ceil(mainH / 2 / v.rowH) + 1;
  const topRow = m.rowOf(v.center + rowsHalf * step);
  const nRows = rowsHalf * 2 + 1;
  const rowPrice = (i: number) => Math.round((topRow - i * step) * 1e10) / 1e10; // i=0 is the top row
  const rowY = (p: number) => yOf(p + step); // top edge of the row whose low edge is p

  ctx.save();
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
  if (mode === 'heatmap') drawHeatmap(ctx, off, offCtx, mainW, mainH, m, v, topRow, nRows, rowY);
  else if (mode === 'tpo') drawTpo(ctx, mainW, mainH, m, v, rowY);
  else drawFootprint(ctx, mainW, mainH, m, v, rowY, dec);
  if (mode === 'footprint') {
    const n = m.bars.length, first = Math.floor(v.barOff), bw = v.barW;
    const xOfIndex = (i: number) => mainW - RIGHT_PAD / 2 - (n - first - i) * bw + (v.barOff - first) * bw;
    drawFootprintOverlay(ctx, { mainW, mainH, rowH: v.rowH, barW: bw, xOfIndex, rowY }, m.bars, m.analytics, fx);
  }
  if (fx.walls && m.analytics && mode !== 'tpo') drawWalls(ctx, mainW, mainH, rowY, v.rowH, m.analytics.walls, fmtQty);
  // last price line
  const ly = Math.round(yOf(m.last)) + 0.5;
  ctx.strokeStyle = C.last; ctx.setLineDash([4, 3]);
  ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(mainW, ly); ctx.stroke(); ctx.setLineDash([]);
  ctx.restore();

  drawAxis(ctx, mainW, mainH, m, v, nRows, rowPrice, rowY, yOf, dec, every);
  if (showDom) drawDom(ctx, mainW + AXIS_W, domW, mainH, m, v, nRows, rowPrice, rowY);
  if (tapeW) drawTape(ctx, w - tapeW, tapeW, h, m, tapeHead, tapeFrozen);
  if (mode === 'footprint') drawStats(ctx, mainW, mainH, m, v);
  drawCvd(ctx, mainW, mainH + statsH, m, v, mode);

  if (hover && hover.x < mainW && hover.y < mainH) {
    const p = m.rowOf(v.center + ((mainH / 2 - hover.y) / v.rowH) * step);
    ctx.strokeStyle = '#ffffff30';
    ctx.beginPath(); ctx.moveTo(0, hover.y + 0.5); ctx.lineTo(mainW, hover.y + 0.5); ctx.moveTo(hover.x + 0.5, 0); ctx.lineTo(hover.x + 0.5, mainH); ctx.stroke();
    const vol = m.profile.get(p);
    const g = m.groupedBook();
    const txt = `${p.toFixed(dec)}  book ${fmtQty(g.bids.get(p) || g.asks.get(p) || 0)}  traded ${vol ? fmtQty(vol[0] + vol[1]) : '0'}`;
    ctx.fillStyle = '#000000b0'; ctx.fillRect(6, 6, ctx.measureText(txt).width + 12, 20);
    ctx.fillStyle = C.text; ctx.textAlign = 'left'; ctx.fillText(txt, 12, 16);
  }
}

function drawHeatmap(ctx: CanvasRenderingContext2D, off: HTMLCanvasElement, offCtx: CanvasRenderingContext2D,
  mainW: number, mainH: number, m: OrderFlowModel, v: View, topRow: number, nRows: number, rowY: (p: number) => number) {
  const now = m.nowMs() - v.timeOff;
  const xOf = (t: number) => mainW - RIGHT_PAD - (now - t) / v.msPerPx;
  const step = m.step;
  // visible columns
  let i0 = m.heat.length;
  while (i0 > 0 && xOf(m.heat[i0 - 1].t) > -4) i0--;
  const cols = m.heat.slice(i0).filter((c) => xOf(c.t) < mainW);
  if (cols.length) {
    const sample: number[] = [];
    for (let k = Math.max(0, cols.length - 120); k < cols.length; k++) for (const s of cols[k].sizes) if (s > 0) sample.push(s);
    const scale = percentile(sample, 0.97);
    if (off.width !== cols.length || off.height !== nRows) { off.width = cols.length; off.height = nRows; }
    const img = offCtx.createImageData(cols.length, nRows);
    const data = img.data;
    cols.forEach((c, x) => {
      for (let j = 0; j < c.sizes.length; j++) {
        const s = c.sizes[j];
        if (!(s > 0)) continue;
        const p = c.base + j * c.step;
        const r = Math.round((topRow - p) / step);
        if (r < 0 || r >= nRows) continue;
        const k = Math.min(255, Math.floor(Math.pow(Math.min(1, s / scale), 0.6) * 255));
        const o = (r * cols.length + x) * 4, l = k * 4;
        data[o] = LUT[l]; data[o + 1] = LUT[l + 1]; data[o + 2] = LUT[l + 2]; data[o + 3] = LUT[l + 3];
      }
    });
    offCtx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const yTop = rowY(topRow);
    for (let x = 0; x < cols.length; x++) {
      const x0 = xOf(cols[x].t);
      const x1 = x + 1 < cols.length ? xOf(cols[x + 1].t) : Math.min(mainW - RIGHT_PAD, x0 + m.heatEveryMs / v.msPerPx);
      if (x1 - x0 > 0) ctx.drawImage(off, x, 0, 1, nRows, x0, yTop, Math.max(1, x1 - x0), nRows * v.rowH);
    }
  }
  // trade bubbles
  const qtys = m.dots.slice(-800).map((d) => d.qty);
  const ref = m.bigTrade > 0 ? m.bigTrade : percentile(qtys, 0.98);
  for (const d of m.dots) {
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

function drawFootprint(ctx: CanvasRenderingContext2D, mainW: number, mainH: number, m: OrderFlowModel, v: View,
  rowY: (p: number) => number, dec: number) {
  const step = m.step, bw = v.barW;
  const n = m.bars.length;
  const first = Math.floor(v.barOff);
  const visible: { bar: FpBar; x: number }[] = [];
  for (let k = 0; ; k++) {
    const i = n - 1 - first - k;
    if (i < 0) break;
    const x = mainW - RIGHT_PAD / 2 - (k + 1) * bw + (v.barOff - first) * bw;
    if (x + bw < 0) break;
    visible.push({ bar: m.bars[i], x });
  }
  let maxRow = 1;
  for (const { bar } of visible) for (let j = 0; j + 2 < bar.rows.length; j += 3) maxRow = Math.max(maxRow, bar.rows[j + 1] + bar.rows[j + 2]);
  const showText = v.rowH >= 11;
  const fontPx = Math.max(8, Math.min(12, v.rowH - 3));
  ctx.font = `${fontPx}px "JetBrains Mono", Consolas, monospace`;
  for (const { bar, x } of visible) {
    const { buy, sell } = imbalances(bar, step);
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
      const tot = bid + ask, a = 0.12 + 0.55 * (tot / maxRow);
      ctx.fillStyle = ask >= bid ? `rgba(38,166,154,${a})` : `rgba(239,83,80,${a})`;
      ctx.fillRect(cellX, y + 0.5, cellW, v.rowH - 1);
      if (bar.poc === p) { ctx.strokeStyle = C.poc; ctx.lineWidth = 1; ctx.strokeRect(cellX + 0.5, y + 1, cellW - 1, v.rowH - 2); }
      if (showText) {
        const half = cellX + cellW / 2;
        ctx.textAlign = 'right'; ctx.fillStyle = sell.has(p) ? '#ff6b6b' : C.text;
        ctx.font = `${sell.has(p) ? 'bold ' : ''}${fontPx}px "JetBrains Mono", Consolas, monospace`;
        ctx.fillText(fmtQty(bid), half - 4, y + v.rowH / 2);
        ctx.fillStyle = C.muted; ctx.textAlign = 'center'; ctx.font = `${fontPx}px "JetBrains Mono", Consolas, monospace`;
        ctx.fillText('x', half, y + v.rowH / 2);
        ctx.textAlign = 'left'; ctx.fillStyle = buy.has(p) ? '#4dd0c0' : C.text;
        ctx.font = `${buy.has(p) ? 'bold ' : ''}${fontPx}px "JetBrains Mono", Consolas, monospace`;
        ctx.fillText(fmtQty(ask), half + 4, y + v.rowH / 2);
      } else if (buy.has(p) || sell.has(p)) {
        ctx.fillStyle = buy.has(p) ? '#4dd0c0' : '#ff6b6b';
        ctx.fillRect(buy.has(p) ? cellX + cellW - 3 : cellX, y + 0.5, 3, v.rowH - 1);
      }
    }
    ctx.fillStyle = C.muted; ctx.textAlign = 'center'; ctx.font = '10px Inter, system-ui, sans-serif';
    ctx.fillText(new Date(bar.t).toTimeString().slice(0, 5), x + bw / 2, mainH - 8);
  }
  void dec;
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
  ctx.fillStyle = C.muted; ctx.fillText('DOM · display only', x0 + w / 2, mainH - 8);
}

function drawStats(ctx: CanvasRenderingContext2D, mainW: number, y0: number, m: OrderFlowModel, v: View) {
  ctx.fillStyle = '#1a1b1e'; ctx.fillRect(0, y0, mainW + AXIS_W, STATS_H);
  ctx.font = '10px "JetBrains Mono", Consolas, monospace'; ctx.textAlign = 'center';
  const n = m.bars.length, first = Math.floor(v.barOff);
  for (let k = 0; ; k++) {
    const i = n - 1 - first - k;
    if (i < 0) break;
    const x = mainW - RIGHT_PAD / 2 - (k + 1) * v.barW + (v.barOff - first) * v.barW;
    if (x + v.barW < 0) break;
    const b = m.bars[i];
    ctx.fillStyle = b.delta >= 0 ? C.buy : C.sell;
    ctx.fillText(`Δ ${b.delta >= 0 ? '+' : ''}${fmtQty(Math.abs(b.delta)).replace(/^/, b.delta < 0 ? '-' : '')}`, x + v.barW / 2, y0 + 10);
    ctx.fillStyle = C.muted;
    ctx.fillText(`V ${fmtQty(b.volume)}`, x + v.barW / 2, y0 + 24);
  }
  ctx.textAlign = 'left'; ctx.fillStyle = C.muted;
  ctx.fillText('Delta', mainW + 6, y0 + 10); ctx.fillText('Volume', mainW + 6, y0 + 24);
}

function drawCvd(ctx: CanvasRenderingContext2D, mainW: number, y0: number, m: OrderFlowModel, v: View, mode: Mode) {
  ctx.fillStyle = '#18191c'; ctx.fillRect(0, y0, mainW + AXIS_W, CVD_H);
  ctx.strokeStyle = '#27292e'; ctx.beginPath(); ctx.moveTo(0, y0 + 0.5); ctx.lineTo(mainW + AXIS_W, y0 + 0.5); ctx.stroke();
  const pts: [number, number][] = [];
  if (mode === 'heatmap') {
    const now = m.nowMs() - v.timeOff;
    for (const [t, c] of m.cvdLine) { const x = mainW - RIGHT_PAD - (now - t) / v.msPerPx; if (x >= -2 && x <= mainW) pts.push([x, c]); }
  } else {
    const n = m.bars.length, first = Math.floor(v.barOff);
    let cum = 0;
    const seq: [number, number][] = [];
    for (let k = 0; ; k++) {
      const i = n - 1 - first - k;
      if (i < 0) break;
      const x = mainW - RIGHT_PAD / 2 - (k + 1) * v.barW + (v.barOff - first) * v.barW;
      if (x + v.barW < 0) break;
      seq.push([x + v.barW / 2, m.bars[i].delta]);
    }
    seq.reverse();
    for (const [x, d] of seq) { cum += d; pts.push([x, cum]); }
  }
  ctx.fillStyle = C.muted; ctx.textAlign = 'left'; ctx.font = '10px Inter, system-ui, sans-serif';
  ctx.fillText(mode === 'heatmap' ? `CVD ${fmtQty(Math.abs(m.cvd)).replace(/^/, m.cvd < 0 ? '-' : '')}` : 'Cum. delta (visible)', mainW + 6, y0 + 10);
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
  ctx.fillText(frozen ? 'SMART TAPE ❚❚ paused' : 'SMART TAPE', x0 + pad, 11);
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
  ctx.fillText(`speed ${sp.tps1}/s · avg5 ${sp.tps5.toFixed(1)}/s · qty5 ${fmtQty(sp.qps5)}/s`, x0 + pad, gy);
  const ratio = sp.ratio > 0 ? sp.ratio : 0;
  ctx.fillStyle = '#26282d'; ctx.fillRect(x0 + pad, gy + 8, innerW, 6);
  const fill = Math.min(1, ratio / 4);
  ctx.fillStyle = sp.burst ? '#ff9800' : ratio >= 1.5 ? '#f0c040' : C.buy;
  ctx.fillRect(x0 + pad, gy + 8, innerW * fill, 6);
  ctx.fillStyle = sp.burst ? '#ff9800' : C.muted; ctx.textAlign = 'right';
  ctx.fillText(sp.burst ? `BURST ×${ratio.toFixed(1)}` : ratio > 0 ? `×${ratio.toFixed(1)} normal` : 'warming up', x0 + w - pad, gy);
  ctx.textAlign = 'left';
  const bigTxt = m.bigTrade > 0 ? `big ≥ ${fmtQty(m.bigTrade)} · huge ≥ ${fmtQty(m.bigTrade * 3)}` : 'big size unknown yet — showing clustered prints';
  ctx.fillStyle = C.muted; ctx.fillText(bigTxt, x0 + pad, gy + 24);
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
