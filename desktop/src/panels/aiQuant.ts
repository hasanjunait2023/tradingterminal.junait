/** Quant-style AI panel state: chats, folders, search, slash commands, setup profile.
 * Pure + persisted locally (tt.aiQuant.v1). No engine/order involvement: proposals stay
 * propose-only, Prepare only prefills the ticket for Boss to confirm. */

export interface QuantMsg { role: string; text: string }
export interface QuantChat {
  id: string; title: string; folder: string; accountId: string;
  sessionId: string | null; provider: string; updated: number; msgs: QuantMsg[];
}
export interface QuantSetup { riskStyle: string; sessions: string; pairs: string; dismissed: boolean; done: boolean }
export interface QuantState { chats: QuantChat[]; folders: string[]; setup: QuantSetup }

export const QUANT_KEY = 'tt.aiQuant.v1';
export const QUANT_DEFAULT: QuantState = {
  chats: [], folders: [],
  setup: { riskStyle: '', sessions: '', pairs: '', dismissed: false, done: false },
};

const MAX_CHATS = 100;
const MAX_MSGS = 200;

export function parseQuant(raw: string | null): QuantState {
  try {
    const v = JSON.parse(raw || 'null');
    if (!v || typeof v !== 'object') return structuredClone(QUANT_DEFAULT);
    const chats = Array.isArray(v.chats) ? v.chats.filter((c: any) => c && typeof c.id === 'string')
      .slice(0, MAX_CHATS).map((c: any): QuantChat => ({
        id: c.id, title: String(c.title || 'Chat').slice(0, 120), folder: String(c.folder || ''),
        accountId: String(c.accountId || ''), sessionId: c.sessionId ? String(c.sessionId) : null,
        provider: String(c.provider || ''), updated: Number(c.updated) || 0,
        msgs: Array.isArray(c.msgs) ? c.msgs.filter((m: any) => m && typeof m.text === 'string')
          .slice(-MAX_MSGS).map((m: any) => ({ role: String(m.role || 'ai'), text: m.text.slice(0, 20000) })) : [],
      })) : [];
    const folders = Array.isArray(v.folders) ? [...new Set<string>(v.folders.map((x: unknown) => String(x)).filter(Boolean))].slice(0, 50) : [];
    const s = v.setup || {};
    return { chats, folders, setup: {
      riskStyle: String(s.riskStyle || ''), sessions: String(s.sessions || ''), pairs: String(s.pairs || ''),
      dismissed: !!s.dismissed, done: !!s.done } };
  } catch { return structuredClone(QUANT_DEFAULT); }
}

export function serializeQuant(s: QuantState): string {
  return JSON.stringify({ ...s, chats: s.chats.slice(0, MAX_CHATS) });
}

export function greeting(hour: number): string {
  if (hour < 5) return 'Good night, Boss';
  if (hour < 12) return 'Good morning, Boss';
  if (hour < 17) return 'Good afternoon, Boss';
  return 'Good evening, Boss';
}

export function chatTitle(firstUserText: string): string {
  const t = firstUserText.replace(/\s+/g, ' ').trim();
  return t ? (t.length > 48 ? `${t.slice(0, 47)}…` : t) : 'New chat';
}

export function upsertChat(s: QuantState, chat: QuantChat): QuantState {
  const rest = s.chats.filter((c) => c.id !== chat.id);
  return { ...s, chats: [chat, ...rest].sort((a, b) => b.updated - a.updated).slice(0, MAX_CHATS) };
}

export function searchChats(chats: QuantChat[], q: string): QuantChat[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return chats;
  return chats.filter((c) => c.title.toLowerCase().includes(needle)
    || c.folder.toLowerCase().includes(needle)
    || c.msgs.some((m) => m.text.toLowerCase().includes(needle)));
}

export interface SlashCmd { cmd: string; label: string; template: (ctx: { symbol: string; tf: string }) => string }
export const SLASH_COMMANDS: SlashCmd[] = [
  { cmd: 'chart', label: 'Analyse my chart', template: ({ symbol, tf }) => `Analyse my current chart ${symbol} ${tf}: bias, key levels, invalidation, and a plan. Propose only.` },
  { cmd: 'signals', label: 'Seating Time signals', template: () => 'What do the latest Seating Time GO/WAIT/SKIP signals say, and which one is worth preparing? Propose only.' },
  { cmd: 'risk', label: 'Risk check', template: () => 'Check my current risk: equity, daily loss left, open exposure, and whether a new trade fits the 1%/5%/20% ceilings.' },
  { cmd: 'journal', label: 'Journal review', template: () => 'Review my recent journal trades: what worked, what lost, one rule to improve.' },
  { cmd: 'news', label: 'News that matters', template: () => 'Which upcoming high-impact news matters for my pairs, and when should I stay out?' },
  { cmd: 'help', label: 'What can you do?', template: () => 'What can you do in this terminal? List your tools and slash commands briefly.' },
];

export function slashMatches(text: string): SlashCmd[] {
  if (!text.startsWith('/') || text.includes(' ') || text.includes('\n')) return [];
  const q = text.slice(1).toLowerCase();
  return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
}

