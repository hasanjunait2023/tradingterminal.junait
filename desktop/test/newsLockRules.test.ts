// Own news lock: form checks and the top-bar chip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newsLockChip, newsLockProblem, type NewsLockView } from '../src/panels/newsLockRules.ts';
import { riskEventPairsWith, riskEventText } from '../src/panels/manageRules.ts';

const view = (p: Partial<NewsLockView>): NewsLockView => ({
  enabled: true, calendar_ok: true, warning: '', flatten: false, flatten_minutes_before: 2, minutes_before: 15, minutes_after: 5,
  impact: 'high', currencies: 'symbol', active: [], next: [], ...p,
});

test('form: flatten needs the lock to start at least as early; bad numbers are named', () => {
  assert.equal(newsLockProblem({}), null);
  assert.equal(newsLockProblem({ news_lock_minutes_before: 15, news_lock_minutes_after: 5 }), null);
  assert.match(newsLockProblem({ news_flatten: true, news_lock_minutes_before: 1, news_flatten_minutes_before: 2 }) || '', /at least as early/);
  assert.match(newsLockProblem({ news_flatten: true }) || '', /at least as early/);
  assert.equal(newsLockProblem({ news_flatten: true, news_lock_minutes_before: 5, news_flatten_minutes_before: 2 }), null);
  assert.match(newsLockProblem({ news_lock_minutes_before: 1.5 }) || '', /whole minutes/);
  assert.match(newsLockProblem({ news_lock_minutes_after: 500 }) || '', /whole minutes/);
});

test('chip: nothing when off or quiet, a warning when the calendar is down, the lock when active', () => {
  assert.equal(newsLockChip(undefined), null);
  assert.equal(newsLockChip(view({ enabled: false, calendar_ok: false })), null);
  assert.equal(newsLockChip(view({})), null);
  const down = newsLockChip(view({ calendar_ok: false, warning: 'news calendar unavailable, news lock not active', flatten: true }));
  assert.equal(down?.tone, 'warn');
  assert.match(down?.title || '', /not active/);
  assert.match(down?.title || '', /flatten will not run/);
  const t = Date.UTC(2026, 0, 9, 13, 30);
  const on = newsLockChip(view({ flatten: true, active: [
    { title: 'USD NFP', currency: 'USD', impact: 'high', time_ms: t, lock_from_ms: t - 900_000, lock_until_ms: t + 300_000 },
    { title: 'CAD Jobs', currency: 'CAD', impact: 'high', time_ms: t, lock_from_ms: t - 900_000, lock_until_ms: t + 300_000 }] }));
  assert.equal(on?.tone, 'bad');
  assert.match(on?.text || '', /^News lock USD until \d\d:\d\d \+1$/);
  assert.match(on?.title || '', /Closing and tightening stops still work/);
  assert.match(on?.title || '', /closed 2 min before/);
});

test('news risk events have words and pair with the news notification', () => {
  assert.equal(riskEventPairsWith('news_flatten'), 'news');
  assert.equal(riskEventPairsWith('calendar_unavailable'), 'news');
  assert.match(riskEventText('news lock', 'calendar_unavailable'), /not active/);
});
