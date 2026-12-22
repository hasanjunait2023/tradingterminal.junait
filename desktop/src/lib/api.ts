// Engine client: REST with the per-start token, plus one WebSocket event stream with reconnect.
// Core trading routes go through the typed `contract` helpers below, whose types are generated
// from the engine's pydantic models (contract.generated.ts, scripts/gen_contract_types.py).
import {
  CONTRACT_VERSION, type AccountView, type CloseAllBody, type CloseBody, type GroupBody,
  type GroupOrderResult, type HealthResponse, type InstrumentInfoResponse, type KillBody,
  type KillResponse, type LevelBody, type LevelPriceResponse, type ModifyBody, type OkResponse,
  type OrderRequest, type OrderResult, type PlaceOrderResponse, type PositionsResponse,
  type RiskDecision,
} from './contract.generated.ts';

export type {
  AccountView, CloseAllBody, GroupOrderResult, HealthResponse, Instrument, InstrumentInfoResponse,
  KillResponse, OrderRequest, OrderResult, PendingOrder, PlaceOrderResponse, Position,
  PositionsResponse, RiskDecision, RiskProfile, Side, Tick,
} from './contract.generated.ts';

export interface EngineInfo { port: number; token: string; data_dir?: string; error?: string }

declare global {
  interface Window {
    tt?: {
      engine: () => Promise<EngineInfo | null>;
      newWindow: (opts?: { workspace?: string; display?: number; fullscreen?: boolean }) => Promise<boolean>;
      displays: () => Promise<{ index: number; label: string }[]>;
      onEngineExit: (cb: (info: { code: number; err: string }) => void) => void;
    };
  }
}

export type EngineEvent = { type: string; [k: string]: any };

let info: EngineInfo | null = null;
const listeners = new Set<(e: EngineEvent) => void>();
let socket: WebSocket | null = null;
const watched = new Map<string, number>();
const ofWatched = new Map<string, number>();

export async function connectEngine(): Promise<EngineInfo> {
  if (info) return info;
  if (window.tt) {
    const got = await window.tt.engine();
    if (!got || got.error) throw new Error(got?.error || 'engine is not running');
    info = got;
  } else if (isRemote()) {
    // phone/browser through the remote gateway: same origin, the gateway adds the engine token
    info = { port: 0, token: '' };
  } else {
    // browser dev mode: http://localhost:5173/?port=8765&token=dev
    const q = new URLSearchParams(location.search);
    info = { port: Number(q.get('port') || 8765), token: q.get('token') || 'dev' };
  }
  await checkContract();
  openSocket();
  return info;
}

/** The desktop and engine ship together; a contract_version mismatch means one side is stale
 *  (e.g. an old exe against a new engine) and order fields may not mean what the UI thinks. */
async function checkContract(): Promise<void> {
  try {
    const h = await contract.health();
    if (h.contract_version !== undefined && h.contract_version !== CONTRACT_VERSION) {
      throw new Error(`engine contract v${h.contract_version}, this app expects v${CONTRACT_VERSION} — rebuild/restart so both sides match`);
    }
  } catch (e) {
    if (e instanceof Error && e.message.includes('contract v')) throw e;
    console.warn('contract check skipped:', e); // health unreachable here; the socket/API will surface it
  }
}

/** Served by the remote gateway (Tailscale), not by Electron (window.tt) or the dev server (?port=). */
export function isRemote() {
  return !window.tt && !new URLSearchParams(location.search).get('port');
}

function base() {
  if (!info) throw new Error('engine not connected');
  return isRemote() ? `${location.origin}/api` : `http://127.0.0.1:${info.port}`;
}

function authHeaders(): Record<string, string> {
  return isRemote() ? { 'X-TT-Remote': '1' } : { 'X-TT-Token': info!.token };
}

