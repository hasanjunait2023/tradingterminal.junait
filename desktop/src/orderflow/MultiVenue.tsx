// Multi-venue liquidity: resting size across Binance, Bybit and OKX (spot and perps) on one heatmap,
// with spot-vs-perp cumulative delta underneath. Venues switch on and off instantly; the engine keeps
// all of them streaming while this panel is open (a keepalive every 15 s).
import { useEffect, useRef, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { toast, useApp } from '../lib/store';
import { bannerText, loadMappings, resolveVenueFollow } from './symbolMap';
import { decimalsFor, fmtQty, heatPalette, percentile } from './model';
import './orderflow-extra.css';
import { StaleNote, loadError } from '../panels/PanelState';
import { MultiVenueModel, VENUE_COLORS, cvdSplit, cvdSummary, rowBreakdown, sumColumn } from './venues';
import { clampRowH, makePriceScale, sharedPriceScale, snapCenter, syncScaleView, type ScaleView } from './priceScale';

const LUT = heatPalette();
const AXIS_W = 70, RIGHT_PAD = 30;
let CVD_H = 90; // set per frame: about a quarter of the panel, 60-110 px
const C = { bg: '#151619', grid: '#1f2125', text: '#e3e5e9', muted: '#7f838c', spot: '#4dd0e1', perp: '#ff9f40', last: '#3d8bfd' };

function storedVenues(): string[] | null {
  const raw = localStorage.getItem('tt.mv.venues');
  if (!raw) return null;
  const v = raw.split(',').map((s) => s.trim()).filter((s) => /^[a-z0-9-]{3,30}$/.test(s));
  return v.length ? v : null;
}

export function MultiVenuePanel() {
  const [symbol, setSymbol] = useState(() => localStorage.getItem('tt.mv.sym') || 'BTCUSDT');
  // UX-04: follow the chart symbol by default; futures proxies (GC) explain themselves here.
  const [follow, setFollow] = useState(() => localStorage.getItem('tt.mv.follow') !== '0');
  const chartSymbol = useApp((st) => st.activeSymbol);
  const resolution = resolveVenueFollow(chartSymbol, loadMappings(localStorage.getItem('tt.of.map')));
  const effSymbol = follow ? (resolution.kind === 'mapped' ? resolution.mapping.symbol : '') : symbol;
  const [symInput, setSymInput] = useState(symbol);
  const [all, setAll] = useState<{ id: string; label: string; kind: string }[]>([]);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem('tt.mv.hidden') || '[]')));
  const [status, setStatus] = useState('connecting');
  const [venueErr, setVenueErr] = useState('');
  const [, setTick] = useState(0);
  const model = useRef(new MultiVenueModel());
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef({ rowH: 8, msPerPx: 500, dirty: true, hover: null as null | { x: number; y: number }, center: NaN, follow: true, scaleVer: 0, scaleKey: '', scaleSymbol: '' });
  const effSymbolRef = useRef(effSymbol);
  effSymbolRef.current = effSymbol;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden; view.current.dirty = true;

  useEffect(() => { localStorage.setItem('tt.mv.sym', symbol); }, [symbol]);
  useEffect(() => { localStorage.setItem('tt.mv.follow', follow ? '1' : '0'); }, [follow]);
  useEffect(() => { localStorage.setItem('tt.mv.hidden', JSON.stringify([...hidden])); }, [hidden]);
  useEffect(() => { api('/orderflow/venues').then((r) => { setAll(r.venues); setVenueErr(''); })
    .catch((e) => setVenueErr(loadError('The venue list', e))); }, []);
  useEffect(() => { const id = setInterval(() => setTick((x) => x + 1), 1000); return () => clearInterval(id); }, []); // header figures

  useEffect(() => {
    let cancelled = false, key = '';
    if (!effSymbol) { model.current = new MultiVenueModel(); view.current.dirty = true; setStatus('unmapped'); return; } // following a symbol these venues cannot stream
    setStatus('connecting');
    const venues = storedVenues() || undefined;
    api('/orderflow/venues/open', { json: { symbol: effSymbol, venues, rows: 160 } })
      .then((st) => { if (cancelled) return; model.current.load(st); key = st.key; view.current.center = NaN; view.current.follow = true; setStatus('live'); setTick((x) => x + 1); })
      .catch((e) => { if (!cancelled) { setStatus('error'); toast(`Multi-venue: ${(e as Error).message}`, 'bad'); } });
    const off = onEvent((e) => {
      if (e.type === 'ofmv' && model.current.apply(e)) {
        view.current.dirty = true;
        if (e.venues) setTick((x) => x + 1);
      } else if (e.type === 'engine_connected' && key) {
        setStatus('reconnecting');
        api('/orderflow/venues/open', { json: { symbol: effSymbol, venues, rows: 160 } })
          .then((st) => { model.current.load(st); setStatus('live'); })
          .catch((err) => { setStatus('error'); toast(`Multi-venue stream could not be reopened after the engine restart: ${err.message}. The heatmap is frozen, not live.`, 'bad'); });
      }
    });
    const ka = setInterval(() => { if (key) api('/orderflow/venues/keepalive', { json: { key } })
      .then(() => setStatus((s) => (s === 'keepalive failed' ? 'live' : s)))
      .catch(() => setStatus('keepalive failed')); }, 15000); // status line says so; next success clears it
    return () => { cancelled = true; off(); clearInterval(ka); };
  }, [effSymbol]);

  useEffect(() => {
    const cv = canvas.current!, hostEl = host.current!;
    const ctx = cv.getContext('2d')!;
    const off = document.createElement('canvas');
    const offCtx = off.getContext('2d')!;
    let raf = 0, w = 0, h = 0, dpr = 1, last = 0;
    const resize = () => {
      const r = hostEl.getBoundingClientRect();
      dpr = window.devicePixelRatio || 1; w = Math.floor(r.width); h = Math.floor(r.height);
      cv.width = w * dpr; cv.height = h * dpr; cv.style.width = `${w}px`; cv.style.height = `${h}px`;
      view.current.dirty = true;
    };
    const ro = new ResizeObserver(resize); ro.observe(hostEl); resize();
    const offScale = sharedPriceScale.subscribe(() => { view.current.dirty = true; });
    const loop = (ts: number) => {
      raf = requestAnimationFrame(loop);
      if (w < 60 || h < 80) return;
      if (!view.current.dirty && ts - last < 250) return; // the time axis moves on its own
      view.current.dirty = false; last = ts;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      draw(ctx, off, offCtx, w, h, model.current, view.current, enabledSet(model.current, hiddenRef.current), effSymbolRef.current);
    };
    raf = requestAnimationFrame(loop);
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = view.current, f = e.deltaY > 0 ? 1 / 1.12 : 1.12;
      if (e.shiftKey || e.ctrlKey) v.msPerPx = Math.min(30000, Math.max(50, v.msPerPx / f));
      else v.rowH = clampRowH(v.rowH * f);
      v.dirty = true;
    };
    const onMove = (e: MouseEvent) => { const r = cv.getBoundingClientRect(); view.current.hover = { x: e.clientX - r.left, y: e.clientY - r.top }; view.current.dirty = true; };
    const onLeave = () => { view.current.hover = null; view.current.dirty = true; };
    const onDbl = () => { view.current.center = NaN; view.current.follow = true; view.current.dirty = true; };
    cv.addEventListener('wheel', onWheel, { passive: false });
    cv.addEventListener('mousemove', onMove); cv.addEventListener('mouseleave', onLeave); cv.addEventListener('dblclick', onDbl);
    return () => {
      cancelAnimationFrame(raf); ro.disconnect(); offScale();
      cv.removeEventListener('wheel', onWheel); cv.removeEventListener('mousemove', onMove);
      cv.removeEventListener('mouseleave', onLeave); cv.removeEventListener('dblclick', onDbl);
    };
  }, []);

  const m = model.current;
  const listed = m.venues.length ? m.venues : all.map((v) => ({ ...v, status: '', detail: '', last: null, cvd: 0, volume: 0 }));
  const toggle = (id: string) => setHidden((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const sum = cvdSummary(cvdSplit(m.cvd.slice(-900), enabledSet(m, hidden), m.kinds()));
  return (
    <div className="of-panel mv-panel">
      <div className="panel-bar wrap">
        <label className="inline" title="Follow the chart symbol via the order-flow mapping table (manual pick turns this off)">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
          Follow chart ({chartSymbol})
        </label>
        <form onSubmit={(e) => { e.preventDefault(); const s = symInput.trim().toUpperCase(); if (s) { setFollow(false); setSymbol(s); } }}>
          <input value={follow && effSymbol ? effSymbol : symInput} onChange={(e) => { if (follow) setFollow(false); setSymInput(e.target.value.toUpperCase()); }} style={{ width: 100 }} title="Symbol on every venue, e.g. BTCUSDT (typing + Enter turns Follow chart off)" />
        </form>
        <div className="mv-venues">
          {listed.map((v) => (
            <label key={v.id} className={`mv-venue ${hidden.has(v.id) ? 'off' : ''}`} title={`${v.label}${v.status ? ` · ${v.status}` : ''}${v.detail ? ` · ${v.detail}` : ''}`}>
              <input type="checkbox" checked={!hidden.has(v.id)} onChange={() => toggle(v.id)} />
              <i style={{ background: VENUE_COLORS[v.id] || '#888' }} />
              <span>{v.label}</span>
              <b className={v.status === 'live' ? 'good' : v.status === 'error' ? 'bad' : 'warn'}>●</b>
            </label>
          ))}
        </div>
        <span className="muted mv-sum" title="Cumulative delta over the last 15 minutes, spot venues vs perp venues">
          spot Δ <b style={{ color: C.spot }}>{signed(sum.spot)}</b> · perp Δ <b style={{ color: C.perp }}>{signed(sum.perp)}</b>
          {sum.diverging ? <span className="warn"> · diverging</span> : sum.lead !== 'even' ? <span> · {sum.lead} leads</span> : null}
        </span>
        <span className={status === 'live' ? 'good' : status === 'error' ? 'bad' : 'warn'}>{status}</span>
      </div>
      {follow && resolution.kind === 'mapped' && resolution.mapping.proxy
        ? <div className="of-banner" role="note">⚠ {bannerText(resolution)}</div> : null}
      {follow && resolution.kind === 'unmapped'
        ? <div className="of-banner of-banner-bad" role="note">{resolution.message}</div> : null}
      {venueErr && !listed.length && <StaleNote message={`${venueErr} Venue toggles appear here once it loads.`} />}
      <div className="of-canvas" ref={host}><canvas ref={canvas} /></div>
    </div>
  );
}

function signed(x: number) { return (x < 0 ? '-' : '+') + fmtQty(Math.abs(x)); }

function enabledSet(m: MultiVenueModel, hidden: Set<string>) {
  return new Set(m.venues.map((v) => v.id).filter((id) => !hidden.has(id)));
}

function draw(ctx: CanvasRenderingContext2D, off: HTMLCanvasElement, offCtx: CanvasRenderingContext2D, w: number, h: number,
  m: MultiVenueModel, v: { rowH: number; msPerPx: number; hover: null | { x: number; y: number } } & ScaleView, enabled: Set<string>, symbol = '') {
  CVD_H = Math.round(Math.max(60, Math.min(110, h * 0.26)));
  const mainW = w - AXIS_W, mainH = h - CVD_H;
  ctx.fillStyle = C.bg; ctx.fillRect(0, 0, w, h);
  ctx.font = '11px Inter, "Segoe UI", system-ui, sans-serif'; ctx.textBaseline = 'middle';
  const step = m.step;
  if (!m.cols.length || !(step > 0) || !isFinite(m.mid)) {
    ctx.fillStyle = C.muted; ctx.textAlign = 'center';
    ctx.fillText(m.venues.length ? 'Waiting for order books…' : 'Connecting to venues…', w / 2, h / 2);
    return;
  }
  const dec = decimalsFor(step);
  // Price-scale sync: same symbol+step as the Order flow view -> same centre
  // and row height, so rows line up across panels. Centre is row-snapped
  // (it used to be the raw mid, offsetting every row by a fraction of a step).
  syncScaleView(v, sharedPriceScale, symbol, step, 'multivenue');
  if (!isFinite(v.center) || (v.follow && Math.abs((m.mid - v.center) / step) * v.rowH > mainH * 0.35)) v.center = snapCenter(m.mid, step);
  syncScaleView(v, sharedPriceScale, symbol, step, 'multivenue');
  const pscale = makePriceScale(mainH, v.rowH, step, v.center);
  const { yOf, rowY, nRows, topRow } = pscale;
  const now = m.cols[m.cols.length - 1].t;
  const xOf = (t: number) => mainW - RIGHT_PAD - (now - t) / v.msPerPx;
  let i0 = m.cols.length;
  while (i0 > 0 && xOf(m.cols[i0 - 1].t) > -4) i0--;
  const cols = m.cols.slice(i0);
  const sums = cols.map((c) => sumColumn(c, enabled));
  const sample: number[] = [];
  for (let k = Math.max(0, sums.length - 120); k < sums.length; k++) for (const s of sums[k]) if (s > 0) sample.push(s);
  const scale = percentile(sample, 0.97);
  ctx.save(); ctx.beginPath(); ctx.rect(0, 0, mainW, mainH); ctx.clip();
  if (cols.length) {
    if (off.width !== cols.length || off.height !== nRows) { off.width = cols.length; off.height = nRows; }
    const img = offCtx.createImageData(cols.length, nRows), data = img.data;
    cols.forEach((c, x) => {
      const s = sums[x];
      for (let j = 0; j < s.length; j++) {
        if (!(s[j] > 0)) continue;
        const r = Math.round((topRow - (c.base + j * c.step)) / step);
        if (r < 0 || r >= nRows) continue;
        const k = Math.min(255, Math.floor(Math.pow(Math.min(1, s[j] / scale), 0.6) * 255)) * 4, o = (r * cols.length + x) * 4;
        data[o] = LUT[k]; data[o + 1] = LUT[k + 1]; data[o + 2] = LUT[k + 2]; data[o + 3] = LUT[k + 3];
      }
    });
    offCtx.putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const yTop = rowY(topRow);
    for (let x = 0; x < cols.length; x++) {
      const x0 = xOf(cols[x].t), x1 = x + 1 < cols.length ? xOf(cols[x + 1].t) : x0 + m.everyMs / v.msPerPx;
      if (x1 > x0) ctx.drawImage(off, x, 0, 1, nRows, x0, yTop, Math.max(1, x1 - x0), nRows * v.rowH);
    }
  }
  const my = Math.round(yOf(m.mid)) + 0.5;
  ctx.strokeStyle = C.last; ctx.setLineDash([4, 3]); ctx.beginPath(); ctx.moveTo(0, my); ctx.lineTo(mainW, my); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = C.muted; ctx.textAlign = 'center';
  const span = mainW * v.msPerPx, tick = [5e3, 1e4, 15e3, 3e4, 6e4, 12e4, 3e5, 6e5, 9e5, 18e5, 36e5].find((s) => s >= span / 6) ?? 36e5;
  for (let t = Math.ceil((now - span) / tick) * tick; t <= now; t += tick) {
    const x = xOf(t);
    if (x > 24 && x < mainW - 24) ctx.fillText(new Date(t).toTimeString().slice(0, 8), x, mainH - 8);
  }
  ctx.restore();
  // price axis
  ctx.fillStyle = '#1a1b1e'; ctx.fillRect(mainW, 0, AXIS_W, mainH);
  ctx.fillStyle = C.muted; ctx.textAlign = 'right';
  const every = Math.max(1, Math.ceil(20 / v.rowH));
  for (let i = 0; i < nRows; i++) {
    const p = pscale.rowPrice(i);
    if (Math.round(p / step) % every !== 0) continue;
    const y = rowY(p) + v.rowH / 2;
    if (y > 8 && y < mainH - 8 && Math.abs(y - my) > 14) ctx.fillText(p.toFixed(dec), w - 6, y);
  }
  ctx.fillStyle = C.last; ctx.fillRect(mainW, my - 9, AXIS_W, 18);
  ctx.fillStyle = '#fff'; ctx.fillText(m.mid.toFixed(dec), w - 6, my);
  drawCvd(ctx, mainW, mainH, w, m, v.msPerPx, xOf, enabled);
  // hover: price, total and the venues behind it
  const hv = v.hover;
  if (hv && hv.x < mainW && hv.y < mainH && cols.length) {
    const p = pscale.priceAtY(hv.y);
    let ci = cols.length - 1;
    while (ci > 0 && xOf(cols[ci].t) > hv.x) ci--;
    const c = cols[ci], row = Math.round((p - c.base) / c.step);
    const parts = row >= 0 ? rowBreakdown(c, row, enabled) : [];
    const total = parts.reduce((a, x) => a + x.size, 0);
    const lines = [`${p.toFixed(dec)}  ${total > 0 ? `${fmtQty(total)} resting` : 'no resting size'}  ${new Date(c.t).toTimeString().slice(0, 8)}`,
      ...parts.slice(0, 6).map((x) => `${(m.venues.find((q) => q.id === x.venue)?.label || x.venue).padEnd(18)} ${fmtQty(x.size)}`)];
    ctx.font = '11px "JetBrains Mono", Consolas, monospace';
    const bw = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 14, bh = lines.length * 15 + 8;
    const bx = Math.min(mainW - bw - 4, hv.x + 12), by = Math.min(mainH - bh - 4, hv.y + 12);
    ctx.strokeStyle = '#ffffff30'; ctx.beginPath(); ctx.moveTo(0, hv.y + 0.5); ctx.lineTo(mainW, hv.y + 0.5); ctx.stroke();
    ctx.fillStyle = '#000000c8'; ctx.fillRect(bx, by, bw, bh);
    ctx.textAlign = 'left';
    lines.forEach((l, i) => { ctx.fillStyle = i ? C.muted : C.text; ctx.fillText(l, bx + 7, by + 12 + i * 15); });
  }
}

function drawCvd(ctx: CanvasRenderingContext2D, mainW: number, y0: number, w: number, m: MultiVenueModel, msPerPx: number,
  xOf: (t: number) => number, enabled: Set<string>) {
  ctx.fillStyle = '#18191c'; ctx.fillRect(0, y0, w, CVD_H);
  ctx.strokeStyle = '#27292e'; ctx.beginPath(); ctx.moveTo(0, y0 + 0.5); ctx.lineTo(w, y0 + 0.5); ctx.stroke();
  const from = m.cols.length ? m.cols[m.cols.length - 1].t - mainW * msPerPx : -Infinity;
  const pts = cvdSplit(m.cvd, enabled, m.kinds(), from);
  ctx.font = '10px Inter, system-ui, sans-serif'; ctx.textAlign = 'left';
  ctx.fillStyle = C.spot; ctx.fillText('Spot CVD', mainW + 6, y0 + 14);
  ctx.fillStyle = C.perp; ctx.fillText('Perp CVD', mainW + 6, y0 + 28);
  ctx.fillStyle = C.muted; ctx.fillText('from left edge', mainW + 6, y0 + 42);
  if (pts.length < 2) return;
  let lo = 0, hi = 0;
  for (const p of pts) { lo = Math.min(lo, p.spot, p.perp); hi = Math.max(hi, p.spot, p.perp); }
  if (hi - lo < 1e-9) { hi += 1; lo -= 1; }
  const yOf = (c: number) => y0 + 8 + (1 - (c - lo) / (hi - lo)) * (CVD_H - 16);
  ctx.strokeStyle = '#33363c'; ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(0, Math.round(yOf(0)) + 0.5); ctx.lineTo(mainW, Math.round(yOf(0)) + 0.5); ctx.stroke(); ctx.setLineDash([]);
  for (const [key, col] of [['spot', C.spot], ['perp', C.perp]] as const) {
    ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.beginPath();
    pts.forEach((p, i) => { const x = xOf(p.t), y = yOf(p[key]); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); });
    ctx.stroke();
  }
  ctx.lineWidth = 1;
  const l = pts[pts.length - 1];
  ctx.textAlign = 'right';
  ctx.fillStyle = C.spot; ctx.fillText(signed(l.spot), w - 6, y0 + 58);
  ctx.fillStyle = C.perp; ctx.fillText(signed(l.perp), w - 6, y0 + 72);
}
