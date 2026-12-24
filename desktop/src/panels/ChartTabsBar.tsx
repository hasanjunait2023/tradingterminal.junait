// Symbol tab bar + TradingView-style layout picker + Link charts toggles.
// No store subscription: ticks never re-render this bar.
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { getState, warn, resolveWarn } from '../lib/store';
import { loadError } from './PanelState';
import { LAYOUT_ROWS, type ChartTab, type LinkState, type TabsState } from './chartTabs';
import { moveFavourite, toggleFavourite, toolLabel, toolIcon } from './drawingTools';
import { CROSSHAIR_MODES, type CrosshairMode } from './crosshairMode';
import { PairIcon } from './PairIcon';
import { Icon } from './Icon';
import { CUSTOM_TF_HINT, parseCustomTimeframe, tfLabel } from './chartTools';
import { toast } from '../lib/store';

const FALLBACK_SYMBOLS = ['XAUUSD', 'EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD',
  'EURGBP', 'EURJPY', 'GBPJPY', 'XAGUSD', 'BTCUSD', 'ETHUSD', 'USOIL', 'US30', 'NAS100', 'SPX500'];

interface Props {
  tabs: TabsState;
  layoutId: string;
  links: LinkState;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onAdd: (symbol: string) => void;
  onMove: (id: string, to: number) => void;
  onLayout: (layoutId: string) => void;
  onLinks: (links: LinkState) => void;
  // Drawing favourites live in this bar (not over the chart): the floating bar
  // covered Vela's own toolbar (symbol search, timeframe, Indicators).
  favs?: string[];
  onFavs?: (favs: string[]) => void;
  onFavArm?: (tool: string) => void;
  // Cursor mode (cross / horizontal-only / vertical-only), picked in the
  // Layout menu; ChartPanel owns + persists it and applies it to every cell.
  crosshairMode?: CrosshairMode;
  onCrosshairMode?: (mode: CrosshairMode) => void;
  /** chart tools (Boss 2026-12-24): fullscreen, chart settings, Pine editor,
   *  custom timeframe, session-break lines — all in this bar, no extra height */
  fullscreen?: boolean;
  onFullscreen?: () => void;
  onChartSettings?: () => void;
  onPine?: () => void;
  onCustomTf?: (tf: string) => void;
  sessionLines?: boolean;
  onSessionLines?: () => void;
}

