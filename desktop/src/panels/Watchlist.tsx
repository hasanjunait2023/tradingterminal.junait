import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, watch } from '../lib/api';
import { useApp, warn, resolveWarn } from '../lib/store';
import { setChartSymbol } from '../lib/chartBridge';
import {
  FLAG_COLORS, activeList, dayChange, digitsFor, filterByFlag, formatChange, formatPct,
  formatPrice, formatSpreadPips, groupSymbols, moveWithinGroup, nextListName, parseState,
  resolveDeduped, resolveSymbol, sortSymbols, splitSup, type FlagColor, type WatchState,
} from './watchlistRules';
import { PAIR_TAB_EVENT, pairTabQueue } from './chartTabs';
import './watchlist.css';
import { StaleNote, loadError } from './PanelState';
import { PairIcon } from './PairIcon';

// Boss's watchlist (2026-12-22 screenshots): grouped pairs, colour flags, custom lists,
// Symbol | Last | Chg | Chg%. No lag/blinking: each row subscribes ONLY to its own quote
// object, so a tick re-renders that row's numbers and nothing else. Day change is live
// vs the previous daily close from the engine /screener (prev_close) — never invented;
// unavailable symbols render locked/greyed with no fake price.

interface Stat { prev_close?: number; change_pct?: number; atr_pct?: number; rating?: number; error?: string }

const load = (): WatchState => parseState(localStorage.getItem('tt.watchlist.v1'), localStorage.getItem('tt.watch'));

