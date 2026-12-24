// Pure navigation rules for UX-08 (Settings search + section rail) and UX-09 (Ctrl+K command
// bar: fuzzy ranking, arrow-key selection, expanded command set). No React, no DOM: the
// components map these descriptors to actions, so everything here is unit-tested.

export interface SettingsSection { id: string; label: string; keywords: string }

/** Every block stacked in the Settings modal, in rail order. Keywords are what search matches. */
export const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: 'accounts', label: 'Accounts', keywords: 'account mt5 exness api login server terminal password broker prop live demo symbol map color gateway' },
  { id: 'risk', label: 'Risk rules', keywords: 'risk rules news lock exposure cap drawdown daily loss open risk pause cooldown correlated currency asset class trades per day flatten' },
  { id: 'ai-keys', label: 'AI provider keys', keywords: 'ai provider keys openai openrouter ollama claude model api key' },
  { id: 'signals', label: 'Signals (Seating Time)', keywords: 'signals seating time n8n relay webhook hi go wait skip scalping' },
  { id: 'sara', label: 'Sara bridge', keywords: 'sara bridge chat message relay token telegram-like panel' },
  { id: 'telegram', label: 'Telegram alerts', keywords: 'telegram bot token botfather chat alerts' },
  { id: 'notifications', label: 'Notifications', keywords: 'notifications notify margin level disconnect no stop loss cooldown telegram app toast bell' },
  { id: 'backups', label: 'Backups', keywords: 'backup restore database settings nightly snapshot' },
  { id: 'rithmic', label: 'Rithmic', keywords: 'rithmic cme futures order flow gateway system' },
  { id: 'remote', label: 'Remote access', keywords: 'remote phone browser tailscale authenticator totp device approve' },
];

/**
 * Fuzzy subsequence score: null when the query letters do not appear in order.
 * Contiguous runs and word starts score higher, so "cop" prefers "copier" over scattered c-o-p.
 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  let score = 0, ti = 0, prevHit = -2;
  for (const ch of q) {
    if (ch === ' ') continue;
    const at = t.indexOf(ch, ti);
    if (at < 0) return null;
    score += 1;
    if (at === prevHit + 1) score += 3; // contiguous run
    if (at === 0 || /[\s\-_/:(]/.test(t[at - 1])) score += 2; // word start
    prevHit = at;
    ti = at + 1;
  }
  return score;
}

/** Score a query against a label + keywords; every query word must match somewhere. */
function matchScore(query: string, label: string, keywords = ''): number | null {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return 0;
  let total = 0;
  for (const w of words) {
    const inLabel = fuzzyScore(w, label);
    const inKeys = keywords ? fuzzyScore(w, keywords) : null;
    const best = Math.max(inLabel ?? -1, inKeys === null ? -1 : inKeys - 1); // label hits outrank keyword hits
    if (best < 0) return null;
    total += best + (label.toLowerCase().includes(w) ? 4 : 0);
  }
  return total;
}

function ranked<T extends { label: string; keywords?: string }>(items: T[], query: string, limit: number): T[] {
  if (!query.trim()) return items.slice(0, limit);
  return items
    .map((item, i) => ({ item, i, score: matchScore(query, item.label, item.keywords) }))
    .filter((x): x is { item: T; i: number; score: number } => x.score !== null)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.item);
}

/** Settings search: best section first ("news" -> Risk rules, where the news lock lives). */
export function searchSettings(query: string, limit = SETTINGS_SECTIONS.length): SettingsSection[] {
  return ranked(SETTINGS_SECTIONS, query, limit);
}

/** Arrow-key selection with wrap-around; a stale index (list shrank) restarts at the top. */
export function moveSelection(current: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  if (current < 0 || current >= count) return delta < 0 ? count - 1 : 0;
  return ((current + delta) % count + count) % count;
}

export type CommandKind = 'panel' | 'workspace' | 'account' | 'settings' | 'symbol' | 'action';
export interface Command {
  id: string; label: string; keywords?: string; kind: CommandKind;
  panelId?: string; title?: string; workspace?: string; accountId?: string;
  section?: string; symbol?: string; tf?: string; action?: string;
}

/** Every dock panel registered in App.tsx, openable from Ctrl+K. */
export const PANEL_COMMANDS: Command[] = [
  ['chart', 'Chart', 'candles price'], ['grid4', 'Charts (4-up grid)', 'grid multi'],
  ['ticket', 'Order ticket', 'buy sell order entry'], ['positions', 'Positions', 'open trades orders pending'],
  ['journal', 'Journal', 'history trades review'], ['ai', 'AI assistant', 'chat agent ask'],
  ['watchlist', 'Watchlist', 'symbols quotes'], ['calendar', 'Economic calendar', 'events news dates'],
  ['news', 'News', 'headlines'], ['backtest', 'Strategy tester', 'backtest monte carlo sweep quant'],
  ['alerts', 'Alerts', 'price alert condition'], ['screener', 'Screener', 'scan symbols'],
  ['strength', 'Currency strength', 'strength meter'], ['orderflow', 'Order flow', 'footprint dom tape atas'],
  ['venues', 'Multi-venue', 'binance bybit okx venues'], ['derivs', 'Crypto derivatives', 'funding open interest'],
  ['onchain', 'BTC on-chain', 'onchain mempool block height fees hashrate difficulty bitcoin chain'],
  ['technicals', 'Technicals', 'ratings pivots indicators summary'], ['calculator', 'Calculator', 'position size pip value risk'],
  ['options', 'Options P&L', 'options call put strike break-even implied volatility heatmap theoretical'],
  ['prop', 'Prop firm tracker', 'prop firm challenge drawdown'], ['copier', 'Trade copier', 'copy trades accounts'],
  ['data', 'Data manager', 'local market data download history'],
  ['tiles', 'Tiles', 'pine tiles table chart script output bottom panel'],
  ['pine', 'Pine Editor', 'pine script editor code write run strategy indicator'],
  ['signalsdesk', 'Signals', 'signals hvn absorption buy sell expiry prepare desk'],
].map(([panelId, title, keywords]) => ({
  id: `panel:${panelId}`, kind: 'panel' as const, panelId, title, label: `Open ${title}`, keywords,
}));

