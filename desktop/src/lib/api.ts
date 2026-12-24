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
import { parseEngineEvent } from './payload.ts';

export type {
  AccountView, CloseAllBody, GroupOrderResult, HealthResponse, Instrument, InstrumentInfoResponse,
  KillResponse, OrderRequest, OrderResult, PendingOrder, PlaceOrderResponse, Position,
  PositionsResponse, RiskDecision, RiskProfile, Side, Tick,
} from './contract.generated.ts';

export interface EngineInfo { port: number; token: string; data_dir?: string; error?: string }
/** Sent by the Electron supervisor when the engine process dies (audit F1). */
export interface EngineExitInfo {
  code: number | null; signal?: string | null; err: string;
  restarting: boolean; giveUp: boolean; attempt: number; maxAttempts: number;
  delayMs: number; positionsWarning: string | null;
  positionsCount?: number | null; severity?: 'silent' | 'critical';
}

declare global {
  interface Window {
    tt?: {
      engine: () => Promise<EngineInfo | null>;
      newWindow: (opts?: { workspace?: string; display?: number; fullscreen?: boolean }) => Promise<boolean>;
      displays: () => Promise<{ index: number; label: string }[]>;
      onEngineExit: (cb: (info: EngineExitInfo) => void) => void;
      onEngineRestarted: (cb: (info: { info: EngineInfo }) => void) => void;
      restartEngine: () => Promise<boolean>;
      reportPositions: (count: number) => void;
      reportCloseGuard: (report: import('./positionsReport').CloseGuardReport) => void;
    };
  }
}

export type EngineEvent = { type: string; [k: string]: any };

let info: EngineInfo | null = null;
const listeners = new Set<(e: EngineEvent) => void>();
let socket: WebSocket | null = null;
let socketGen = 0; // bumped on supervisor restart so the old socket's close is ignored
let reconnectTimer: ReturnType<typeof setTimeout> | null = null; // pending retry to the (possibly dead) engine
const watched = new Map<string, number>();
const ofWatched = new Map<string, number>();

/** The window now opens before the engine (main.cjs), so engine:info can
 *  answer null (still starting) or a transient error while the supervisor
 *  retries. Wait for a real info instead of failing the first paint. */
export async function waitForEngineInfo(
  fetchInfo: () => Promise<EngineInfo | null>,
  timeoutMs = 45_000, pollMs = 250,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<EngineInfo> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'engine is not running';
  for (;;) {
    const got = await fetchInfo().catch(() => null);
    if (got && !got.error) return got;
    if (got?.error) lastError = got.error;
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(lastError);
    await sleep(Math.min(pollMs, left));
  }
}

