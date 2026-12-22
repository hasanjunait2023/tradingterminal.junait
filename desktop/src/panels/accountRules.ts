// Accounts without restart (Settings > Accounts): pure helpers, unit tested in test/accountRules.test.ts.

export type RuntimeState = 'connected' | 'connecting' | 'restarting' | 'stopping' | 'disabled' | 'error' | 'not running';
export interface RuntimeRow { id: string; name: string; enabled: boolean; state: RuntimeState | string; error: string; positions: number; pendings: number }
export interface OpenItems {
  account_id: string; name: string; kind: string; status: string; managed: number; copier: string | null; blocking: boolean;
  positions: { ticket: number; symbol: string; side: string; volume: number; profit: number; sl?: number | null }[];
  pendings: { ticket: number; symbol: string; side: string; type: string; volume: number; price: number }[];
}
export interface OpenItemsDetail { code: 'open_items'; action: string; message: string; open: OpenItems }

export function statusView(r: { state: string; error: string } | undefined): { label: string; tone: 'good' | 'bad' | 'warn' | 'muted'; busy: boolean } {
  switch (r?.state) {
    case 'connected': return { label: 'Connected', tone: 'good', busy: false };
    case 'connecting': return { label: 'Connecting…', tone: 'warn', busy: true };
    case 'restarting': return { label: 'Reconnecting…', tone: 'warn', busy: true };
    case 'stopping': return { label: 'Stopping…', tone: 'warn', busy: true };
    case 'disabled': return { label: 'Disabled', tone: 'muted', busy: false };
    case 'error': return { label: `Error: ${r.error || 'no answer from the terminal'}`, tone: 'bad', busy: false };
    default: return { label: 'Not running', tone: 'muted', busy: false };
  }
}

/** The engine answers 409 with {code: "open_items", ...}; api() hands it over as the JSON text of the detail. */
export function parseOpenItems(message: string): OpenItemsDetail | null {
  if (!message || message[0] !== '{') return null;
  try {
    const d = JSON.parse(message);
    return d && d.code === 'open_items' && d.open ? d as OpenItemsDetail : null;
  } catch { return null; }
}

const n = (v: number) => String(Math.round(v * 100000) / 100000);
const money = (v: number) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;

export function confirmLines(action: string, o: OpenItems): { title: string; items: string[]; note: string; button: string } {
  const items = [
    ...o.positions.map((p) => `${p.symbol} ${p.side} ${n(p.volume)} (${money(p.profit)})${p.sl ? '' : ', no stop loss'}`),
    ...o.pendings.map((p) => `${p.symbol} ${p.side} ${p.type} ${n(p.volume)} at ${n(p.price)}`),
  ];
  if (o.managed) items.push(`${o.managed} trade-management rule${o.managed === 1 ? '' : 's'} active (break-even, trailing, partial take-profit)`);
  if (o.copier) items.push(`Trade copier ${o.copier}: copying stops for this account`);
  const verb = action === 'remove' ? 'Remove' : action === 'stop' ? 'Disable' : 'Reconnect';
  const note = action === 'restart'
    ? 'The worker reconnects in a few seconds; the equity guard and trade manager pause for this account only. Nothing is closed.'
    : 'Nothing is closed: positions and orders stay open at the broker with their own stop loss and take profit, but this terminal stops guarding them (equity guard, trade manager, alerts).';
  const kind = o.kind ? ` (${o.kind})` : '';
  return { title: `${verb} ${o.name}${kind} with these open?`, items, note, button: `${verb} anyway` };
}

export type AccountForm = {
  id: string; name: string; kind: string; platform: string; broker: string; server: string; login: string; terminal_path: string; color: string;
  password: string; symbol_map: string; api_host: string; api_environment: string; allow_live_trading: boolean; allowed_symbols: string; api_key: string; private_key: string;
};

export function formFromAccount(a: any): AccountForm {
  return {
    id: a.id, name: a.name ?? '', kind: a.kind ?? 'demo', platform: a.platform ?? 'mt5', broker: a.broker ?? '', server: a.server ?? '',
    login: a.login ? String(a.login) : '', terminal_path: a.terminal_path ?? '', color: a.color ?? '#4c8dff',
    symbol_map: Object.entries(a.symbol_map || {}).map(([k, v]) => `${k}=${v}`).join(', '),
    api_host: a.api_host ?? '', api_environment: a.api_environment ?? 'demo', allow_live_trading: !!a.allow_live_trading,
    allowed_symbols: (a.allowed_symbols || []).join(', '),
    password: '', api_key: '', private_key: '',  // secrets are write-only: never filled back
  };
}

/** A new password or API key for a saved account: the worker must reconnect to use it. */
export function needsReconnect(exists: boolean, f: Pick<AccountForm, 'platform' | 'password' | 'api_key' | 'private_key'>): boolean {
  if (!exists) return false;
  return f.platform === 'exness_api' ? !!(f.api_key && f.private_key) : !!f.password;
}

export function savedText(action: string): string {
  switch (action) {
    case 'start': return 'Account saved. Connecting now.';
    case 'restart': return 'Account saved. Reconnecting this account; the others keep running.';
    case 'update': return 'Account saved and applied.';
    case 'stop': return 'Account saved and disabled.';
    case 'save': return 'Account saved (disabled).';
    default: return 'Account saved.';
  }
}
