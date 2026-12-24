// Pure logic for the Sara panel (Boss 2026-12-24: Sara button below AI in the
// left rail, message Sara like Telegram, no latency feel). No React, no ticks.
// The engine (tt_engine/sara_bridge.py) owns the durable queue; this module
// owns optimistic render, dedupe/merge, status words and the propose-only
// Prepare payload. Alerts OFF: a reply never pops, sounds or steals focus.

export interface SaraProposal {
  symbol: string; side: 'buy' | 'sell';
  price?: number; sl?: number; tp?: number; volume?: number; note?: string;
}
export interface SaraAttachment { name: string; kind: string; url?: string; data_url?: string }
export interface SaraMessage {
  id?: number; client_id: string; role: 'boss' | 'sara'; text: string;
  context?: { symbol?: string; timeframe?: string; account_id?: string; account_kind?: string };
  attachments?: SaraAttachment[]; proposal?: SaraProposal | null;
  audio_url?: string; status: string; created_ms: number; updated_ms?: number;
}
export interface SaraStatus {
  relay_configured: boolean; has_token: boolean; queued: number;
  online: boolean; typing: boolean; last_error: string;
}

export const SARA_HISTORY_KEY = 'tt.saraHistory.v1';
export const SARA_PANEL_KEY = 'tt.saraPanel.v1';

export function newClientId(now = Date.now(), rand = Math.random()): string {
  return `boss-${now.toString(36)}-${Math.floor(rand * 1e9).toString(36)}`;
}

/** Instant optimistic bubble the moment Boss presses Send (latency budget: 0ms wait). */
export function optimisticMessage(text: string, clientId: string, now: number,
  context: SaraMessage['context'], attachments: SaraAttachment[] = []): SaraMessage {
  return { client_id: clientId, role: 'boss', text, context, attachments, status: 'queued', created_ms: now };
}

/** Merge server/relay messages into the local list: dedupe by client_id, the
 * newer status/text wins (queued -> sent, streaming chunks already merged by
 * the engine), order by created_ms then id. Never drops a local-only bubble. */
export function mergeMessages(local: SaraMessage[], incoming: SaraMessage[]): SaraMessage[] {
  const byId = new Map<string, SaraMessage>();
  for (const m of local) if (m?.client_id) byId.set(m.client_id, m);
  for (const m of incoming) {
    if (!m?.client_id) continue;
    const prev = byId.get(m.client_id);
    byId.set(m.client_id, prev ? { ...prev, ...m, attachments: m.attachments?.length ? m.attachments : prev.attachments } : m);
  }
  return [...byId.values()].sort((a, b) =>
    (a.created_ms - b.created_ms) || ((a.id ?? 0) - (b.id ?? 0)) || a.client_id.localeCompare(b.client_id));
}

export function parseHistory(raw: string | null): SaraMessage[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return mergeMessages([], arr.filter((m) => m && typeof m.client_id === 'string'
      && (m.role === 'boss' || m.role === 'sara') && typeof m.text === 'string')).slice(-200);
  } catch { return []; }
}

/** Persist without heavy screenshot data URLs (history must stay light). */
export function serializeHistory(msgs: SaraMessage[]): string {
  const light = msgs.slice(-200).map((m) => ({
    ...m,
    attachments: (m.attachments ?? []).map((a) => ({ name: a.name, kind: a.kind, url: a.url })),
  }));
  return JSON.stringify(light);
}

export function statusLabel(st: SaraStatus | null, queuedLocal: number): { text: string; tone: 'on' | 'warn' | 'off' } {
  if (!st) return { text: 'connecting…', tone: 'warn' };
  if (!st.relay_configured) return { text: 'relay not set — Settings > Sara (messages queue here)', tone: 'off' };
  if (!st.has_token) return { text: 'relay token missing — Settings > Sara', tone: 'off' };
  const q = Math.max(st.queued, queuedLocal);
  if (st.typing) return { text: 'Sara is typing…', tone: 'on' };
  if (q > 0) return { text: st.online ? `sending… (${q} queued)` : `offline — ${q} queued, will send on reconnect`, tone: 'warn' };
  if (st.last_error) return { text: st.last_error, tone: 'warn' };
  return st.online ? { text: 'online', tone: 'on' } : { text: 'waiting for relay…', tone: 'warn' };
}

export function contextChip(symbol: string, timeframe: string): string {
  const tf = String(timeframe || '').trim();
  const label = tf === 'D' ? '1D' : tf === 'W' ? '1W' : /^\d+$/.test(tf) ? `${tf}m` : tf;
  return [String(symbol || '').trim().toUpperCase(), label].filter(Boolean).join(' · ');
}

/** Propose-only: the only action a Sara proposal can take in the UI is
 * Prepare (prefill side/symbol in the ticket). Boss sets SL/TP and confirms.
 * Returns null for anything that is not a clean symbol+side. */
export function proposalPrepare(p: SaraProposal | null | undefined): { symbol: string; side: 'buy' | 'sell' } | null {
  if (!p) return null;
  const symbol = String(p.symbol || '').trim().toUpperCase();
  const side = String(p.side || '').toLowerCase();
  if (!/^[A-Z0-9._-]{1,24}$/.test(symbol) || (side !== 'buy' && side !== 'sell')) return null;
  return { symbol, side };
}

export function messageTick(m: SaraMessage): string {
  if (m.role !== 'boss') return '';
  if (m.status === 'sent') return '✓✓';
  if (m.status === 'queued') return '◷';
  return '';
}
