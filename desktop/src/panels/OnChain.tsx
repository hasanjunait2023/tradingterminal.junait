// BTC on-chain basic stats (mempool.space public API, free, no key), fetched by the
// engine (renderer CSP allows only the local engine) and polled slowly — 60s, only
// while this panel is actually visible, aborted on unmount. Honest scope: block
// height, mempool, recommended fees, hashrate, difficulty. SOPR / realized cap /
// supply-in-profit need paid data (Glassnode etc.) and are not shown or faked.
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { PanelState, StaleNote, loadError } from './PanelState';
import {
  ONCHAIN_POLL_MS, fmtDifficulty, fmtFee, fmtHashrate, fmtInt, fmtPct, fmtSatBtc,
  fmtSignedPct, fmtVsize, hasOnChainData, isOnChainStale, onChainAgeLabel,
  parseOnChain, type OnChainStats,
} from './onchainModel.ts';
import './panels.css';
import './onchain.css';

export function OnChain() {
  const [stats, setStats] = useState<OnChainStats | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const rootRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);

  const load = (force = false) => {
    abortRef.current?.abort();
    const ctl = new AbortController();
    abortRef.current = ctl;
    setBusy(true);
    api(`/crypto/onchain${force ? '?force=true' : ''}`, { signal: ctl.signal, timeoutMs: 15_000 })
      .then((r) => { setStats(parseOnChain(r)); setNow(Date.now()); setErr(''); })
      .catch((e) => { if (!ctl.signal.aborted) setErr(loadError('On-chain stats', e)); })
      .finally(() => { if (!ctl.signal.aborted) setBusy(false); });
  };
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let visible = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer) return;
      loadRef.current();
      timer = setInterval(() => { if (!document.hidden) loadRef.current(); }, ONCHAIN_POLL_MS);
    };
    const stop = () => { if (timer) { clearInterval(timer); timer = null; } };
    // Poll only while the panel is on screen (an inactive dock tab is display:none,
    // so it never intersects); the age label ticks at the same slow cadence.
    const io = typeof IntersectionObserver !== 'undefined' && rootRef.current
      ? new IntersectionObserver(([e]) => { visible = e.isIntersecting; if (visible) start(); else stop(); })
      : null;
    if (io && rootRef.current) io.observe(rootRef.current); else start();
    const age = setInterval(() => setNow(Date.now()), 15_000);
    return () => { io?.disconnect(); stop(); clearInterval(age); abortRef.current?.abort(); };
  }, []);

  const s = stats;
  const stale = s != null && isOnChainStale(s, now);
  const partial = s != null && s.errors.length > 0;
  const rows: [string, string, string?][] = s ? [
    ['Block height', fmtInt(s.blockHeight)],
    ['Mempool transactions', fmtInt(s.mempoolCount)],
    ['Mempool size', fmtVsize(s.mempoolVsize), 'virtual size of unconfirmed transactions'],
    ['Mempool total fees', fmtSatBtc(s.mempoolTotalFeeSat)],
    ['Fee — fastest (next block)', fmtFee(s.feesSatVb.fastest)],
    ['Fee — ~30 min', fmtFee(s.feesSatVb.halfHour)],
    ['Fee — ~1 hour', fmtFee(s.feesSatVb.hour)],
    ['Fee — economy / minimum', `${fmtFee(s.feesSatVb.economy)} / ${fmtFee(s.feesSatVb.minimum)}`],
    ['Hashrate (3-day avg)', fmtHashrate(s.hashrateHs)],
    ['Difficulty', fmtDifficulty(s.difficulty)],
    ['Next adjustment', s.adjustment.changePct == null ? '—'
      : `${fmtSignedPct(s.adjustment.changePct)} in ${fmtInt(s.adjustment.remainingBlocks)} blocks (${fmtPct(s.adjustment.progressPct)} through the epoch)`,
      s.adjustment.estimatedRetargetMs ? `estimated ${new Date(s.adjustment.estimatedRetargetMs).toLocaleString()}` : undefined],
  ] : [];

  return (
    <div className="table-panel onchain" ref={rootRef}>
      <div className="panel-bar wrap">
        <b>BTC on-chain</b>
        <span className="muted">basic chain stats · source {s?.source ?? 'mempool.space'} (free public API)</span>
        <span className="muted">updated {onChainAgeLabel(s?.fetchedAtMs ?? null, now)}{stale ? ' · stale' : ''}</span>
        <button disabled={busy} onClick={() => load(true)}>{busy ? 'Refreshing…' : 'Refresh'}</button>
      </div>
      {err && !(s && hasOnChainData(s)) && (
        <PanelState message={`${err} Block height, mempool and fees appear here once mempool.space answers (the PC may be offline).`} onRetry={() => load(true)} />
      )}
      {err && s && hasOnChainData(s) && <StaleNote message={`${err} Showing the last loaded stats.`} onRetry={() => load(true)} />}
      {!err && partial && (
        <StaleNote message={`Partial data — ${s!.errors.join(', ')} did not answer this fetch; those rows show —.`} onRetry={() => load(true)} />
      )}
      {!err && !s && <div className="placeholder">Loading on-chain stats…</div>}
      {s && (
        <table className="onchain-table">
          <tbody>{rows.map(([label, value, note]) => (
            <tr key={label}><td className="muted">{label}</td><td>{value}{note && <span className="muted"> · {note}</span>}</td></tr>
          ))}</tbody>
        </table>
      )}
      <div className="muted small-note">
        Basic free chain stats only. SOPR, realized cap, supply in profit and the rest of
        TradingView's ~70 on-chain metrics need paid data (e.g. Glassnode) — not included,
        nothing here is estimated. Refreshes every 60s while this panel is open.
      </div>
    </div>
  );
}