export function Watchlist() {
  const acc = useApp((s) => s.activeAccount);
  const active = useApp((s) => s.activeSymbol);
  const [st, setSt] = useState<WatchState>(load);
  const [all, setAll] = useState<string[] | null>(null);
  const [stats, setStats] = useState<Record<string, Stat>>({});
  const [flagFilter, setFlagFilter] = useState<FlagColor | null>(null);
  const [adding, setAdding] = useState(false);
  const [add, setAdd] = useState('');
  const [menu, setMenu] = useState(false);
  const [ctx, setCtx] = useState<{ sym: string; x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<string | null>(null);
  const [statsErr, setStatsErr] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => { localStorage.setItem('tt.watchlist.v1', JSON.stringify(st)); }, [st]);
  useEffect(() => {
    if (!acc) return;
    // Self-healing symbol list (Boss 2026-12-24: money chapter, no frontline
    // scary error): retry with backoff forever, keep the last-good list,
    // detail goes to the warnings centre and resolves itself on recovery.
    let stop = false; let timer: ReturnType<typeof setTimeout>; let delay = 2000;
    const loadSyms = () => api<string[]>(`/symbols/${encodeURIComponent(acc)}`)
      .then((s) => { if (!stop) { setAll(s); resolveWarn(`symbols-${acc}`); } })
      .catch((e) => {
        if (stop) return;
        warn('Symbol list is reconnecting — showing symbols unlocked meanwhile.',
          'warn', { key: `symbols-${acc}`, source: 'watchlist', detail: loadError('The account symbol list', e) });
        timer = setTimeout(loadSyms, delay); delay = Math.min(30000, delay * 2);
      });
    loadSyms();
    return () => { stop = true; clearTimeout(timer); };
  }, [acc]);

  const list = activeList(st);
  const available = useMemo(() => (all ? new Set(all.map((s) => s.toUpperCase())) : null), [all]);
  const resolved = useMemo(() => resolveDeduped(list.symbols, available), [list.symbols, available]);
  const visible = useMemo(() => {
    const pct: Record<string, number | null> = {};
    for (const s of resolved) pct[s] = stats[s]?.change_pct ?? null;
    return sortSymbols(filterByFlag(resolved, st.flags, flagFilter), st.sort, pct);
  }, [resolved, st.flags, flagFilter, st.sort, stats]);
  const groups = useMemo(() => groupSymbols(visible), [visible]);

  // watch only symbols the account actually has; locked rows get no subscription
  const watchKey = resolved.filter((s) => !available || available.has(s)).join(',');
  useEffect(() => {
    if (!acc || !watchKey) return;
    const syms = watchKey.split(',');
    syms.forEach((s) => watch(acc, s, true));
    return () => syms.forEach((s) => watch(acc, s, false));
  }, [acc, watchKey]);

  // prev-close / rating / ATR per symbol, refreshed every 30 s (not per tick)
  useEffect(() => {
    if (!acc || !watchKey) return;
    const syms = watchKey.split(',');
    const loadStats = () => api<any[]>('/screener', { json: { account_id: acc, symbols: syms, timeframe: '1D' } })
      .then((rows) => { setStats(Object.fromEntries(rows.map((r) => [r.symbol, r]))); setStatsErr(''); })
      .catch((e) => setStatsErr(loadError('Day change and ratings', e)));
    loadStats();
    const t = setInterval(loadStats, 30_000);
    return () => clearInterval(t);
  }, [acc, watchKey]);

  const patch = useCallback((p: Partial<WatchState>) => setSt((s) => ({ ...s, ...p })), []);
  // Rows render RESOLVED symbols (OILUSD -> USOIL); list mutations must map back
  // to the stored entry or drag duplicates / context-remove no-ops (review note).
  const listRef = useRef<string[]>([]); listRef.current = list.symbols;
  const availRef = useRef<Set<string> | null>(null); availRef.current = available;
  const dragRef = useRef<string | null>(null); dragRef.current = drag;
  const toListSym = useCallback((resolvedSym: string) =>
    listRef.current.find((x) => resolveSymbol(x, availRef.current) === resolvedSym) ?? resolvedSym, []);
  const rowRemove = useCallback((sym: string) => {
    const entry = toListSym(sym);
    setSt((s) => ({ ...s, lists: s.lists.map((l) => (l.id === s.activeListId ? { ...l, symbols: l.symbols.filter((x) => x !== entry) } : l)) }));
  }, [toListSym]);
  const rowCtx = useCallback((sym: string, x: number, y: number) => setCtx({
    sym, x: Math.max(4, Math.min(x, window.innerWidth - 198)),
    y: Math.max(4, Math.min(y, window.innerHeight - 170)),
  }), []);
  // Double-click: open the pair in a NEW chart tab (single click loads it in
  // the current tab). The main chart panel handles the event and signals so
  // with preventDefault; if none is mounted (Market workspace grid), queue it
  // and open the Chart panel, which drains the queue on mount. Either way the
  // Chart panel is brought forward so the new tab is what Boss sees.
  const rowOpenTab = useCallback((sym: string) => {
    if (document.fullscreenElement) document.exitFullscreen()
      .catch((e) => console.warn('[watchlist] exit fullscreen failed, tab still opens:', e)); // fullscreen state is visible on screen
    const ev = new CustomEvent(PAIR_TAB_EVENT, { detail: { symbol: sym }, cancelable: true });
    if (window.dispatchEvent(ev)) pairTabQueue.push(sym); // unhandled: no chart panel yet
    window.dispatchEvent(new CustomEvent('tt:open-panel', { detail: { id: 'chart', title: 'Chart' } }));
  }, []);
  const rowDragStart = useCallback((sym: string) => setDrag(sym), []);
  const rowDragEnd = useCallback(() => setDrag(null), []);
  const rowDrop = useCallback((sym: string) => {
    const d = dragRef.current;
    if (d && d !== sym) {
      const from = toListSym(d); const before = toListSym(sym);
      setSt((s) => ({ ...s, lists: s.lists.map((l) => (l.id === s.activeListId ? { ...l, symbols: moveWithinGroup(l.symbols, from, before) } : l)) }));
    }
    setDrag(null);
  }, [toListSym]);
  const patchList = useCallback((symbols: string[]) =>
    setSt((s) => ({ ...s, lists: s.lists.map((l) => (l.id === s.activeListId ? { ...l, symbols } : l)) })), []);

  const addSymbol = () => {
    const s = add.trim().toUpperCase();
    if (s && !list.symbols.includes(s)) patchList([...list.symbols, s]);
    setAdd(''); setAdding(false);
  };
  const newList = () => {
    const name = nextListName(st.lists);
    const id = `list-${Date.now()}`;
    patch({ lists: [...st.lists, { id, name, symbols: [] }], activeListId: id });
    setMenu(false);
  };

  return (
    <div className="wl" ref={rootRef} onClick={() => { setCtx(null); setMenu(false); }}>
      <div className="wl-head">
        <select value={st.activeListId} title="Watchlist" onClick={(e) => e.stopPropagation()}
          onChange={(e) => patch({ activeListId: e.target.value })}>
          {st.lists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        <span className="spacer" />
        <button className="wl-icon-btn" title="Add symbol" onClick={(e) => { e.stopPropagation(); setAdding(!adding); }}>+</button>
        <button className="wl-icon-btn" title="Expand" onClick={(e) => {
          e.stopPropagation();
          // fullscreen is a view nicety; failure leaves the panel as-is, visibly
          // not fullscreen — logged, never a warning-centre entry for a view toggle
          if (document.fullscreenElement) document.exitFullscreen()
            .catch((e) => console.warn('[watchlist] exit fullscreen failed:', e));
          else rootRef.current?.requestFullscreen?.()
            .catch((e) => console.warn('[watchlist] enter fullscreen failed:', e));
        }}>⛶</button>
        <button className="wl-icon-btn" title="Watchlist menu" onClick={(e) => { e.stopPropagation(); setMenu(!menu); }}>…</button>
        {menu && (
          <div className="wl-menu" onClick={(e) => e.stopPropagation()}>
            <button type="button" className="menu-item" onClick={newList}>New list</button>
            <button type="button" className="menu-item" onClick={() => {
              const name = window.prompt('List name', list.name)?.trim();
              if (name) setSt((s) => ({ ...s, lists: s.lists.map((l) => (l.id === s.activeListId ? { ...l, name } : l)) }));
              setMenu(false);
            }}>Rename list</button>
            {list.id !== 'all' && <button type="button" className="menu-item" onClick={() => {
              patch({ lists: st.lists.filter((l) => l.id !== list.id), activeListId: 'all' }); setMenu(false);
            }}>Delete list</button>}
            <div className="menu-sep" />
            {([['manual', 'Sort: manual'], ['symbol', 'Sort: symbol'], ['changePct', 'Sort: change %']] as const).map(([v, label]) => (
              <button type="button" key={v} className="menu-item" onClick={() => { patch({ sort: v }); setMenu(false); }}>
                {label}{st.sort === v ? ' ✓' : ''}
              </button>
            ))}
            <button type="button" className="menu-item" onClick={() => { patch({ extraCols: !st.extraCols }); setMenu(false); }}>
              Bid/Ask/Spread columns{st.extraCols ? ' ✓' : ''}
            </button>
          </div>
        )}
      </div>

      <div className="wl-flags">
        <button className={`wl-chip ${flagFilter === null ? 'on' : ''}`} title="All symbols"
          onClick={() => setFlagFilter(null)}>A</button>
        {FLAG_COLORS.map((c) => (
          <button key={c} className={`wl-chip ${flagFilter === c ? 'on' : ''}`} title={`${c} flag`}
            onClick={() => setFlagFilter(flagFilter === c ? null : c)}>
            <span className={`flag flag-${c}`} />
          </button>
        ))}
        {st.lists.filter((l) => l.id !== 'all').map((l) => (
          <button key={l.id} className={`wl-chip ${st.activeListId === l.id ? 'on' : ''}`} title={l.name}
            onClick={() => patch({ activeListId: l.id })}>{l.name.slice(0, 1).toUpperCase()}</button>
        ))}
        <button className="wl-chip" title="New list" onClick={newList}>+</button>
      </div>

      {adding && (
        <div className="wl-add">
          <input autoFocus list="tt-symbols" value={add} placeholder="Add symbol"
            onChange={(e) => setAdd(e.target.value.toUpperCase())}
            onKeyDown={(e) => { if (e.key === 'Enter') addSymbol(); if (e.key === 'Escape') setAdding(false); }} />
          <datalist id="tt-symbols">{(all || []).map((s) => <option key={s} value={s} />)}</datalist>
          <button onClick={addSymbol}>Add</button>
        </div>
      )}

      {statsErr && <StaleNote message={`${statsErr} Prices still update; change and rating may be missing or stale.`} />}
      <div className="wl-scroll">
        <table className={st.extraCols ? 'wl-extra' : undefined}>
          {!st.extraCols && <colgroup><col className="wl-c-sym" /><col className="wl-c-last" />
            <col className="wl-c-chg" /><col className="wl-c-pct" /><col className="wl-c-x" /></colgroup>}
          <thead><tr>
            <th>Symbol</th><th>Last</th><th>Chg</th><th>Chg%</th>
            {st.extraCols && <><th>Bid</th><th>Ask</th><th>Spread</th><th>Age</th><th>Rating</th></>}
            <th />
          </tr></thead>
          <tbody>
            {groups.map((g) => (
              <Fragment key={g.name}>
                <tr key={`g-${g.name}`} className="wl-group" onClick={() =>
                  patch({ collapsed: { ...st.collapsed, [g.name]: !st.collapsed[g.name] } })}>
                  <td colSpan={st.extraCols ? 10 : 5}>
                    <span className="chev">{st.collapsed[g.name] ? '›' : '⌄'}</span>{g.name}
                  </td>
                </tr>
                {!st.collapsed[g.name] && g.symbols.map((s) => (
                  <Row key={s} sym={s} acc={acc} active={s === active}
                    locked={!!available && !available.has(s)}
                    flag={st.flags[s]} stat={stats[s]} extraCols={st.extraCols}
                    dragging={drag === s}
                    onRemove={rowRemove} onCtx={rowCtx} onOpenTab={rowOpenTab}
                    onDragStart={rowDragStart} onDragEnd={rowDragEnd} onDrop={rowDrop} />
                ))}
              </Fragment>
            ))}
            {!visible.length && <tr><td colSpan={st.extraCols ? 10 : 5} className="placeholder">No symbols in this list. Use + to add one; its live price will appear here.</td></tr>}
          </tbody>
        </table>
      </div>

      {ctx && (
        <div className="wl-ctx" style={{ left: ctx.x, top: ctx.y }} onClick={(e) => e.stopPropagation()}>
          <div className="flags-row">
            {FLAG_COLORS.map((c) => (
              <button key={c} className={`flag-${c} ${st.flags[ctx.sym] === c ? 'on' : ''}`} title={c}
                onClick={() => {
                  const flags = { ...st.flags };
                  if (flags[ctx.sym] === c) delete flags[ctx.sym]; else flags[ctx.sym] = c;
                  patch({ flags }); setCtx(null);
                }} />
            ))}
          </div>
          {st.lists.filter((l) => l.id !== st.activeListId).map((l) => (
            <button type="button" key={l.id} className="menu-item" onClick={() => {
              const entry = toListSym(ctx.sym);
              if (!l.symbols.includes(entry))
                setSt((s) => ({ ...s, lists: s.lists.map((x) => (x.id === l.id ? { ...x, symbols: [...x.symbols, entry] } : x)) }));
              setCtx(null);
            }}>Add to {l.name}</button>
          ))}
          <button type="button" className="menu-item" onClick={() => {
            rowRemove(ctx.sym); setCtx(null);
          }}>Remove from list</button>
        </div>
      )}
    </div>
  );
}

const Row = memo(function Row(p: {
  sym: string; acc: string; active: boolean; locked: boolean; flag?: FlagColor;
  stat?: Stat; extraCols: boolean; dragging: boolean;
  onRemove: (sym: string) => void; onCtx: (sym: string, x: number, y: number) => void;
  onOpenTab: (sym: string) => void;
  onDragStart: (sym: string) => void; onDragEnd: () => void; onDrop: (sym: string) => void;
}) {
  // isolated subscription: only THIS row re-renders when its own tick lands;
  // the age clock lives in the row so the parent never re-renders on a timer
  const q = useApp((s) => s.quotes[`${p.acc}|${p.sym}`]);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 2000); return () => clearInterval(t); }, []);
  const digits = digitsFor(p.sym);
  const last = q?.bid ?? null;
  const dc = dayChange(last, p.stat?.prev_close);
  const [main, sup] = splitSup(last, digits);
  const tone = dc == null ? 'muted' : dc.change > 0 ? 'good' : dc.change < 0 ? 'bad' : '';
  const stale = !!q && now - q.time_ms > 5000;
  const age = q ? Math.max(0, Math.round((now - q.time_ms) / 1000)) : null;
  return (
    <tr className={`wl-row ${p.active ? 'active' : ''} ${p.locked ? 'wl-locked' : ''} ${stale ? 'stale' : ''} ${p.dragging ? 'dragging' : ''}`}
      draggable={!p.locked}
      onDragStart={() => p.onDragStart(p.sym)} onDragEnd={p.onDragEnd}
      onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); p.onDrop(p.sym); }}
      onClick={() => { if (!p.locked) setChartSymbol(p.sym); }}
      onDoubleClick={(e) => {
        // the × button's double-click must not also open a tab
        if (p.locked || (e.target as HTMLElement).closest('button')) return;
        p.onOpenTab(p.sym);
      }}
      onContextMenu={(e) => { e.preventDefault(); p.onCtx(p.sym, e.clientX, e.clientY); }}
      title={p.locked ? `${p.sym} unavailable` : `${p.sym}${stale ? ` · ${age}s old` : ''}`}>
      <td><span className="sym">
        <PairIcon symbol={p.sym} size="md" />
        {p.flag && <span className={`flag-dot flag-${p.flag}`} />}
        <span className="sym-text">{p.sym}</span>
      </span></td>
      {p.locked ? (
        <td colSpan={p.extraCols ? 8 : 3}><span className="lock">Locked</span></td>
      ) : (<>
        <td>{main}{sup && <sup>{sup}</sup>}</td>
        <td className={tone}>{formatChange(dc?.change, digits)}</td>
        <td className={tone}>{formatPct(dc?.pct)}</td>
        {p.extraCols && <>
          <td>{formatPrice(q?.bid, digits)}</td>
          <td>{formatPrice(q?.ask, digits)}</td>
          <td>{q ? formatSpreadPips(q.bid, q.ask, p.sym, digits) : '—'}</td>
          <td className={stale ? 'bad' : 'muted'}>{age == null ? '—' : `${age}s`}</td>
          <td className={(p.stat?.rating ?? 0) > 0.1 ? 'good' : (p.stat?.rating ?? 0) < -0.1 ? 'bad' : 'muted'}>
            {p.stat?.rating == null ? '—' : p.stat.rating > 0.5 ? 'Strong buy' : p.stat.rating > 0.1 ? 'Buy'
              : p.stat.rating >= -0.1 ? 'Neutral' : p.stat.rating >= -0.5 ? 'Sell' : 'Strong sell'}
          </td>
        </>}
      </>)}
      <td><button className="x" title="Remove" aria-label={`Remove ${p.sym} from the watchlist`} onClick={(e) => { e.stopPropagation(); p.onRemove(p.sym); }}>×</button></td>
    </tr>
  );
});
