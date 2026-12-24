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
  OPTION_FIELD_KEYS, OPTION_STRATEGIES, breakEven, breakEvenNote, formatMoney, formatPrice,
  isLong, layoutMarkerLabels, layoutPriceTicks, loadOptionStateDetailed, maxProfitLoss,
  nextOptionLastValid, optionClampNotes, optionDelta,
  optionInputFromFields, outcomeLabels, parseOptionField, pnlColor, pnlGrid,
  probabilityOfProfit, saveOptionState, theoreticalPrice,
  type OptionFieldKey, type OptionInput, type OptionPanelState, type OptionStorageLike,
  type OptionStrategy,
} from './optionsPnlModel';
import './options-pnl.css';

// Accessing localStorage itself can throw (privacy mode / disabled storage);
// every read/write goes through the model's guarded load/save.
const safeStorage = (): OptionStorageLike | null => {
  try { return window.localStorage; } catch { return null; }
};

export function OptionsPnl() {
  const symbol = useApp((s) => s.activeSymbol);
  // Drafts are what the boxes show; lastValid is what the model (and storage)
  // sees. Clearing a box edits only the draft — the panel keeps computing on
  // the last valid value and the draft is restored on blur if left invalid.
  const [state, setState] = useState(() => {
    const loaded = loadOptionStateDetailed(safeStorage()).state;
    return { strategy: loaded.strategy, drafts: { ...loaded.fields }, lastValid: loaded.fields };
  });
  const { strategy, drafts, lastValid } = state;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const readoutRef = useRef<HTMLDivElement>(null);
  // Never save on mount: the loaded state is already what storage holds,
  // and when the stored blob was corrupt/foreign, writing defaults over it
  // would destroy recoverable data before the user changes anything. The
  // first real change saves (and only then replaces a corrupt blob).
  const lastSavedRef = useRef(JSON.stringify({ strategy, fields: lastValid }));

  useEffect(() => {
    const panelState: OptionPanelState = { strategy, fields: lastValid };
    const json = JSON.stringify(panelState);
    if (json === lastSavedRef.current) return;
    if (saveOptionState(safeStorage(), panelState)) lastSavedRef.current = json;
  }, [strategy, lastValid]);

  const setStrategy = (next: OptionStrategy) =>
    setState((s) => ({ ...s, strategy: next }));
  const setField = (key: OptionFieldKey, text: string) =>
    setState((s) => {
      if (s.drafts[key] === text) return s;
      // nextOptionLastValid keeps the same object for an invalid keystroke,
      // so the memoised grid/canvas do not recompute while a box is empty.
      return {
        ...s,
        drafts: { ...s.drafts, [key]: text },
        lastValid: nextOptionLastValid(s.lastValid, key, text),
      };
    });
  const restoreField = (key: OptionFieldKey) =>
    setState((s) => (parseOptionField(key, s.drafts[key]) != null ? s
      : { ...s, drafts: { ...s.drafts, [key]: s.lastValid[key] } }));
  const invalidKeys = OPTION_FIELD_KEYS.filter((k) => parseOptionField(k, drafts[k]) == null);
  // Typed values the model caps/rounds: flagged, never silently divergent.
  const clampNotes = optionClampNotes(lastValid);
  const describedBy = (key: OptionFieldKey) => [
    ...(invalidKeys.includes(key) ? ['optpnl-invalid-note'] : []),
    ...(clampNotes.some((n) => n.key === key) ? ['optpnl-clamp-note'] : []),
  ].join(' ') || undefined;

  const input: OptionInput = useMemo(
    () => optionInputFromFields(strategy, lastValid), [strategy, lastValid]);

  const grid = useMemo(() => pnlGrid(input), [input]);
  const be = breakEven(input);
  const beNote = breakEvenNote(input);
  const { maxProfit, maxLoss } = maxProfitLoss(input);
  const { profitLabel, lossLabel } = outcomeLabels(maxProfit, maxLoss);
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
    if (q) { const mid = (q.bid + q.ask) / 2; setField('spot', String(Number(mid.toFixed(5)))); }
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
    el.textContent = `Underlying ${formatPrice(price)} · `
      + `${left < 0.5 ? 'at expiry' : `${left.toFixed(left < 10 ? 1 : 0)} days left`} · `
      + `theoretical P&L ${formatMoney(pnl)}`;
  };

  const row = (label: string, key: OptionFieldKey, unit?: string) => (
    <label className="calc-row">{label}
      <input inputMode="decimal" value={drafts[key]}
        aria-invalid={parseOptionField(key, drafts[key]) == null}
        aria-describedby={describedBy(key)}
        onChange={(e) => setField(key, e.target.value)}
        onBlur={() => restoreField(key)} />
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
          <input inputMode="decimal" value={drafts.spot}
            aria-invalid={parseOptionField('spot', drafts.spot) == null}
            aria-describedby={describedBy('spot')}
            onChange={(e) => setField('spot', e.target.value)}
            onBlur={() => restoreField('spot')} />
          <button className="unit" onClick={useChartPrice} title="Fill once from the current chart price; it stays manual after that">Use chart price</button>
        </label>
        {row('Strike', 'strike')}
        {row(isLong(strategy) ? 'Premium paid' : 'Premium received', 'premium', 'per unit')}
        {row('Days to expiry', 'days', 'days')}
        {row('Implied volatility', 'iv', '% / yr')}
        {row('Contracts', 'contracts')}
        <details className="calc-more">
          <summary>Multiplier and rate</summary>
          {row('Units per contract', 'multiplier')}
          {row('Risk-free rate', 'rate', '% / yr')}
        </details>
        {invalidKeys.length > 0 && (
          <div className="optpnl-invalid" role="status" id="optpnl-invalid-note">
            Empty/invalid field — showing the last valid value until a number is typed.
          </div>
        )}
        {clampNotes.length > 0 && (
          <div className="optpnl-invalid" role="status" id="optpnl-clamp-note">
            Model limit applied: {clampNotes.map((n) =>
              `${n.label} ${n.typed} → model uses ${n.used}`).join('; ')}.
          </div>
        )}
        <dl className="calc-facts">
          <dt>Break-even at expiry</dt><dd>{beNote ?? formatPrice(be)}</dd>
          <dt>{profitLabel}</dt><dd className={maxProfit != null && maxProfit < 0 ? 'bad' : 'good'}>{formatMoney(maxProfit)}</dd>
          <dt>{lossLabel}</dt><dd className={maxLoss != null && maxLoss > 0 ? 'good' : 'bad'}>{formatMoney(maxLoss)}</dd>
          <dt>Entry probability of profit</dt><dd>{(pop * 100).toFixed(1)}% <span className="muted">(model)</span></dd>
          <dt>Entry IV</dt><dd>{input.ivPct}%</dd>
          <dt>Theoretical price now</dt><dd>{formatPrice(theo)} <span className="muted">vs premium {formatPrice(input.premium)}</span></dd>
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
          ({formatPrice(input.strike)}), {be > 0
            ? <>amber dashed line = break-even ({formatPrice(be)})</>
            : <>no break-even line (premium ≥ strike)</>},
          solid line = entered underlying price ({formatPrice(input.spot)}). Top row is today, bottom row is expiry.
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
  // one merged label, nearby labels are shifted apart, and a narrow plot
  // falls back to S / K / BE — never garbled, even at extreme inputs.
  const markers = [
    { price: input.spot, color: '#4da3ff', dashed: false, label: 'Spot', shortLabel: 'S' },
    { price: input.strike, color: text, dashed: true, label: 'Strike', shortLabel: 'K' },
    ...(be > 0 ? [{ price: be, color: '#f5a623', dashed: true, label: 'Break-even', shortLabel: 'BE' }] : []),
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
    // maxWidth squeezes a label that still cannot fit instead of overflowing.
    ctx.fillText(g.label, g.labelX, plot.y - 4, Math.max(10, plot.x + plot.w - g.labelX));
  }
  ctx.restore();
  ctx.fillStyle = muted;
  ctx.font = '10px system-ui, sans-serif';
  // Price axis: compact/adaptive labels, interior ticks dropped rather than
  // overlapped when the range is extreme (premium >> strike, tiny prices).
  ctx.textAlign = 'left';
  const ticks = layoutPriceTicks(lo, hi, plot.x, plot.x + plot.w,
    (label) => ctx.measureText(label).width, 2, w - 2);
  for (const tick of ticks) {
    ctx.fillText(tick.label, tick.labelX, plot.y + plot.h + 15);
  }
  // days axis: today / middle / expiry
  ctx.textAlign = 'right';
  const dayLabel = (d: number) => (d < 0.5 ? 'Expiry' : `${Math.round(d)}d left`);
  ctx.fillText(dayLabel(grid.daysRemaining[0]!), plot.x - 4, plot.y + 9);
  const mid = grid.daysRemaining[Math.floor(grid.daysRemaining.length / 2)]!;
  ctx.fillText(dayLabel(mid), plot.x - 4, plot.y + plot.h / 2 + 3);
  ctx.fillText('Expiry', plot.x - 4, plot.y + plot.h);
}
