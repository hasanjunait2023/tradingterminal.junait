// Options P&L drawing: a hypothetical long/short call/put with a theoretical
// P&L heatmap (underlying price x days to expiry), strike and break-even lines,
// entry probability of profit and IV — the TradingView-style analysis tool.
// Analysis only: there is no options data feed in this terminal, nothing here
// reads or places an order, and every input is typed by hand. The canvas is
// redrawn only when an input changes (never per tick); the spot field can be
// filled from the chart price with one click, then it stays manual.
import { useEffect, useMemo, useRef, useState } from 'react';
import { getState, useApp } from '../lib/store';
import {
  OPTION_STRATEGIES, breakEven, isLong, layoutMarkerLabels, maxProfitLoss, optionDelta, pnlColor,
  pnlGrid, probabilityOfProfit, sanitizeOptionInput, theoreticalPrice,
  type OptionInput, type OptionStrategy,
} from './optionsPnlModel';
import './options-pnl.css';

const store = (k: string, d: string) => localStorage.getItem(`tt.options.${k}`) ?? d;
const keep = (k: string, v: string) => localStorage.setItem(`tt.options.${k}`, v);
const money = (v: number | null) => (v == null ? 'Unlimited' : `${v > 0 ? '+' : ''}${v.toLocaleString(undefined, { maximumFractionDigits: 2 })}`);

