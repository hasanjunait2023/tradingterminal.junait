// AI provider presets: pure helpers for the Providers tab (grouping, status lines, the add form and its payload,
// fallback order moves). The engine checks everything again; these only keep the form honest before the request.

export type Group = 'subscription' | 'api' | 'local' | 'router';
export const GROUP_ORDER: Group[] = ['subscription', 'api', 'local', 'router'];
export const GROUP_TITLES: Record<Group, string> = {
  subscription: 'Subscriptions (official CLI login)',
  api: 'API key',
  local: 'Local (this PC)',
  router: 'Free router (this PC, third-party free tiers)',
};

export interface ModelChoice { id: string; label: string; price_in: number; price_out: number; note: string }
export interface Preset {
  id: string; group: Group; label: string; kind: string; base_url: string; model: string; models: ModelChoice[];
  needs_key: boolean; key_url: string; install_url: string; install_cmd: string; login_cmd: string; cli_kind: string;
  url_mode: 'fixed' | 'local' | 'custom' | 'azure'; native_tools: boolean; price_note: string;
  steps_en: string[]; steps_bn: string[]; extra: Record<string, any>; price_checked_on: string;
  detected: { installed?: boolean; path?: string; running?: boolean; url?: string; key_ok?: boolean | null };
  entries: { id: string; label: string; model: string; has_key: boolean | null }[];
}

export function groupPresets(presets: Preset[]): [Group, Preset[]][] {
  return GROUP_ORDER.map((g) => [g, presets.filter((p) => p.group === g)] as [Group, Preset[]]).filter(([, l]) => l.length > 0);
}

/** What was found on this PC, in a few words, and whether it reads as ready. */
export function detectedLine(p: Preset): { text: string; tone: 'ok' | 'warn' | '' } {
  if (p.kind === 'cli') {
    return p.detected.installed ? { text: 'CLI found on this PC', tone: 'ok' } : { text: 'CLI not found: install it first', tone: 'warn' };
  }
  if (p.group === 'local') {
    return p.detected.running ? { text: 'Server is running', tone: 'ok' } : { text: 'Server not running', tone: 'warn' };
  }
  if (p.group === 'router') {
    if (!p.detected.running) return { text: `Not running: open the ${p.label.split(' (')[0]} app`, tone: 'warn' };
    const port = portOf(p.detected.url || p.base_url);
    const base = `Running on port ${port}`;
    if (p.detected.key_ok === true) return { text: `${base} · key accepted`, tone: 'ok' };
    if (p.detected.key_ok === false) return { text: `${base} · key refused`, tone: 'warn' };
    return { text: base, tone: 'ok' };
  }
  const saved = p.entries.some((e) => e.has_key);
  if (p.entries.length) return saved ? { text: 'Key saved', tone: 'ok' } : { text: 'Added, no key saved yet', tone: 'warn' };
  return { text: 'Needs an API key', tone: '' };
}

function portOf(url: string): string {
  const m = /^https?:\/\/[^/]+?:(\d+)/i.exec(url || '');
  return m ? m[1] : /^https:/i.test(url) ? '443' : '80';
}

export interface AddForm {
  preset_id: string; label: string; model: string; base_url: string; azure_deployment: string; api_version: string;
  price_in: string; price_out: string; key: string; add_to_fallback: boolean; native_tools: boolean;
}

export function formFor(p: Preset): AddForm {
  const m = p.models.find((x) => x.id === p.model);
  return {
    preset_id: p.id, label: p.label, model: p.model,
    base_url: p.url_mode === 'fixed' || p.url_mode === 'azure' ? '' : (p.group === 'router' && p.detected.url) || p.base_url,
    azure_deployment: '', api_version: p.extra?.api_version || '', key: '', add_to_fallback: false, native_tools: p.native_tools,
    price_in: m ? String(m.price_in) : '', price_out: m ? String(m.price_out) : '',
  };
}

/** The model picked from the list brings its prices; a typed model keeps what he typed. */
export function pickModel(p: Preset, f: AddForm, model: string): AddForm {
  const m = p.models.find((x) => x.id === model);
  return m ? { ...f, model, price_in: String(m.price_in), price_out: String(m.price_out) } : { ...f, model };
}

const MODEL_RE = /^[\w.:/@+~-]{1,128}$/;