export function setupContext(setup: QuantSetup): string {
  if (!setup.done) return '';
  const bits = [setup.riskStyle && `risk style: ${setup.riskStyle}`,
    setup.sessions && `sessions: ${setup.sessions}`, setup.pairs && `pairs: ${setup.pairs}`].filter(Boolean);
  return bits.length ? `[Boss profile — ${bits.join('; ')}. Reply in Boss's language.]\n` : '';
}

/** Prepare payload for the ticket: symbol + side only; SL/TP/lot stay Boss's in the ticket. */
export function preparePayload(p: { symbol?: string; side?: string }): { symbol: string; side: 'buy' | 'sell' } | null {
  const symbol = String(p.symbol || '').trim().toUpperCase();
  const side = String(p.side || '').toLowerCase();
  if (!symbol || (side !== 'buy' && side !== 'sell')) return null;
  return { symbol, side };
}

export type QuantFlow = 'strategy' | 'indicator' | 'fix' | 'screenshot' | 'backtest';
/** Quant coding-agent prompts. Freeze fence baked in: generated strategies are
 * backtest/shadow only, never live/demo execution without Boss's word. */
export function quantPrompt(flow: QuantFlow, ctx: { symbol: string; tf: string }, detail = ''): string {
  const d = detail.trim();
  switch (flow) {
    case 'strategy': return `Create a trading strategy for ${ctx.symbol} ${ctx.tf}${d ? `: ${d}` : ''}. Give Pine Script code, entry/exit rules, SL/TP in R, and the backtest settings to test it. Backtest/shadow only — never live or demo execution without my word.`;
    case 'indicator': return `Create an indicator for ${ctx.symbol} ${ctx.tf}${d ? `: ${d}` : ''}. Give Pine Script code, inputs with defaults, and how to read it. No repaint, no lookahead.`;
    case 'fix': return `Fix this code. Explain the bug in one line, then give the full corrected code (whole file, not a diff):\n\n${d || '(paste code here)'}`;
    case 'screenshot': return `Analyse the attached chart screenshot${d ? `: ${d}` : ''}. Bias, structure, key levels, invalidation, plan. Propose only.`;
    case 'backtest': return `Backtest loop for ${ctx.symbol} ${ctx.tf}${d ? `: ${d}` : ''}. Propose the exact Strategy Tester settings (period, spread, risk), what result would pass/fail, and the next improvement round if it fails. Backtest/shadow only — never live or demo execution without my word.`;
  }
}

export type QuantFlow2 = 'markup' | 'validate' | 'loop' | 'journal-auto' | 'watchlist-auto' | 'layout-auto' | 'library-auto' | 'alerts-auto';
export function quantPrompt2(flow: QuantFlow2, ctx: { symbol: string; tf: string }, detail = '', iterations = 5): string {
  const d = detail.trim();
  switch (flow) {
    case 'markup': return `Read my ${ctx.symbol} ${ctx.tf} chart and mark it up: trendlines, support/resistance, liquidity pools, fair value gaps, invalidation. List each drawing with exact price levels so I can place them. Propose only.`;
    case 'validate': return `Validate this code: syntax, repaint/lookahead, risk rules (1%/5%/20% ceilings), and edge cases. Verdict PASS/FAIL with reasons, then the corrected whole file if needed:\n\n${d || '(paste code here)'}`;
    case 'loop': return `Autonomous backtest loop for ${ctx.symbol} ${ctx.tf}${d ? `: ${d}` : ''}. Run up to ${iterations} improvement rounds: hypothesis, Strategy Tester settings, pass/fail bar (net R, drawdown, trades), change one variable per round, stop at plateau (2 no-improvement rounds). Report each round. Backtest/shadow only — never live or demo execution without my word.`;
    case 'journal-auto': return `Journal automation: review today's trades, tag setups, write the lesson of the day, and propose one rule for tomorrow. Ask before saving anything.`;
    case 'watchlist-auto': return `Watchlist automation: from Seating Time signals and today's movers, propose watchlist adds/removes with reasons. I confirm before any change.`;
    case 'layout-auto': return `Layout automation: propose a chart layout for ${ctx.symbol} (timeframes, indicators, panels) for London and New York sessions. I confirm before applying.`;
    case 'library-auto': return `Library automation: find Pine indicators/strategies in my library matching ${d || ctx.symbol}, explain each, and propose which to test first in backtest.`;
    case 'alerts-auto': return `Alerts automation: propose price/indicator alerts for ${ctx.symbol} ${ctx.tf} at key levels. Alerts stay OFF until I enable them; ask before creating any.`;
  }
}

/** Local chart control from chat: "/go XAUUSD 15", "/symbol GBPUSD", "/tf 60". */
export function parseChartCommand(text: string): { symbol?: string; timeframe?: string } | null {
  const m = text.trim().match(/^\/(go|symbol|tf)\s+([A-Za-z0-9._/]+)?\s*([A-Za-z0-9]+)?$/i);
  if (!m) return null;
  const [, cmd, a, b] = m;
  if (cmd.toLowerCase() === 'tf') return a ? { timeframe: a.toUpperCase() } : null;
  if (!a) return null;
  return { symbol: a.replace('/', '').toUpperCase(), ...(b ? { timeframe: b.toUpperCase() } : {}) };
}
