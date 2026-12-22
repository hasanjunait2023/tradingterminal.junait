// Per-route models (AI settings > Instructions > Model routing): which provider and model each kind of AI work uses.
// The engine resolves and checks everything (engine/tt_engine/ai/model_routes.py); this file only turns the
// GET /ai/routing view into a form and the form back into the PUT body, and checks the numbers before sending.

export const ROUTE_IDS = ['chat', 'deep', 'news', 'compaction', 'brief', 'evals'] as const;
export type RouteId = (typeof ROUTE_IDS)[number];
export const SAME_AS_CHAT = '@chat'; // the news route's "same as chat" ('' there is the free rule parser)

export const ROUTE_HELP: Record<RouteId, string> = {
  chat: 'New chats when the chat picker is on "Chat route". Every route below set to "Same as chat" follows it.',
  deep: 'All four passes of a deep analysis (bull, bear, risk, judge).',
  news: 'Reads headlines in a separate call with no tools; the chat model only gets checked fields.',
  compaction: 'Summarises the older part of a long chat (exact tool values are kept).',
  brief: 'The scheduled morning brief (read-only tools).',
  evals: 'Live eval runs started with "Evals route".',
};

export interface RouteForm { provider_id: string; model: string; price_in: string; price_out: string; daily_budget: string }
export type RoutesForm = Record<RouteId, RouteForm>;

const s = (x: unknown) => (x == null ? '' : String(x));

export function routesFormFrom(routes: Record<string, any> | undefined): RoutesForm {
  const out = {} as RoutesForm;
  for (const r of ROUTE_IDS) {
    const v = (routes || {})[r] || {};
    out[r] = { provider_id: s(v.provider_id), model: s(v.model), price_in: s(v.price_in_per_mtok), price_out: s(v.price_out_per_mtok),
      daily_budget: v.daily_budget_usd ? String(v.daily_budget_usd) : '0' };
  }
  return out;
}

const MODEL_RE = /^[\w.:/@+-]{1,128}$/;

/** Problems per route (empty when the form can be saved). */
export function routeErrors(form: RoutesForm): Partial<Record<RouteId, string>> {
  const errs: Partial<Record<RouteId, string>> = {};
  for (const r of ROUTE_IDS) {
    const f = form[r];
    const model = f.model.trim();
    const realProvider = f.provider_id && f.provider_id !== SAME_AS_CHAT;
    if (model && !realProvider) errs[r] = 'Pick a provider before naming a model';
    else if (model && !MODEL_RE.test(model)) errs[r] = 'Model names use letters, digits and . : / @ + - _';
    for (const [k, label] of [['price_in', 'input price'], ['price_out', 'output price']] as const) {
      const v = f[k].trim();
      if (v && (!Number.isFinite(Number(v)) || Number(v) < 0 || Number(v) > 1000)) errs[r] = `The ${label} must be 0-1000 USD per 1M tokens`;
    }
    const cap = Number(f.daily_budget || 0);
    if (!Number.isFinite(cap) || cap < 0 || cap > 1000) errs[r] = 'The daily cap must be 0-1000 USD (0 = no cap)';
  }
  return errs;
}

/** The PUT body's routes object. Prices are sent only with a model of the route's own. */
export function routesPayload(form: RoutesForm): Record<RouteId, Record<string, unknown>> {
  const out = {} as Record<RouteId, Record<string, unknown>>;
  for (const r of ROUTE_IDS) {
    const f = form[r];
    const model = f.model.trim();
    const rec: Record<string, unknown> = { provider_id: f.provider_id, model, daily_budget_usd: Number(f.daily_budget || 0) };
    if (model) {
      if (f.price_in.trim()) rec.price_in_per_mtok = Number(f.price_in);
      if (f.price_out.trim()) rec.price_out_per_mtok = Number(f.price_out);
    }
    out[r] = rec;
  }
  return out;
}

export function routesDirty(form: RoutesForm, saved: Record<string, any> | undefined): boolean {
  return JSON.stringify(routesPayload(form)) !== JSON.stringify(routesPayload(routesFormFrom(saved)));
}

/** One line under a route: what answers now, or why the chosen provider is not used. */
export function resolvedLine(res: any): string {
  if (!res) return '';
  if (res.rules) return res.note ? `${res.note}` : 'Rule parser (no model, free)';
  const who = `${res.provider_label || res.provider_id}${res.model ? ` · ${res.model}` : ''}`;
  const from = res.source === 'legacy' ? ' (from the older setting)' : res.source === 'chat' ? ' (same as chat)' : '';
  return res.note ? `${res.note} → ${who}` : `Now: ${who}${from}`;
}

/** Spend line of a route. */
export function spendLine(sp: any): string {
  if (!sp) return '';
  const cap = sp.daily_budget_usd ? ` of $${sp.daily_budget_usd}` : '';
  return `today $${Number(sp.today_usd || 0).toFixed(3)}${cap} · month $${Number(sp.month_usd || 0).toFixed(2)}`;
}
