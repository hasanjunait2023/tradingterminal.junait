// Footprint analytics toggles (stacked imbalances, naked POCs, unfinished auctions, liquidity walls,
// absorption hints) and big-print sounds. Polls the engine's analytics for the open stream about once a
// second while something is switched on, and stores the result on the model for the renderer.
import { useEffect, useRef, useState } from 'react';
import { api, onEvent } from '../lib/api';
import type { OrderFlowModel } from './model';
import { analyticsQuery, analyticsVerdict, anyOverlay, parseFx, type FxSettings } from './analytics';
import { TradeSounder } from './sounds';
import './orderflow-extra.css';

const sounder = new TradeSounder();

export function useFx(): [FxSettings, (f: FxSettings) => void] {
  const [fx, setFx] = useState(() => parseFx(localStorage.getItem('tt.of.fx')));
  const set = (f: FxSettings) => { setFx(f); localStorage.setItem('tt.of.fx', JSON.stringify(f)); };
  return [fx, set];
}

export function FlowTools({ fx, setFx, streamKey, model, markDirty }: {
  fx: FxSettings; setFx: (f: FxSettings) => void; streamKey: string; model: OrderFlowModel; markDirty: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [analyticsErr, setAnalyticsErr] = useState('');
  const fxRef = useRef(fx);
  fxRef.current = fx;
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (wrap.current && !wrap.current.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('mousedown', close);
    return () => window.removeEventListener('mousedown', close);
  }, [open]);

  // analytics polling
  useEffect(() => {
    model.analytics = null;
    if (!streamKey || !anyOverlay(fx)) { markDirty(); return; }
    let stop = false, inFlight = false;
    const poll = () => {
      if (inFlight || document.hidden) return;
      inFlight = true;
      api(analyticsQuery(streamKey, fx))
        .then((a) => { if (stop) return;
          // A key mismatch is the normal symbol-switch race: ignore it
          // silently. Only a malformed answer for the current stream (or a
          // failed load, below) earns the stale label.
          const verdict = analyticsVerdict(a, streamKey);
          if (verdict === 'apply') { model.analytics = a; setAnalyticsErr(''); markDirty(); }
          else if (verdict === 'unreadable') setAnalyticsErr('Analytics answer was unreadable — overlays may be stale.'); })
        .catch((e) => { if (!stop) setAnalyticsErr(`Analytics could not be loaded (${e.message}) — overlays may be stale, not live.`); })
        .finally(() => { inFlight = false; });
    };
    poll();
    const id = setInterval(poll, 1000);
    return () => { stop = true; clearInterval(id); };
  }, [streamKey, fx, model, markDirty]);

  // sounds for big prints
  useEffect(() => {
    if (!fx.sounds || !streamKey) return;
    const off = onEvent((e) => {
      if (e.type !== 'of' || e.key !== streamKey || !e.trades?.length) return;
      const th = fxRef.current.soundMin > 0 ? fxRef.current.soundMin : model.bigTrade;
      sounder.play(e.trades, th);
    });
    return () => { off(); };
  }, [fx.sounds, streamKey, model]);

  const up = (p: Partial<FxSettings>) => setFx({ ...fx, ...p });
  const on = anyOverlay(fx);
  return (
    <div className="rp-menu-wrap" ref={wrap}>
      <button className={on ? 'on' : ''} onClick={() => setOpen(!open)} title={analyticsErr || 'Footprint analytics: stacked imbalances, naked POCs, walls, absorption hints, sounds'}>Analytics{analyticsErr ? ' (stale)' : ''} ▾</button>
      {open ? (
        <div className="menu fx-menu">
          {analyticsErr && <div className="muted small" role="status">{analyticsErr}</div>}
          <label className="inline"><input type="checkbox" checked={fx.stacked} onChange={(e) => up({ stacked: e.target.checked })} /> Stacked imbalances</label>
          <div className="fx-sub">
            <label className="inline">ratio <input type="number" min={1.5} max={20} step={0.5} value={fx.ratio} onChange={(e) => up({ ratio: Number(e.target.value) || 3 })} /></label>
            <label className="inline">rows <input type="number" min={2} max={10} step={1} value={fx.count} onChange={(e) => up({ count: Math.round(Number(e.target.value)) || 3 })} /></label>
          </div>
          <label className="inline">Naked POCs <select value={fx.npoc} onChange={(e) => up({ npoc: e.target.value as FxSettings['npoc'] })}>
            <option value="both">bars + days</option><option value="bar">bars</option><option value="day">days</option><option value="none">off</option></select></label>
          <label className="inline"><input type="checkbox" checked={fx.unfinished} onChange={(e) => up({ unfinished: e.target.checked })} /> Unfinished auctions</label>
          <label className="inline"><input type="checkbox" checked={fx.walls} onChange={(e) => up({ walls: e.target.checked })} /> Liquidity walls</label>
          <div className="fx-sub">
            <label className="inline">× median <input type="number" min={2} max={50} step={0.5} value={fx.wallMult} onChange={(e) => up({ wallMult: Number(e.target.value) || 4 })} /></label>
            <label className="inline">held ≥ <input type="number" min={0} max={600} step={1} value={fx.wallPersistS} onChange={(e) => up({ wallPersistS: Number(e.target.value) || 0 })} />s</label>
          </div>
          <label className="inline" title="Heavy volume with little price progress: a hint for study, not a signal"><input type="checkbox" checked={fx.absorption} onChange={(e) => up({ absorption: e.target.checked })} /> Absorption hints</label>
          <hr />
          <label className="inline"><input type="checkbox" checked={fx.sounds} onChange={(e) => { if (e.target.checked) sounder.enable(); else sounder.disable(); up({ sounds: e.target.checked }); }} /> Sound on big prints</label>
          <div className="fx-sub">
            <label className="inline" title="0 uses the stream's big-trade size (top 0.5% of prints)">min size <input type="number" min={0} step="any" value={fx.soundMin} onChange={(e) => up({ soundMin: Math.max(0, Number(e.target.value) || 0) })} /></label>
            <span className="muted">{fx.soundMin > 0 ? '' : `auto ${model.bigTrade ? model.bigTrade.toFixed(3) : ''}`}</span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
