// Recorder and replay bar under the order-flow toolbar.
// Live: record the current symbol (keeps going with the window closed), list recorded sessions,
// backfill Binance trades for a time range. Replay: play / pause, 0.25x-60x, step, seek slider.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { toast } from '../lib/store';
import type { OrderFlowModel } from './model';
import { REPLAY_SPEEDS, fmtBytes, fmtClock, fmtDuration, fromSlider, localMinute, nextSpeed, parseRange, sessionLabel, toSlider, type SessionMeta } from './replayUtil';
import './orderflow-extra.css';
import { loadError } from '../panels/PanelState';

interface Props {
  source: string; symbol: string; streamKey: string; model: OrderFlowModel;
  onReplay: (sessionId: string) => void; onExit: () => void; markDirty: () => void;
}
interface RecInfo { id: string; source: string; symbol: string; status: string; detail: string; trades: number; bytes: number; start_ms: number | null }
interface BfJob { id: string; status: string; detail: string; progress: number; trades: number; session_id: string; symbol: string }
interface Status { session_id: string; symbol: string; start_ms: number; end_ms: number; now_ms: number; speed: number; paused: boolean; ended: boolean; wall_ms: number }

export function ReplayBar({ source, symbol, streamKey, model, onReplay, onExit, markDirty }: Props) {
  const replaying = source === 'replay';
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [caps, setCaps] = useState<{ session_cap: number; total_cap: number; retention_days: number } | null>(null);
  const [active, setActive] = useState<RecInfo[]>([]);
  const [jobs, setJobs] = useState<BfJob[]>([]);
  const [recErr, setRecErr] = useState('');
  const [menu, setMenu] = useState<'' | 'sessions' | 'backfill'>('');
  const [st, setSt] = useState<Status | null>(null);
  const [clockErr, setClockErr] = useState('');
  const [drag, setDrag] = useState<number | null>(null);
  const [bfFrom, setBfFrom] = useState(() => localMinute(Date.now() - 3_600_000));
  const [bfTo, setBfTo] = useState(() => localMinute(Date.now()));
  const [bfMarket, setBfMarket] = useState(source === 'binance-spot' ? 'binance-spot' : 'binance-futures');
  const busy = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setMenu('');
    };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(''); };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', esc); };
  }, [menu]);

  const refresh = useCallback(() => {
    api('/orderflow/recordings').then((r) => { setSessions(r.sessions); setActive(r.active); setJobs(r.backfills); setCaps(r.settings); setRecErr(''); })
      .catch((e) => setRecErr(loadError('Recordings', e)));
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const off = onEvent((e) => {
      if (e.type === 'of_rec') {
        const r = e.recording as RecInfo;
        setActive((a) => (e.stopped ? a.filter((x) => x.id !== r.id) : [...a.filter((x) => x.id !== r.id), r]));
        if (e.stopped) refresh();
      } else if (e.type === 'of_backfill') {
        const j = e.job as BfJob;
        setJobs((a) => [j, ...a.filter((x) => x.id !== j.id)]);
        if (j.status !== 'running') { refresh(); if (j.status === 'done') toast(`Backfill done: ${j.trades.toLocaleString()} trades for ${j.symbol}`, 'good'); else if (j.status === 'error') toast(`Backfill failed: ${j.detail}`, 'bad'); }
      }
    });
    return () => { off(); };
  }, [refresh]);

  // replay clock: poll the engine, extrapolate between polls on the model so the time axis moves smoothly
  useEffect(() => {
    if (!replaying || !streamKey) { model.clock = null; setSt(null); return; }
    let stop = false;
    const poll = () => api(`/orderflow/replay?key=${encodeURIComponent(streamKey)}`).then((s: Status) => {
      if (stop) return;
      if (typeof s?.now_ms !== 'number') { setClockErr('Replay clock answer was unreadable — the time shown may be stale.'); return; }
      model.clock = { now: s.now_ms, at: Date.now(), speed: s.speed, paused: s.paused || s.ended };
      setSt(s); setClockErr(''); markDirty();
    }).catch((e) => { if (!stop) setClockErr(`Replay clock could not be loaded (${e.message}) — the time shown may be stale.`); });
    poll();
    const id = setInterval(poll, 500);
    return () => { stop = true; clearInterval(id); model.clock = null; };
  }, [replaying, streamKey, model, markDirty]);

  const control = async (action: string, value?: number) => {
    if (!streamKey || busy.current) return;
    busy.current = true;
    try {
      const s: Status = await api('/orderflow/replay/control', { json: { key: streamKey, action, value } });
      model.clock = { now: s.now_ms, at: Date.now(), speed: s.speed, paused: s.paused || s.ended };
      setSt(s); markDirty();
    } catch (e) { toast(`Replay: ${(e as Error).message}`, 'bad'); } finally { busy.current = false; }
  };

  const rec = active.find((r) => r.source === source && r.symbol === symbol.toUpperCase());
  const toggleRec = async () => {
    try {
      if (rec) { await api('/orderflow/recordings/stop', { json: { id: rec.id } }); toast(`Recording saved: ${rec.symbol}`, 'good'); }
      else { const r = await api('/orderflow/recordings/start', { json: { source, symbol } }); setActive((a) => [...a, r]); }
      refresh();
    } catch (e) { toast(`Recorder: ${(e as Error).message}`, 'bad'); }
  };
  const del = async (id: string) => {
    try { await api('/orderflow/recordings/delete', { json: { id } }); refresh(); } catch (e) { toast((e as Error).message, 'bad'); }
  };
  const startBackfill = async () => {
    const r = parseRange(bfFrom, bfTo);
    if (!r) { toast('Pick a range of up to 7 days that ends in the past', 'bad'); return; }
    try {
      const j = await api('/orderflow/backfill', { json: { source: bfMarket, symbol: replaying ? (st?.symbol || 'BTCUSDT') : symbol, start_ms: r.start, end_ms: r.end } });
      setJobs((a) => [j, ...a]); setMenu('');
    } catch (e) { toast(`Backfill: ${(e as Error).message}`, 'bad'); }
  };
  const running = jobs.find((j) => j.status === 'running');

  if (replaying) {
    const s = st;
    const pos = drag ?? (s ? toSlider(model.nowMs(), s.start_ms, s.end_ms) : 0);
    return (
      <div className="of-replay replay-on" ref={rootRef}>
        <b className="rp-tag">Replay</b>
        <button title="Back to the start" onClick={() => s && control('seek', s.start_ms)}>Start</button>
        <button className="rp-play" title={s?.paused ? 'Play' : 'Pause'} onClick={() => control(s?.paused || s?.ended ? 'play' : 'pause')}>{s?.paused || s?.ended ? 'Play' : 'Pause'}</button>
        <button title="Back 10 seconds" onClick={() => control('step', -10_000)}>−10s</button>
        <button title="Forward 10 seconds" onClick={() => control('step', 10_000)}>+10s</button>
        <button title="Forward 1 minute" onClick={() => control('step', 60_000)}>+1m</button>
        <select value={s?.speed ?? 1} onChange={(e) => control('speed', Number(e.target.value))} title="Playback speed">
          {REPLAY_SPEEDS.map((x) => <option key={x} value={x}>{x}x</option>)}
        </select>
        <button title="Slower" onClick={() => s && control('speed', nextSpeed(s.speed, -1))}>−</button>
        <button title="Faster" onClick={() => s && control('speed', nextSpeed(s.speed, 1))}>+</button>
        <input className="rp-seek" type="range" min={0} max={1000} value={pos}
          onChange={(e) => setDrag(Number(e.target.value))}
          onPointerUp={(e) => { if (s) control('seek', fromSlider(Number(e.currentTarget.value), s.start_ms, s.end_ms)); setDrag(null); }}
          onKeyUp={(e) => { if (s && /Arrow|Page|Home|End/.test(e.key)) control('seek', fromSlider(Number(e.currentTarget.value), s.start_ms, s.end_ms)); setDrag(null); }}
          title="Seek" />
        <span className="rp-time">{s ? `${fmtClock(drag != null ? fromSlider(drag, s.start_ms, s.end_ms) : model.nowMs(), true)} / ${fmtDuration(s.end_ms - s.start_ms)}` : '…'}</span>
        {s?.ended ? <span className="warn">ended</span> : null}
        {clockErr ? <span className="muted" role="status" title={clockErr}>clock stale</span> : null}
        <span className="muted rp-name" title={s?.session_id}>{s ? `${s.symbol} · ${s.session_id}` : ''}</span>
        <button onClick={onExit} title="Back to live data">Exit replay</button>
      </div>
    );
  }

  const recordable = source !== 'replay' && !!source && !!symbol;
  return (
    <div className="of-replay" ref={rootRef}>
      {recordable ? (
        <button className={rec ? 'rec-on' : ''} onClick={toggleRec} title={rec ? 'Stop recording' : 'Record trades and the order book of this symbol to disk (keeps going with this window closed)'}>
          <span className="rec-dot" />{rec ? 'Stop' : 'Record'}
        </button>
      ) : null}
      {rec ? <span className="rec-info">REC {fmtDuration(rec.start_ms ? Date.now() - rec.start_ms : 0)} · {rec.trades.toLocaleString()} trades · {fmtBytes(rec.bytes)}{rec.status !== 'recording' ? ` · ${rec.status}` : ''}</span> : null}
      {active.filter((r) => r !== rec).length ? <span className="muted">also recording: {active.filter((r) => r !== rec).map((r) => r.symbol).join(', ')}</span> : null}
      <div className="rp-menu-wrap">
        <button onClick={() => { setMenu(menu === 'sessions' ? '' : 'sessions'); refresh(); }}>Replay… {sessions.length ? `(${sessions.length})` : ''}</button>
        {menu === 'sessions' ? (
          <div className="menu rp-menu">
            {caps ? <div className="muted rp-caps">Recordings: {fmtBytes(sessions.reduce((a, s) => a + (s.bytes || 0), 0))} used · cap {fmtBytes(caps.session_cap)} per session, {fmtBytes(caps.total_cap)} in all · kept {caps.retention_days} days</div> : null}
            {!sessions.length ? <div className="muted rp-empty">{recErr ? `${recErr} An empty list here does not mean there are none.` : 'No recordings yet. Press Record, or backfill a range of Binance trades.'}</div> : null}
            {sessions.map((s) => (
              <div key={s.id} className="rp-row">
                <div className="rp-row-main">
                  <b>{sessionLabel(s)}</b>
                  <span className="muted">{(s.trades || 0).toLocaleString()} trades · {s.book_records ? `${s.book_records.toLocaleString()} book records` : 'no book (trades only)'} · {fmtBytes(s.bytes)}{s.status && s.status !== 'done' ? ` · ${s.status}` : ''}</span>
                </div>
                <button disabled={!s.trades} onClick={() => { setMenu(''); onReplay(s.id); }}>Replay</button>
                <button className="rp-del" disabled={s.status === 'recording'} title="Delete this recording" onClick={() => del(s.id)}>✕</button>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      <div className="rp-menu-wrap">
        <button onClick={() => setMenu(menu === 'backfill' ? '' : 'backfill')} title="Download historical Binance trades for a time range, to replay as a footprint">Backfill…</button>
        {menu === 'backfill' ? (
          <div className="menu rp-menu rp-bf">
            <div className="muted">Binance aggregated trades (free, public). Footprint and CVD replay; the heatmap needs a recording.</div>
            <label className="inline">Market <select value={bfMarket} onChange={(e) => setBfMarket(e.target.value)}>
              <option value="binance-futures">USD-M futures</option><option value="binance-spot">Spot</option></select></label>
            <label className="inline">From <input type="datetime-local" value={bfFrom} onChange={(e) => setBfFrom(e.target.value)} /></label>
            <label className="inline">To <input type="datetime-local" value={bfTo} onChange={(e) => setBfTo(e.target.value)} /></label>
            <div className="rp-bf-actions"><span className="muted">{symbol}</span><button className="primary" onClick={startBackfill} disabled={!!running || !symbol}>Start</button></div>
          </div>
        ) : null}
      </div>
      {running ? (
        <span className="rp-job">
          backfill {running.symbol} <progress max={1} value={running.progress} /> {Math.round(running.progress * 100)}% · {running.trades.toLocaleString()}
          <button onClick={() => api('/orderflow/backfill/cancel', { json: { id: running.id } }).catch((e) => toast(`Cancel backfill: ${e.message}`, 'bad'))}>Cancel</button>
        </span>
      ) : null}
    </div>
  );
}