export function formErrors(p: Preset, f: AddForm): Record<string, string> {
  const e: Record<string, string> = {};
  if (f.model && !MODEL_RE.test(f.model)) e.model = 'Letters, digits and . : / @ + ~ - only';
  if (p.kind !== 'cli' && p.url_mode !== 'azure' && !f.model.trim()) e.model = 'Enter a model name';
  if (p.url_mode === 'local' && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(f.base_url.trim())) {
    e.base_url = 'A local server must be on this PC (127.0.0.1 or localhost)';
  }
  if (p.url_mode === 'custom') {
    const u = f.base_url.trim();
    if (!/^https?:\/\//i.test(u)) e.base_url = 'Enter the base URL, for example https://host/v1';
    else if (/^http:\/\//i.test(u) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(u)) e.base_url = 'Use https for a server that is not on this PC';
  }
  if (p.url_mode === 'azure') {
    if (!/^https:\/\/[a-z0-9][a-z0-9-]*\.(openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com)\/?$/i.test(f.base_url.trim())) {
      e.base_url = 'Like https://NAME.openai.azure.com';
    }
    if (!/^[\w.-]{1,64}$/.test(f.azure_deployment.trim())) e.azure_deployment = 'Enter the deployment name';
    if (!/^\d{4}-\d{2}-\d{2}(-preview)?$/.test(f.api_version.trim())) e.api_version = 'For example 2024-10-21';
  }
  for (const k of ['price_in', 'price_out'] as const) {
    const v = f[k].trim();
    if (v !== '' && !(Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 1000)) e[k] = '0 to 1000';
  }
  if (f.key && (/\s/.test(f.key.trim()) || f.key.trim().length < 8)) e.key = 'That does not look like an API key';
  return e;
}

/** The POST /ai/providers body. The key is never part of it: it goes to /ai/providers/{id}/key on its own. */
export function addPayload(p: Preset, f: AddForm): Record<string, unknown> {
  const body: Record<string, unknown> = { preset_id: p.id, label: f.label.trim(), model: f.model.trim(), add_to_fallback: f.add_to_fallback };
  if (p.url_mode !== 'fixed') body.base_url = f.base_url.trim();
  if (p.url_mode === 'azure') { body.azure_deployment = f.azure_deployment.trim(); body.api_version = f.api_version.trim(); }
  if (p.kind !== 'cli') {
    if (f.price_in.trim() !== '') body.price_in_per_mtok = Number(f.price_in);
    if (f.price_out.trim() !== '') body.price_out_per_mtok = Number(f.price_out);
    if (f.native_tools !== p.native_tools) body.native_tools = f.native_tools;
  }
  return body;
}

export function move<T>(list: T[], i: number, d: number): T[] {
  const j = i + d;
  if (i < 0 || i >= list.length || j < 0 || j >= list.length) return list;
  const out = [...list];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

export interface TestResult { ok: boolean; code: string; en: string; bn: string; detail?: string; reply?: string; ms?: number }

export function testTone(r?: TestResult | null): 'ok' | 'no' | '' {
  return !r ? '' : r.ok ? 'ok' : 'no';
}

/** The price line of a provider entry: free, priced, or a paid API with no price (the budget can't count it). */
export function priceLine(p: { free: boolean; unpriced_api: boolean; price_in_per_mtok: number; price_out_per_mtok: number; kind: string }): string {
  if (p.kind === 'cli') return 'Subscription: no per-token cost';
  if (p.unpriced_api) return 'No price set: the budget cap does not count it';
  if (p.free) return 'Free';
  return `$${p.price_in_per_mtok} in / $${p.price_out_per_mtok} out per 1M tokens`;
}

/** A soft hint when a pasted key does not look like this preset's keys (it never blocks the form). */
export function keyHint(p: Preset, key: string): string {
  const prefix = p.extra?.key_prefix as string | undefined;
  const k = key.trim();
  if (!prefix || !k || k.startsWith(prefix)) return '';
  return `${p.label.split(' (')[0]} keys start with ${prefix}`;
}

/** The "read first" note of a preset (third-party routing, terms): its badge and the text in his language. */
export function presetWarning(p: Preset | undefined, english: boolean): { badge: string; text: string } | null {
  const en = p?.extra?.warning_en as string | undefined;
  const bn = p?.extra?.warning_bn as string | undefined;
  if (!p || !en) return null;
  return { badge: (p.extra?.badge as string) || 'Read first', text: english || !bn ? en : bn };
}

const VIA_RE = /^[\w.:/@+~-]{1,120}$/;

/** The chat note for an answer a router served: which upstream model really wrote it (usage.served_by). */
export function servedByNote(usage: { served_by?: { provider: string; label: string; via: string }[] }): string {
  const rows = (usage.served_by || []).filter((r) => r && VIA_RE.test(String(r.via || '')));
  if (!rows.length) return '';
  const byLabel = new Map<string, string[]>();
  for (const r of rows) byLabel.set(r.label || r.provider, [...(byLabel.get(r.label || r.provider) || []), r.via]);
  return [...byLabel].map(([l, v]) => `${l} answered with ${v.join(', ')}`).join('; ');
}
