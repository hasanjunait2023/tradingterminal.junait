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