export function OptionsPnl() {
  const symbol = useApp((s) => s.activeSymbol);
  const [strategy, setStrategy] = useState<OptionStrategy>(() => store('strategy', 'long-call') as OptionStrategy);
  const [spot, setSpot] = useState(() => store('spot', '100'));
  const [strike, setStrike] = useState(() => store('strike', '100'));
  const [premium, setPremium] = useState(() => store('premium', '5'));
  const [days, setDays] = useState(() => store('days', '30'));
  const [iv, setIv] = useState(() => store('iv', '20'));
  const [contracts, setContracts] = useState(() => store('contracts', '1'));
  const [multiplier, setMultiplier] = useState(() => store('multiplier', '100'));
  const [rate, setRate] = useState(() => store('rate', '0'));
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const readoutRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    keep('strategy', strategy); keep('spot', spot); keep('strike', strike); keep('premium', premium);
    keep('days', days); keep('iv', iv); keep('contracts', contracts); keep('multiplier', multiplier); keep('rate', rate);
  }, [strategy, spot, strike, premium, days, iv, contracts, multiplier, rate]);

  const input: OptionInput = useMemo(() => sanitizeOptionInput({
    strategy, spot: Number(spot), strike: Number(strike), premium: Number(premium),
    daysToExpiry: Number(days), ivPct: Number(iv), contracts: Number(contracts),
    multiplier: Number(multiplier), ratePct: Number(rate),
  }), [strategy, spot, strike, premium, days, iv, contracts, multiplier, rate]);

  const grid = useMemo(() => pnlGrid(input), [input]);
  const be = breakEven(input);
  const { maxProfit, maxLoss } = maxProfitLoss(input);
  const pop = probabilityOfProfit(input);
  const theo = theoreticalPrice(input);

  // Draw once per input change (and on resize). No tick subscription anywhere.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const draw = () => drawHeatmap(canvas, grid, input, be);
    draw();
    const ro = new ResizeObserver(draw);
    ro.observe(canvas);
    return () => ro.disconnect();
  }, [grid, input, be]);

  const useChartPrice = () => {
    const st = getState();
    const q = st.quotes[`${st.activeAccount}|${st.activeSymbol}`];
    if (q) { const mid = (q.bid + q.ask) / 2; setSpot(String(Number(mid.toFixed(5)))); }
  };

  const hover = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const el = readoutRef.current;
    const canvas = canvasRef.current;
    if (!el || !canvas) return;
    const rect = canvas.getBoundingClientRect();
    const plot = plotRect(rect.width, rect.height);
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    if (x < plot.x || x > plot.x + plot.w || y < plot.y || y > plot.y + plot.h) { el.textContent = ''; return; }
    const col = Math.min(grid.prices.length - 1, Math.floor((x - plot.x) / plot.w * grid.prices.length));
    const row = Math.min(grid.daysRemaining.length - 1, Math.floor((y - plot.y) / plot.h * grid.daysRemaining.length));
    const price = grid.prices[col]!;
    const left = grid.daysRemaining[row]!;
    const pnl = grid.values[row]![col]!;
    el.textContent = `Underlying ${price.toLocaleString(undefined, { maximumFractionDigits: 2 })} · `
      + `${left < 0.5 ? 'at expiry' : `${left.toFixed(left < 10 ? 1 : 0)} days left`} · `
      + `theoretical P&L ${money(pnl)}`;
  };

  const row = (label: string, value: string, set: (v: string) => void, unit?: string) => (
    <label className="calc-row">{label}
      <input inputMode="decimal" value={value} onChange={(e) => set(e.target.value)} />
      {unit && <span>{unit}</span>}
    </label>
  );

  return (
    <div className="optpnl">
      <div className="optpnl-in">
        <div className="calc-head"><b>Options P&amp;L</b><span className="muted">{symbol}</span></div>
        <div className="warn optpnl-note">
          Theoretical model estimate only — Black–Scholes, European, no dividends. No options
          data feed and no orders: inputs are manual, nothing is linked to a broker position.
        </div>
        <div className="seg big optpnl-seg">
          {OPTION_STRATEGIES.map((s) => (
            <button key={s.id} className={strategy === s.id ? 'on' : ''} onClick={() => setStrategy(s.id)}>{s.label}</button>
          ))}
        </div>
        <label className="calc-row">Underlying price
          <input inputMode="decimal" value={spot} onChange={(e) => setSpot(e.target.value)} />
          <button className="unit" onClick={useChartPrice} title="Fill once from the current chart price; it stays manual after that">Use chart price</button>
        </label>
        {row('Strike', strike, setStrike)}
        {row(isLong(strategy) ? 'Premium paid' : 'Premium received', premium, setPremium, 'per unit')}
        {row('Days to expiry', days, setDays, 'days')}
        {row('Implied volatility', iv, setIv, '% / yr')}
        {row('Contracts', contracts, setContracts)}
        <details className="calc-more">
          <summary>Multiplier and rate</summary>
          {row('Units per contract', multiplier, setMultiplier)}
          {row('Risk-free rate', rate, setRate, '% / yr')}
        </details>
        <dl className="calc-facts">
          <dt>Break-even at expiry</dt><dd>{be > 0 ? be.toLocaleString(undefined, { maximumFractionDigits: 4 }) : 'none (premium ≥ strike)'}</dd>
          <dt>Max profit</dt><dd className="good">{money(maxProfit)}</dd>
          <dt>Max loss</dt><dd className="bad">{money(maxLoss)}</dd>
          <dt>Entry probability of profit</dt><dd>{(pop * 100).toFixed(1)}% <span className="muted">(model)</span></dd>
          <dt>Entry IV</dt><dd>{input.ivPct}%</dd>
          <dt>Theoretical price now</dt><dd>{theo.toLocaleString(undefined, { maximumFractionDigits: 4 })} <span className="muted">vs premium {input.premium}</span></dd>
          <dt>Delta</dt><dd>{optionDelta(input).toFixed(3)} <span className="muted">per unit</span></dd>
        </dl>
      </div>
      <div className="optpnl-out">
        <canvas ref={canvasRef} className="optpnl-canvas" onPointerMove={hover}
          onPointerLeave={() => { if (readoutRef.current) readoutRef.current.textContent = ''; }}
          aria-label="Theoretical profit and loss heatmap: underlying price across, days to expiry down" />
        <div ref={readoutRef} className="optpnl-readout muted" />
        <div className="muted small-note">
          Green = theoretical profit, red = theoretical loss. White dashed line = strike
          ({input.strike}), amber dashed line = break-even{be > 0 ? ` (${be.toLocaleString(undefined, { maximumFractionDigits: 2 })})` : ''},
          solid line = entered underlying price ({input.spot}). Top row is today, bottom row is expiry.
          Hover a cell for its value. IV and rate are held constant across the grid.
        </div>
      </div>
    </div>
  );
}

