import { useState } from 'react';
import { api } from '../lib/api';
import { Settings } from './Settings';
import { setState, toast, useApp } from '../lib/store';

function Meter({ used, limit, label }: { used: number; limit: number; label: string }) {
  const frac = Math.min(1, limit ? used / limit : 0);
  const tone = frac >= 0.8 ? 'bad' : frac >= 0.5 ? 'warn' : 'good';
  return (
    <div className="meter" title={`${label}: ${used.toFixed(2)}% used of ${limit}%`}>
      <span>{label}</span>
      <div className="bar"><div className={`fill ${tone}`} style={{ width: `${frac * 100}%` }} /></div>
      <span className={tone}>{(limit - used).toFixed(2)}% left</span>
    </div>
  );
}

const WORKSPACES: [string, string][] = [['chart', 'Chart'], ['market', 'Market'], ['quant', 'Quant'], ['flow', 'Order flow']];

export function TopBar({ workspace, onWorkspace }: { workspace: string; onWorkspace: (w: string) => void }) {
  const accounts = useApp((s) => s.accounts);
  const activeId = useApp((s) => s.activeAccount);
  const connected = useApp((s) => s.connected);
  const a = accounts[activeId];
  const [settings, setSettings] = useState(false);

  async function kill() {
    if (!a) return;
    const on = !a.kill_switch;
    if (on && !confirm(`Kill switch on ${a.name}: block new orders and close every position?`)) return;
    try {
      await api(`/accounts/${encodeURIComponent(a.id)}/kill`, { json: { on, close_positions: on } });
      toast(on ? `Kill switch ON for ${a.name}` : `Kill switch off for ${a.name}`, on ? 'bad' : 'good');
    } catch (e: any) { toast(e.message, 'bad'); }
  }

  return (
    <header className="topbar">
      <div className={`dot ${connected ? (a?.status === 'connected' ? 'ok' : 'warn') : 'bad'}`} title={connected ? a?.status : 'engine disconnected'} />
      <select className="acct-select" value={activeId} style={{ borderColor: a?.color }}
        onChange={(e) => setState({ activeAccount: e.target.value })}>
        {Object.values(accounts).map((x) => (
          <option key={x.id} value={x.id}>{x.name} · {x.kind.toUpperCase()}{x.status !== 'connected' ? ' (offline)' : ''}</option>
        ))}
      </select>
      {a && a.equity != null && (
        <>
          <div className="kv"><span>Equity</span><b>{a.equity.toFixed(2)} {a.currency}</b></div>
          <div className="kv"><span>Today</span><b className={(a.pnl_today ?? 0) >= 0 ? 'good' : 'bad'}>{(a.pnl_today ?? 0).toFixed(2)}</b></div>
          <Meter label="Daily" used={a.daily_loss_used_pct ?? 0} limit={a.daily_loss_limit_pct ?? 5} />
          <Meter label="Max DD" used={a.drawdown_pct ?? 0} limit={a.max_dd_pct ?? 20} />
          <div className="kv" title="order round trip, median / 95th percentile"><span>Latency</span><b>{a.latency_ms_p50 ?? '–'} / {a.latency_ms_p95 ?? '–'} ms</b></div>
          {(a.locked || a.kill_switch) && <div className="locked">⛔ {a.kill_switch ? 'Kill switch' : a.lock_reason}</div>}
        </>
      )}
      <div className="spacer" />
      <nav className="ws-switch">
        {WORKSPACES.map(([w, label]) => (
          <button key={w} className={workspace === w ? 'on' : ''} onClick={() => onWorkspace(w)}>{label}</button>
        ))}
      </nav>
      {window.tt && <button onClick={() => window.tt!.newWindow({ workspace })} title="Open another window (drag it to another monitor)">⧉</button>}
      <button onClick={() => setSettings(true)} title="Accounts and AI keys">⚙</button>
      <button className={`kill ${a?.kill_switch ? 'on' : ''}`} onClick={kill}>{a?.kill_switch ? 'Kill ON' : 'Kill'}</button>
      {settings && <Settings onClose={() => setSettings(false)} />}
    </header>
  );
}
