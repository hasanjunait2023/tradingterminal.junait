import { useEffect, useState } from 'react';
import { api, onEvent } from '../lib/api';
import { Settings } from './Settings';
import { AppMenu, Bell } from './AppChrome';
import { setState, toast, useApp, type AccountView } from '../lib/store';
import { fmtMoney, guardMeters } from './manageRules';
import { newsLockChip } from './newsLock';
import { Icon } from './Icon';
import { copierChip } from './copierRules';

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

/** Live equity guard: room left before each own / prop limit acts, coloured at the warning and the buffer. */
function GuardBar({ a }: { a: AccountView }) {
  const meters = guardMeters(a.guard, a.currency);
  const nl = newsLockChip(a.news_lock);
  const newsChip = nl && <span className={`chip ${nl.tone}`} title={nl.title}>{nl.text}</span>;
  if (!meters.length) return (
    <>
      <Meter label="Daily" used={a.daily_loss_used_pct ?? 0} limit={a.daily_loss_limit_pct ?? 5} />
      <Meter label="Max DD" used={a.drawdown_pct ?? 0} limit={a.max_dd_pct ?? 20} />
      {newsChip}
    </>
  );
  return (
    <div className="guard-bar" role="group" aria-label="Loss limits">
      {meters.map((m) => (
        <div key={m.rule} className={`guard-meter ${m.tone}`} title={m.tooltip}>
          <span className="g-label">{m.short}</span>
          <div className="g-track" role="meter" aria-label={`${m.short} loss used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(m.fill * 100)}
            aria-valuetext={`${Math.round(m.fill * 100)}% of the limit used, ${fmtMoney(m.room, a.currency)} left`}>
            <div className={`g-fill ${m.tone}`} style={{ width: `${m.fill * 100}%` }} />
            <i className="g-tick warn" style={{ left: `${m.warnAt * 100}%` }} />
            {m.breachAt < 1 && <i className="g-tick buffer" style={{ left: `${m.breachAt * 100}%` }} />}
          </div>
          <span className={`g-room ${m.tone}`}>{fmtMoney(m.room)} left</span>
        </div>
      ))}
      {a.day_start_provisional && <span className="chip warn" title="The engine started during the trading day before the broker clock was confirmed (market closed or no fresh tick yet). Today's loss reference may still change once it is.">Day start provisional</span>}
      {a.clock_ok === false && !a.day_start_provisional && <span className="chip warn" title="No fresh tick confirms the broker clock yet, so the trading-day window can't be trusted. Usually the market is closed.">Clock not confirmed</span>}
      {newsChip}
    </div>
  );
}

/** Copier state at a glance in every workspace (UX-20): chip only while copying or errored. */
function CopierChip() {
  const accounts = useApp((s) => s.accounts);
  const [chip, setChip] = useState<ReturnType<typeof copierChip>>(null);
  useEffect(() => {
    let alive = true;
    const load = () => api('/copier').then((d) => { if (alive) setChip(copierChip(d.status, d.config, Object.values(accounts))); }).catch(() => {});
    load();
    const id = setInterval(load, 10_000);
    const off = onEvent((e) => { if (e.type === 'copier') load(); });
    return () => { alive = false; clearInterval(id); off(); };
    // accounts only label the chip; re-polling on every account tick would churn the API
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (!chip) return null;
  return <span className={`chip ${chip.tone}`} role="status" title={chip.title}>{chip.text}</span>;
}

const WORKSPACES: [string, string][] = [['chart', 'Chart'], ['market', 'Market'], ['quant', 'Quant'], ['flow', 'Order flow'], ['tech', 'Technicals']];

export function TopBar({ workspace, onWorkspace, onShortcuts }: { workspace: string; onWorkspace: (w: string) => void; onShortcuts: () => void }) {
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
          <option key={x.id} value={x.id}>{x.name} · {x.kind}{x.status !== 'connected' ? ' (offline)' : ''}</option>
        ))}
      </select>
      {a && a.equity != null && (
        <>
          <div className="kv"><span>Equity</span><b>{a.equity.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} {a.currency}</b></div>
          <div className="kv"><span>Today</span><b className={(a.pnl_today ?? 0) >= 0 ? 'good' : 'bad'}>{(a.pnl_today ?? 0).toFixed(2)}</b></div>
          <GuardBar a={a} />
          <div className="kv" title="order round trip, median / 95th percentile"><span>Latency</span><b>{a.latency_ms_p50 ?? '–'} / {a.latency_ms_p95 ?? '–'} ms</b></div>
          {(a.locked || a.kill_switch) && <div className="locked" role="status" title={a.kill_switch ? 'Kill switch is on: new orders are blocked' : `Locked: ${a.lock_reason}. New orders are blocked until it clears.`}><Icon name="stop" />{a.kill_switch ? 'Kill switch' : a.lock_reason}</div>}
        </>
      )}
      <CopierChip />
      <div className="spacer" />
      <nav className="ws-switch">
        {WORKSPACES.map(([w, label]) => (
          <button key={w} className={workspace === w ? 'on' : ''} onClick={() => onWorkspace(w)}>{label}</button>
        ))}
      </nav>
      {window.tt && <button onClick={() => window.tt!.newWindow({ workspace })} title="Open another window (drag it to another monitor)" aria-label="New window"><Icon name="window" /></button>}
      <Bell />
      <button onClick={() => setSettings(true)} title="Accounts and AI keys" aria-label="Settings"><Icon name="settings" /></button>
      <AppMenu onShortcuts={onShortcuts} />
      <button className={`kill ${a?.kill_switch ? 'on' : ''}`} onClick={kill}>{a?.kill_switch ? 'Kill ON' : 'Kill'}</button>
      {settings && <Settings onClose={() => setSettings(false)} />}
    </header>
  );
}