export function ChartTabsBar(p: Props) {
  const [picker, setPicker] = useState(false);
  const [menu, setMenu] = useState(false);
  const [query, setQuery] = useState('');
  const [tfText, setTfText] = useState('');
  const [tfOpen, setTfOpen] = useState(false);
  const [symbols, setSymbols] = useState<string[]>([]);
  const dragId = useRef<string | null>(null);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (root.current && !root.current.contains(e.target as Node)) { setPicker(false); setMenu(false); }
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, []);

  const openPicker = () => {
    setPicker((v) => !v); setMenu(false); setQuery('');
    const acc = getState().activeAccount;
    if (acc && !symbols.length) api<string[]>(`/symbols/${encodeURIComponent(acc)}`)
      .then((s) => { setSymbols(s); resolveWarn(`symbols-${acc}`); })
      .catch((e) => warn('Symbol list is reconnecting — showing common symbols meanwhile.', 'warn', { key: `symbols-${acc}`, source: 'chart-tabs', detail: loadError('The account symbol list', e) }));
  };
  const list = (symbols.length ? symbols : FALLBACK_SYMBOLS)
    .filter((s) => s.toUpperCase().includes(query.trim().toUpperCase())).slice(0, 60);

  const linkRow = (label: string, key: keyof LinkState | null, title?: string) => (
    <label className={`tt-link-row${key ? '' : ' disabled'}`} title={title}>
      <span>{label}</span>
      <button type="button" role="switch" aria-checked={key ? p.links[key] : false} disabled={!key}
        className={`tt-switch${key && p.links[key] ? ' on' : ''}`}
        onClick={() => key && p.onLinks({ ...p.links, [key]: !p.links[key] })}>
        <span className="tt-switch-dot" />
      </button>
    </label>
  );

  return (
    <div className="tt-tabsbar" ref={root}>
      <div className="tt-tabs" role="tablist" aria-label="Symbol tabs">
        {p.tabs.tabs.map((t: ChartTab, i: number) => (
          <div key={t.id} role="tab" aria-selected={t.id === p.tabs.activeId}
            className={`tt-tab${t.id === p.tabs.activeId ? ' active' : ''}`}
            title={`${t.symbol} · ${tfLabel(t.timeframe)} (middle-click closes, drag to reorder)`}
            draggable
            onDragStart={() => { dragId.current = t.id; }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); if (dragId.current) p.onMove(dragId.current, i); dragId.current = null; }}
            onMouseDown={(e) => { if (e.button === 1) { e.preventDefault(); p.onClose(t.id); } }}
            onClick={() => p.onActivate(t.id)}>
            <PairIcon symbol={t.symbol} size="sm" />
            <span className="tt-tab-sym">{t.symbol}</span>
            <span className="tt-tab-tf">{tfLabel(t.timeframe)}</span>
            <button type="button" className="tt-tab-x" aria-label={`Close ${t.symbol} tab`}
              onClick={(e) => { e.stopPropagation(); p.onClose(t.id); }}>×</button>
          </div>
        ))}
        <button type="button" className="tt-tab-add" title="Open a symbol in a new tab" onClick={openPicker}>+</button>
      </div>

      {p.favs && p.favs.length > 0 && (
        <div className="fav-tools fav-inline" aria-label="Favourite drawing tools">
          <span className="fav-star" aria-hidden>★</span>
          {p.favs.map((t, i) => (
            <span key={t} className="fav-tool" draggable
              onDragStart={(e) => e.dataTransfer.setData('text/plain', t)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => { e.preventDefault(); p.onFavs?.(moveFavourite(p.favs!, e.dataTransfer.getData('text/plain'), i)); }}>
              <button title={toolLabel(t)} aria-label={toolLabel(t)} onClick={() => p.onFavArm?.(t)}><span aria-hidden>{toolIcon(t)}</span></button>
              <button className="fav-x" title={`Remove ${toolLabel(t)} from favourites`}
                onClick={() => p.onFavs?.(toggleFavourite(p.favs!, t))}>×</button>
            </span>
          ))}
        </div>
      )}
      <div className="tt-tabsbar-right">
        {tfOpen ? (
          <span className="tt-tf-custom">
            <input autoFocus value={tfText} placeholder="3m" aria-label="Custom timeframe, for example 3m"
              title={CUSTOM_TF_HINT}
              onChange={(e) => setTfText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') { setTfOpen(false); setTfText(''); }
                if (e.key !== 'Enter') return;
                const parsed = parseCustomTimeframe(tfText);
                if (!parsed) { toast(`Timeframe "${tfText}" is not supported. ${CUSTOM_TF_HINT}`, 'bad'); return; }
                p.onCustomTf?.(parsed.tf);
                setTfOpen(false); setTfText('');
              }} />
          </span>
        ) : (
          <button type="button" className="tt-tool-btn" title={`Custom timeframe (now ${tfLabel(p.tabs.tabs.find((t) => t.id === p.tabs.activeId)?.timeframe ?? '')}) — type e.g. 3m`}
            onClick={() => setTfOpen(true)}>
            {tfLabel(p.tabs.tabs.find((t) => t.id === p.tabs.activeId)?.timeframe ?? '')}<span aria-hidden>＋</span>
          </button>
        )}
        <button type="button" className="tt-tool-btn" title="Pine Editor — write and run Pine scripts"
          onClick={() => p.onPine?.()}>
          <Icon name="code" size={14} /> Pine
        </button>
        <button type="button" className={`tt-tool-btn${p.sessionLines ? ' on' : ''}`} aria-pressed={!!p.sessionLines}
          title={p.sessionLines ? 'Hide session break lines' : 'Show session break lines (Tokyo / London / New York opens)'}
          onClick={() => p.onSessionLines?.()}>
          <Icon name="list" size={14} /> Sessions
        </button>
        <button type="button" className="tt-tool-btn" title="Chart settings"
          onClick={() => p.onChartSettings?.()}>
          <Icon name="settings" size={14} />
        </button>
        <button type="button" className="tt-tool-btn" aria-pressed={!!p.fullscreen}
          title={p.fullscreen ? 'Exit chart fullscreen (Esc)' : 'Chart fullscreen'}
          onClick={() => p.onFullscreen?.()}>
          <Icon name={p.fullscreen ? 'minimize' : 'maximize'} size={14} />
        </button>
        <button type="button" className="tt-layout-btn" title="Chart layout + link charts"
          onClick={() => { setMenu((v) => !v); setPicker(false); }}>
          <span className="tt-layout-icon" aria-hidden>▦</span> Layout
        </button>
      </div>

      {picker && (
        <div className="tt-tab-picker">
          <input autoFocus value={query} placeholder="Search symbol…" aria-label="Search symbol"
            onChange={(e) => setQuery(e.target.value.toUpperCase())}
            onKeyDown={(e) => { if (e.key === 'Enter' && list[0]) { p.onAdd(list[0]); setPicker(false); } }} />          <div className="tt-tab-picker-list">
            {list.map((s) => (
              <button key={s} type="button" onClick={() => { p.onAdd(s); setPicker(false); }}><PairIcon symbol={s} size="sm" />{s}</button>
            ))}
            {!list.length && <div className="tt-tab-picker-empty">No symbol matches</div>}
          </div>
        </div>
      )}

      {menu && (
        <div className="tt-layout-menu">
          {LAYOUT_ROWS.map((row) => (
            <div className="tt-layout-row" key={row.count}>
              <span className="tt-layout-count">{row.count}</span>
              {row.presets.map((preset) => (
                <button key={preset.id} type="button" title={preset.label}
                  className={`tt-layout-preset${preset.id === p.layoutId ? ' active' : ''}`}
                  onClick={() => { p.onLayout(preset.id); setMenu(false); }}>
                  <LayoutGlyph id={preset.id} cells={preset.cells} />
                </button>
              ))}
            </div>
          ))}
          <div className="tt-link-head">LINK CHARTS</div>
          {linkRow('Symbol', 'symbol')}
          {linkRow('Timeframe', 'timeframe')}
          {linkRow('Crosshair', 'crosshair')}
          {linkRow('Time', null, 'Vela syncs the time axis together with Date range (visible range) — one switch drives both')}
          {linkRow('Date range', 'dateRange')}
          {p.onCrosshairMode && (
            <>
              <div className="tt-link-head">CURSOR</div>
              <div className="tt-cursor-modes" role="radiogroup" aria-label="Cursor mode">
                {CROSSHAIR_MODES.map(({ mode, label, title }) => (
                  <button key={mode} type="button" role="radio" title={title}
                    aria-checked={(p.crosshairMode ?? 'cross') === mode}
                    className={`tt-cursor-mode${(p.crosshairMode ?? 'cross') === mode ? ' active' : ''}`}
                    onClick={() => p.onCrosshairMode?.(mode)}>
                    {label}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Tiny grid glyph: rows×cols derived from the preset id, main-cell shapes approximated. */
function LayoutGlyph({ id, cells }: { id: string; cells: number }) {
  const m = /^g(\d+)x(\d+)$/.exec(id);
  const rows = m ? +m[1] : id === '1' ? 1 : id === '2v' ? 2 : id === '4' ? 2 : id === '8' ? 2 : 3;
  const cols = m ? +m[2] : id === '1' ? 1 : id === '2h' ? 2 : id === '4' ? 2 : id === '8' ? 4 : 3;
  return (
    <span className="tt-glyph" style={{ gridTemplateColumns: `repeat(${cols}, 1fr)`, gridTemplateRows: `repeat(${rows}, 1fr)` }}>
      {Array.from({ length: Math.min(cells, rows * cols) }, (_, i) => <span key={i} />)}
    </span>
  );
}