const WORKSPACES: Command[] = [
  ['chart', 'Chart'], ['market', 'Market terminal'], ['quant', 'Quant / Algo'],
  ['flow', 'Order flow'], ['tech', 'Technicals and calculator'], ['signals', 'Signals'],
].map(([workspace, name]) => ({
  id: `ws:${workspace}`, kind: 'workspace' as const, workspace, label: `Workspace: ${name}`, keywords: 'layout desk hvn absorption',
}));

/** The full command set for the current accounts/symbol. Destructive actions stay confirm-gated in the component. */
export function buildCommands(opts: {
  accounts: { id: string; name: string; kind: string }[];
  activeAccount: string; activeSymbol: string;
}): Command[] {
  const accounts: Command[] = opts.accounts.map((a) => ({
    id: `account:${a.id}`, kind: 'account', accountId: a.id,
    label: `Switch account: ${a.name} · ${a.kind}${a.id === opts.activeAccount ? ' (current)' : ''}`,
    keywords: 'account switch login',
  }));
  const settings: Command[] = SETTINGS_SECTIONS.map((s) => ({
    id: `settings:${s.id}`, kind: 'settings', section: s.id,
    label: `Settings: ${s.label}`, keywords: s.keywords,
  }));
  const actions: Command[] = [
    { id: 'action:alert-symbol', kind: 'action', action: 'alert-symbol', label: `New alert on ${opts.activeSymbol}`, keywords: 'alert price notify' },
    { id: 'action:reset-layout', kind: 'action', action: 'reset-layout', label: 'Reset this layout', keywords: 'layout workspace panels' },
    { id: 'action:new-window', kind: 'action', action: 'new-window', label: 'New window', keywords: 'window monitor' },
    { id: 'action:close-all', kind: 'action', action: 'close-all', label: 'Close all positions (active account)', keywords: 'flatten close everything' },
    { id: 'action:close-profitable', kind: 'action', action: 'close-profitable', label: 'Close profitable positions (active account)', keywords: 'close winners profit' },
    { id: 'action:close-losing', kind: 'action', action: 'close-losing', label: 'Close losing positions (active account)', keywords: 'close losers loss' },
  ];
  return [...PANEL_COMMANDS, ...accounts, ...settings, ...WORKSPACES, ...actions];
}

export function rankCommands(commands: Command[], query: string, limit = 12): Command[] {
  return ranked(commands, query, limit);
}

/** "XAUUSD 5" / "eurusd h1" / "US30 D" -> symbol prefix + Vela timeframe; null for plain words. */
export function parseSymbolQuery(q: string): { prefix: string; tf?: string; tfLabel?: string } | null {
  const m = /^([A-Z0-9.]+)\s*(M?\d+|H\d+|D|W|MN)?$/i.exec(q.trim());
  if (!m) return null;
  const raw = m[2]?.toUpperCase();
  if (!raw) return { prefix: m[1].toUpperCase() };
  const tf = raw === 'D' || raw === 'W' ? raw
    : raw === 'MN' ? 'M'
    : raw.startsWith('H') ? String(Number(raw.slice(1)) * 60)
    : raw.replace('M', '');
  return { prefix: m[1].toUpperCase(), tf, tfLabel: raw };
}

/** Chart commands for a symbol query: exact/prefix symbol matches first, then fuzzy. */
export function symbolCommands(symbols: string[], q: string, limit = 6): Command[] {
  const parsed = parseSymbolQuery(q);
  if (!parsed || parsed.prefix.length < 2) return [];
  const scored = symbols
    .map((s, i) => {
      const up = s.toUpperCase();
      const score = up === parsed.prefix ? 100 : up.startsWith(parsed.prefix) ? 50 : fuzzyScore(parsed.prefix, up);
      return { s, i, score };
    })
    .filter((x): x is { s: string; i: number; score: number } => x.score !== null)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, limit);
  return scored.map(({ s }) => ({
    id: `symbol:${s}:${parsed.tf ?? ''}`, kind: 'symbol' as const, symbol: s, tf: parsed.tf,
    label: `Chart ${s}${parsed.tfLabel ? ' ' + parsed.tfLabel : ''}`, keywords: 'chart symbol timeframe',
  }));
}