function checkSignedIn(res: Response) {
  if (isRemote() && res.status === 401) location.href = '/login';
}

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const res = await fetch(base() + path, {
    ...rest,
    method: rest.method || (json !== undefined ? 'POST' : 'GET'),
    headers: { ...authHeaders(), ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(rest.headers || {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  checkSignedIn(res);
  const r = readBody(res.status, await res.text());
  if (!r.ok) throw new Error(r.error);
  return r.data as T;
}

/** Typed core trading surface (audit A-2). No `any` on these paths: request and response
 *  shapes come from the generated contract, so a renamed engine field fails typecheck. */
export const contract = {
  health: () => api<HealthResponse>('/health'),
  accounts: () => api<AccountView[]>('/accounts'),
  positions: (accountId: string) =>
    api<PositionsResponse>(`/accounts/${encodeURIComponent(accountId)}/positions`),
  previewOrder: (req: OrderRequest) => api<RiskDecision>('/orders/preview', { json: req }),
  placeOrder: (req: OrderRequest) => api<PlaceOrderResponse>('/orders', { json: req }),
  placeGroup: (body: GroupBody) => api<GroupOrderResult[]>('/orders/group', { json: body }),
  modifyPosition: (accountId: string, ticket: number, body: ModifyBody) =>
    api<OrderResult>(`/positions/${encodeURIComponent(accountId)}/${ticket}/modify`, { json: body }),
  closePosition: (accountId: string, ticket: number, body: CloseBody = {}) =>
    api<OrderResult>(`/positions/${encodeURIComponent(accountId)}/${ticket}/close`, { json: body }),
  cancelOrder: (accountId: string, ticket: number) =>
    api<OrderResult>(`/orders/${encodeURIComponent(accountId)}/${ticket}/cancel`, { method: 'POST' }),
  closeAll: (accountId: string, body: CloseAllBody = {}) =>
    api<OrderResult[]>(`/accounts/${encodeURIComponent(accountId)}/close_all`, { json: body }),
  killSwitch: (accountId: string, body: KillBody) =>
    api<KillResponse>(`/accounts/${encodeURIComponent(accountId)}/kill`, { json: body }),
  symbols: (accountId: string) => api<string[]>(`/symbols/${encodeURIComponent(accountId)}`),
  instrument: (accountId: string, symbol: string) =>
    api<InstrumentInfoResponse>(`/instrument/${encodeURIComponent(accountId)}/${encodeURIComponent(symbol)}`),
  levelPrice: (body: LevelBody) => api<LevelPriceResponse>('/level_price', { json: body }),
  watch: (accountId: string, symbol: string, on = true) =>
    api<OkResponse>('/watch', { json: { account_id: accountId, symbol, on } }),
};

/** Reads a response body. An error page that is not JSON (a 500 "Internal Server Error", a proxy page)
 *  gives "HTTP <status>: <start of the text>" instead of a JSON parse error. */
export function readBody(status: number, text: string): { ok: true; data: any } | { ok: false; error: string } {
  const good = status >= 200 && status < 300;
  let data: any = null;
  if (text) {
    try { data = JSON.parse(text); } catch {
      const snippet = text.trim().slice(0, 200);
      return { ok: false, error: good ? `the engine answered with something that is not JSON: ${snippet}` : `HTTP ${status}: ${snippet}` };
    }
  }
  if (good) return { ok: true, data };
  const d = data?.detail;
  return { ok: false, error: d ? (typeof d === 'string' ? d : JSON.stringify(d)) : `HTTP ${status}` };
}

export async function* apiStream(path: string, json: unknown): AsyncGenerator<EngineEvent> {
  const res = await fetch(base() + path, {
    method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(json),
  });
  checkSignedIn(res);
  if (!res.ok) {
    const r = readBody(res.status, await res.text()); // the engine's own detail, not raw JSON
    throw new Error(r.ok ? `HTTP ${res.status}` : r.error);
  }
  if (!res.body) throw new Error('the engine sent no answer stream');
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) yield JSON.parse(line);
    }
  }
}

function openSocket() {
  if (!info) return;
  socket = new WebSocket(isRemote() ? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws` : `ws://127.0.0.1:${info.port}/ws?token=${encodeURIComponent(info.token)}`);
  socket.onopen = () => {
    for (const [key, n] of ofWatched) {
      for (let i = 0; i < n; i++) socket?.send(JSON.stringify({ type: 'of_watch', key, on: true }));
    }
    for (const key of watched.keys()) {
      const [account_id, symbol] = key.split('|');
      socket?.send(JSON.stringify({ type: 'watch', account_id, symbol, on: true }));
    }
    emitLocal({ type: 'engine_connected' });
  };
  socket.onmessage = (m) => emitLocal(JSON.parse(m.data));
  socket.onclose = (ev) => {
    if (isRemote() && (ev.code === 4401 || ev.code === 4403)) { location.href = '/login'; return; }
    emitLocal({ type: 'engine_disconnected' });
    setTimeout(openSocket, 1000);
  };
}

function emitLocal(e: EngineEvent) {
  for (const l of listeners) {
    try { l(e); } catch (err) { console.error(err); }
  }
}

export function onEvent(cb: (e: EngineEvent) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function watch(account_id: string, symbol: string, on = true) {
  const key = `${account_id}|${symbol}`;
  const n = (watched.get(key) || 0) + (on ? 1 : -1);
  if (n <= 0) watched.delete(key); else watched.set(key, n);
  if (socket?.readyState === WebSocket.OPEN && (on ? n === 1 : n <= 0)) {
    socket.send(JSON.stringify({ type: 'watch', account_id, symbol, on }));
  }
}

/** Keeps an order-flow stream alive on the engine while a panel shows it. */
export function watchOrderFlow(key: string, on = true) {
  const n = (ofWatched.get(key) || 0) + (on ? 1 : -1);
  if (n <= 0) ofWatched.delete(key); else ofWatched.set(key, n);
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'of_watch', key, on }));
}

export function newOrderId(prefix = 'ui') {
  return `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
}
