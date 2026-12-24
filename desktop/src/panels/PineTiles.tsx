// Tiles bottom-panel tab: up to 3 script-output tiles (table / chart) outside the chart.
// Data arrives only through the throttled tile bus (pineTiles.ts) — a snapshot from the
// last Pine run, never per-tick React state. Chart tiles draw on canvas, redrawn only
// when the snapshot, the box size, or the light/dark theme changes.
import { memo, useEffect, useRef, useSyncExternalStore } from 'react';
import {
  fmtTileCell, getTilesSnapshot, subscribeTiles, tileCanvasPalette, tileChartScale,
  type ChartTile, type TableTile, type Tile,
} from './pineTilesModel';

const SERIES_COLORS = ['#6e9fff', '#16a58c', '#e2a03a', '#f23645', '#9c7bff', '#00bcd4', '#f7b500', '#ff7ab6', '#8b9099', '#4caf7d'];

const ChartTileView = memo(function ChartTileView({ tile }: { tile: ChartTile }) {
  const host = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const box = host.current, cv = canvas.current;
    if (!box || !cv) return;
    let raf = 0;
    const draw = () => {
      const w = box.clientWidth, h = box.clientHeight;
      if (w < 40 || h < 40) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
      const ctx = cv.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const scale = tileChartScale(tile);
      const styles = getComputedStyle(document.documentElement);
      const { muted, line } = tileCanvasPalette(
        document.documentElement.dataset.theme,
        styles.getPropertyValue('--muted'), styles.getPropertyValue('--line-soft'));
      ctx.font = '11px system-ui, sans-serif';
      if (!scale) {
        ctx.fillStyle = muted;
        ctx.fillText('No numeric points', 8, 16);
        return;
      }
      const padR = 56, padT = 6, padB = 6;
      const plotW = w - padR, plotH = h - padT - padB;
      // gridlines + own-axis labels (min / mid / max)
      ctx.strokeStyle = line;
      ctx.fillStyle = muted;
      ctx.lineWidth = 1;
      for (const f of [0, 0.5, 1]) {
        const y = padT + plotH * (1 - f);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(plotW, y);
        ctx.stroke();
        const v = scale.min + (scale.max - scale.min) * f;
        ctx.fillText(fmtTileCell(+v.toPrecision(6)), plotW + 6, y + 4);
      }
      let t0 = Infinity, t1 = -Infinity;
      for (const s of tile.series) for (const p of s.points) {
        if (p.time < t0) t0 = p.time;
        if (p.time > t1) t1 = p.time;
      }
      const span = t1 - t0 || 1;
      tile.series.forEach((s, si) => {
        ctx.strokeStyle = s.color || SERIES_COLORS[si % SERIES_COLORS.length]!;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        let pen = false;
        for (const p of s.points) {
          if (p.value === null) { pen = false; continue; }
          const x = ((p.time - t0) / span) * plotW;
          const y = padT + (1 - (p.value - scale.min) / (scale.max - scale.min)) * plotH;
          if (!pen) { ctx.moveTo(x, y); pen = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke();
      });
    };
    draw();
    const redraw = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(draw); };
    const ro = new ResizeObserver(redraw);
    ro.observe(box);
    // Theme toggle (store sets html data-theme + fires 'tt-theme', as PineEditor
    // follows): canvas colours are read at draw time, so just redraw — no React state.
    window.addEventListener('tt-theme', redraw);
    return () => { ro.disconnect(); window.removeEventListener('tt-theme', redraw); cancelAnimationFrame(raf); };
  }, [tile]);

  return (
    <section className="pine-tile" aria-label={`Chart tile ${tile.title}`}>
      <header className="pine-tile-head">
        <b>{tile.title}</b>
        <span className="pine-tile-legend">
          {tile.series.map((s, i) => (
            <span key={`${s.name}-${i}`}>
              <i style={{ background: s.color || SERIES_COLORS[i % SERIES_COLORS.length] }} />{s.name}
            </span>
          ))}
        </span>
      </header>
      <div ref={host} className="pine-tile-canvas"><canvas ref={canvas} /></div>
    </section>
  );
});

const TableTileView = memo(function TableTileView({ tile }: { tile: TableTile }) {
  return (
    <section className="pine-tile" aria-label={`Table tile ${tile.title}`}>
      <header className="pine-tile-head"><b>{tile.title}</b></header>
      <div className="pine-tile-scroll">
        <table className="pine-tile-table">
          {tile.header.length > 0 && (
            <thead><tr>{tile.header.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
          )}
          <tbody>
            {tile.rows.map((row, ri) => (
              <tr key={ri}>{row.map((c, ci) => <td key={ci} className={typeof c === 'number' ? 'num' : ''}>{fmtTileCell(c)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
});

export function PineTiles() {
  const snap = useSyncExternalStore(subscribeTiles, getTilesSnapshot, getTilesSnapshot);
  if (!snap.tiles.length) {
    return (
      <div className="pine-tiles-empty">
        <p><b>No tiles yet.</b> A Pine script can draw up to 3 tiles here, outside the chart.</p>
        <p className="muted">
          In Pine: <code>tile.chart("Momentum", "MACD", macdLine)</code> for a chart tile,{' '}
          <code>tile.table("Levels", "ATR", ta.atr(14))</code> for a table row (latest value).
          Titling a plot <code>tile:chart:RSI</code> / <code>tile:table:ATR</code> works too.
          Then run the script from the Strategy tester — tiles are a snapshot of that run; re-run to refresh.
        </p>
      </div>
    );
  }
  return (
    <div className="pine-tiles-wrap">
      <div className="pine-tiles">
        {snap.tiles.map((t: Tile, i) => (t.kind === 'chart'
          ? <ChartTileView key={`${t.title}-${i}`} tile={t} />
          : <TableTileView key={`${t.title}-${i}`} tile={t} />))}
      </div>
      {snap.source && <div className="pine-tiles-source muted">From {snap.source} · snapshot of last run</div>}
    </div>
  );
}
