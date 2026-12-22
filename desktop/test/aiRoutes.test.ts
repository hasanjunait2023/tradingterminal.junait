// Per-route models form: the engine's routes view becomes a form and back, prices go only with a route's own model,
// bad numbers are caught before the PUT, and the resolved line says what answers now (or why not).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROUTE_IDS, resolvedLine, routeErrors, routesDirty, routesFormFrom, routesPayload, spendLine } from '../src/panels/aiRoutes.ts';

const saved = {
  chat: { provider_id: '', model: '', price_in_per_mtok: null, price_out_per_mtok: null, daily_budget_usd: 0 },
  deep: { provider_id: 'big', model: 'big-2', price_in_per_mtok: 10, price_out_per_mtok: 30, daily_budget_usd: 2 },
  news: { provider_id: '@chat', model: '', daily_budget_usd: 0 },
};

test('every route is in the form, defaults are "same as chat"', () => {
  const f = routesFormFrom(saved);
  assert.deepEqual(Object.keys(f), [...ROUTE_IDS]);
  assert.equal(f.brief.provider_id, '');
  assert.deepEqual(f.deep, { provider_id: 'big', model: 'big-2', price_in: '10', price_out: '30', daily_budget: '2' });
  assert.equal(f.news.provider_id, '@chat');
});

test('the payload round-trips and is not dirty until something changes', () => {
  const f = routesFormFrom(saved);
  assert.equal(routesDirty(f, saved), false);
  const p = routesPayload(f);
  assert.deepEqual(p.deep, { provider_id: 'big', model: 'big-2', daily_budget_usd: 2, price_in_per_mtok: 10, price_out_per_mtok: 30 });
  assert.deepEqual(p.chat, { provider_id: '', model: '', daily_budget_usd: 0 });
  f.compaction = { ...f.compaction, provider_id: 'small' };
  assert.equal(routesDirty(f, saved), true);
});

test('prices are only sent with a model of the route', () => {
  const f = routesFormFrom({});
  f.brief = { provider_id: 'big', model: '', price_in: '5', price_out: '9', daily_budget: '0' };
  assert.deepEqual(routesPayload(f).brief, { provider_id: 'big', model: '', daily_budget_usd: 0 });
});

test('bad routes are caught before saving', () => {
  const f = routesFormFrom({});
  assert.deepEqual(routeErrors(f), {});
  f.deep = { provider_id: '', model: 'x', price_in: '', price_out: '', daily_budget: '0' };
  f.news = { provider_id: '@chat', model: 'y', price_in: '', price_out: '', daily_budget: '0' };
  f.brief = { provider_id: 'big', model: 'bad model', price_in: '', price_out: '', daily_budget: '0' };
  f.evals = { provider_id: 'big', model: 'ok-1', price_in: '-1', price_out: '', daily_budget: '0' };
  f.compaction = { provider_id: '', model: '', price_in: '', price_out: '', daily_budget: '5000' };
  const e = routeErrors(f);
  assert.match(e.deep!, /provider/);
  assert.match(e.news!, /provider/);
  assert.match(e.brief!, /letters/);
  assert.match(e.evals!, /input price/);
  assert.match(e.compaction!, /daily cap/);
});

test('the resolved line names the model, the source and any fallback', () => {
  assert.equal(resolvedLine({ provider_id: 'fake', provider_label: 'Fake', model: 'm', source: 'chat' }), 'Now: Fake · m (same as chat)');
  assert.equal(resolvedLine({ provider_id: 'big', provider_label: 'Big', model: 'big-1', source: 'legacy' }), 'Now: Big · big-1 (from the older setting)');
  assert.equal(resolvedLine({ rules: true, source: 'rules', note: '' }), 'Rule parser (no model, free)');
  assert.match(resolvedLine({ provider_id: 'fake', provider_label: 'Fake', model: 'm', source: 'chat', note: 'Deep analysis route: nokey can\'t be used (no API key saved for No key); used the chat model' }), /nokey.*→ Fake · m/);
  assert.equal(spendLine({ today_usd: 0.5, month_usd: 3, daily_budget_usd: 2 }), 'today $0.500 of $2 · month $3.00');
});