export async function connectEngine(): Promise<EngineInfo> {
  if (info) return info;
  if (window.tt) {
    info = await waitForEngineInfo(() => window.tt!.engine());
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

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const { json, timeoutMs, ...rest } = init;
  let res: Response;
  // Opt-in timeout (chart bars): a fetch with no timeout hung forever behind a
  // saturated account pipe and the retry loop never fired (blank chart 2026-12-22).
  const ctl = timeoutMs ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    res = await fetch(base() + path, {
    ...rest,
    signal: ctl ? ctl.signal : rest.signal,
    method: rest.method || (json !== undefined ? 'POST' : 'GET'),
    headers: { ...authHeaders(), ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(rest.headers || {}) },
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
  } catch (e) {
    if (ctl?.signal.aborted) throw new Error('Engine request timed out — retry');
    throw new Error('Cannot reach the engine — check it is running, then retry');
  } finally {
    if (timer) clearTimeout(timer);
  }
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

/** Reads a response body. Every error string here can reach a toast, so it stays plain:
 *  no raw JSON, no HTML snippet, no URL — the engine's own plain detail, or a short retry line. */
export function readBody(status: number, text: string): { ok: true; data: any } | { ok: false; error: string } {
  const good = status >= 200 && status < 300;
  let data: any = null;
  if (text) {
    try { data = JSON.parse(text); } catch {
      return { ok: false, error: good ? 'The engine answered in a way the app could not read — retry' : `Engine error (HTTP ${status}) — retry` };
    }
  }
  if (good) return { ok: true, data };
  const d = data?.detail;
  if (typeof d === 'string' && d) return { ok: false, error: d };
  if (Array.isArray(d)) {  // FastAPI 422: [{loc, msg}] -> "field: msg; field: msg", never raw JSON
    const parts = d.slice(0, 3).map((e: any) => {
      const field = Array.isArray(e?.loc) ? String(e.loc[e.loc.length - 1] ?? '') : '';
      const msg = String(e?.msg ?? 'invalid value');
      return field && field !== 'body' ? `${field}: ${msg}` : msg;
    });
    if (parts.length) return { ok: false, error: parts.join('; ') };
  }
  return { ok: false, error: `Engine error (HTTP ${status}) — retry` };
}

export async function* apiStream(path: string, json: unknown): AsyncGenerator<EngineEvent> {
  let res: Response;
  try {
    res = await fetch(base() + path, {
      method: 'POST', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(json),
    });
  } catch {
    throw new Error('Cannot reach the engine — check it is running, then retry');
  }
  checkSignedIn(res);
  if (!res.ok) {
    const r = readBody(res.status, await res.text()); // the engine's own detail, not raw JSON
    throw new Error(r.ok ? `Engine error (HTTP ${res.status}) — retry` : r.error);
  }
  if (!res.body) throw new Error('The engine sent no answer — retry');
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
      if (line) {
        const ev = parseEngineEvent(line);
        if (ev) yield ev;
        else noteMalformedFrame('stream line');
      }
    }
  }
}

/** The supervisor restarted the engine: it has a new port and token, so drop the
 *  dead socket and reconnect to the new process (watches re-send on open, and
 *  engine_connected re-fetches the start-up reconciliation report). */
export function reconnectEngine(newInfo: EngineInfo) {
  info = newInfo;
  const old = socket;
  socket = null;
  socketGen++;
  // Cancel any pending retry to the dead engine: left running it would fire
  // after we connect to the new engine and open a second live socket, so
  // every event would be delivered twice.
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  try { old?.close(); } catch { /* already closed */ }
  openSocket();
}

function openSocket() {
  if (!info) return;
  // Never open a second socket beside a live/connecting one (a stale retry
  // timer racing a supervisor reconnect would duplicate every event).
  if (socket && (socket.readyState === WebSocket.CONNECTING || socket.readyState === WebSocket.OPEN)) return;
  const gen = ++socketGen;
  const ws = new WebSocket(isRemote() ? `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws` : `ws://127.0.0.1:${info.port}/ws?token=${encodeURIComponent(info.token)}`);
  socket = ws;
  ws.onopen = () => {
    if (gen !== socketGen) return; // superseded socket: stay silent
    for (const [key, n] of ofWatched) {
      for (let i = 0; i < n; i++) ws.send(JSON.stringify({ type: 'of_watch', key, on: true }));
    }
    for (const key of watched.keys()) {
      const [account_id, symbol, kind] = key.split('|');
      ws.send(JSON.stringify({ type: 'watch', account_id, symbol, on: true, chart: kind === 'chart' }));
    }
    emitLocal({ type: 'engine_connected' });
  };
  ws.onmessage = (m) => {
    if (gen !== socketGen) return;
    // A malformed frame must not throw inside the socket handler or reach
    // listeners as a shape they cannot read: skip it, count it, keep going.
    const ev = parseEngineEvent(m.data);
    if (ev) emitLocal(ev); else noteMalformedFrame('websocket frame');
  };
  ws.onclose = (ev) => {
    if (gen !== socketGen) return; // replaced by a supervisor restart; not a disconnect
    if (isRemote() && (ev.code === 4401 || ev.code === 4403)) { location.href = '/login'; return; }
    emitLocal({ type: 'engine_disconnected' });
    // Capture the generation: if a supervisor restart reconnects us to a new
    // engine before this fires, the retry is stale and must not open another
    // socket (reconnectEngine also clears the timer; this is belt and braces).
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (gen === socketGen) openSocket();
    }, 1000);
  };
}

let malformedFrames = 0;
/** Skipped-frame counter, exported for tests/diagnostics. */
export function malformedFrameCount() { return malformedFrames; }
function noteMalformedFrame(kind: string) {
  malformedFrames++;
  if (malformedFrames === 1 || malformedFrames % 100 === 0)
    console.warn(`[engine] skipped ${malformedFrames} malformed ${kind}(s) — unreadable engine payload, last-good state kept`);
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

export function watch(account_id: string, symbol: string, on = true, chart = false) {
  const key = `${account_id}|${symbol}|${chart ? 'chart' : 'list'}`;
  const n = (watched.get(key) || 0) + (on ? 1 : -1);
  if (n <= 0) watched.delete(key); else watched.set(key, n);
  if (socket?.readyState === WebSocket.OPEN && (on ? n === 1 : n <= 0)) {
    socket.send(JSON.stringify({ type: 'watch', account_id, symbol, on, chart }));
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