function plotRect(w: number, h: number) {
  return { x: 46, y: 16, w: Math.max(10, w - 46 - 10), h: Math.max(10, h - 16 - 24) };
}

function drawHeatmap(canvas: HTMLCanvasElement, grid: ReturnType<typeof pnlGrid>, input: OptionInput, be: number) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (w < 40 || h < 40) return;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const plot = plotRect(w, h);
  const maxAbs = Math.max(Math.abs(grid.min), Math.abs(grid.max));
  const cellW = plot.w / grid.prices.length;
  const cellH = plot.h / grid.daysRemaining.length;
  grid.values.forEach((rowVals, r) => {
    rowVals.forEach((v, c) => {
      ctx.fillStyle = pnlColor(v, maxAbs);
      ctx.fillRect(plot.x + c * cellW, plot.y + r * cellH, cellW + 0.5, cellH + 0.5);
    });
  });
  const lo = grid.prices[0]!;
  const hi = grid.prices[grid.prices.length - 1]!;
  const xFor = (price: number) => plot.x + (price - lo) / (hi - lo) * plot.w;
  const styles = getComputedStyle(canvas);
  const muted = styles.getPropertyValue('--muted').trim() || '#888';
  const text = styles.getPropertyValue('--text').trim() || '#ddd';
  // Lines first, labels second: coincident lines (default spot = strike) get
  // one merged label, nearby labels are shifted apart — never garbled.
  const markers = [
    { price: input.spot, color: '#4da3ff', dashed: false, label: 'Spot' },
    { price: input.strike, color: text, dashed: true, label: 'Strike' },
    ...(be > 0 ? [{ price: be, color: '#f5a623', dashed: true, label: 'Break-even' }] : []),
  ].filter((m) => m.price >= lo && m.price <= hi)
    .map((m) => ({ ...m, x: xFor(m.price) }));
  ctx.save();
  ctx.lineWidth = 1.5;
  for (const m of markers) {
    ctx.strokeStyle = m.color;
    ctx.setLineDash(m.dashed ? [5, 4] : []);
    ctx.beginPath(); ctx.moveTo(m.x, plot.y); ctx.lineTo(m.x, plot.y + plot.h); ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.font = '10px system-ui, sans-serif';
  ctx.textAlign = 'left';
  const labels = layoutMarkerLabels(markers, plot.x, plot.x + plot.w,
    (label) => ctx.measureText(label).width);
  for (const g of labels) {
    ctx.fillStyle = g.markers.length > 1 ? text : g.markers[0]!.color;
    ctx.fillText(g.label, g.labelX, plot.y - 4);
  }
  ctx.restore();
  ctx.fillStyle = muted;
  ctx.font = '10px system-ui, sans-serif';
  // price axis: 5 ticks
  ctx.textAlign = 'center';
  for (let k = 0; k <= 4; k++) {
    const price = lo + (hi - lo) * k / 4;
    ctx.fillText(price.toLocaleString(undefined, { maximumFractionDigits: price >= 100 ? 0 : 2 }),
      plot.x + plot.w * k / 4, plot.y + plot.h + 15);
  }
  // days axis: today / middle / expiry
  ctx.textAlign = 'right';
  const dayLabel = (d: number) => (d < 0.5 ? 'Expiry' : `${Math.round(d)}d left`);
  ctx.fillText(dayLabel(grid.daysRemaining[0]!), plot.x - 4, plot.y + 9);
  const mid = grid.daysRemaining[Math.floor(grid.daysRemaining.length / 2)]!;
  ctx.fillText(dayLabel(mid), plot.x - 4, plot.y + plot.h / 2 + 3);
  ctx.fillText('Expiry', plot.x - 4, plot.y + plot.h);
}
