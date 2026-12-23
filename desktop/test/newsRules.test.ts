// News panel rules: tag/importance/text filtering, age labels, the stale banner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterNews, newsAgeLabel, newsStaleBanner, newsTags, type NewsItem } from '../src/panels/newsRules.ts';

const NOW = Date.UTC(2026, 11, 23, 12, 0);
const H = 3_600_000;
const item = (p: Partial<NewsItem>): NewsItem => ({
  title: 'Headline', link: 'https://example.com/x', time_ms: NOW - H, summary: '', source: 'example.com', ...p,
});
const ITEMS: NewsItem[] = [
  item({ title: 'ECB rate decision holds', currencies: ['EUR', 'USD'], symbols: ['EURUSD'], importance: 'high' }),
  item({ title: 'Gold steady', summary: 'Bullion quiet', currencies: ['USD'], symbols: ['XAUUSD'], importance: 'low' }),
  item({ title: 'BoJ Ueda speaks', currencies: ['JPY'], symbols: [], importance: 'medium', sources: ['a.example', 'b.example'] }),
  item({ title: 'Old engine item without tags', currencies: undefined, symbols: undefined, importance: undefined }),
];

test('filter: currency tag, importance levels, text over title/summary/tags', () => {
  assert.deepEqual(filterNews(ITEMS, '', 'EUR', '').map((n) => n.title), ['ECB rate decision holds']);
  assert.deepEqual(filterNews(ITEMS, '', '', 'high').map((n) => n.title), ['ECB rate decision holds']);
  assert.deepEqual(filterNews(ITEMS, '', '', 'medium').map((n) => n.title),
    ['ECB rate decision holds', 'BoJ Ueda speaks']);
  assert.deepEqual(filterNews(ITEMS, 'xauusd', '', '').map((n) => n.title), ['Gold steady']);
  assert.deepEqual(filterNews(ITEMS, 'bullion quiet', '', '').map((n) => n.title), ['Gold steady']);
  assert.deepEqual(filterNews(ITEMS, 'b.example', '', '').map((n) => n.title), ['BoJ Ueda speaks']);
  assert.equal(filterNews(ITEMS, '', '', '').length, 4);  // untagged items stay visible unfiltered
  assert.equal(filterNews(ITEMS, 'zzz', '', '').length, 0);
});

test('age label and stale banner', () => {
  assert.equal(newsAgeLabel(NOW - 30_000, NOW), 'just now');
  assert.equal(newsAgeLabel(NOW - 12 * 60_000, NOW), '12m ago');
  assert.equal(newsAgeLabel(NOW - 3 * H, NOW), '3h ago');
  assert.equal(newsAgeLabel(NOW - 72 * H, NOW), '3d ago');
  assert.equal(newsAgeLabel(0, NOW), '');
  assert.equal(newsAgeLabel(NOW + H, NOW), '');
  assert.equal(newsStaleBanner(ITEMS, NOW), null);
  assert.equal(newsStaleBanner([], NOW), null);
  const old = [item({ time_ms: NOW - 9 * H }), item({ time_ms: NOW - 30 * H })];
  assert.match(newsStaleBanner(old, NOW) || '', /newest is 9h ago/);
  assert.match(newsStaleBanner(old, NOW) || '', /not a real-time wire/);
  // a future-dated headline is not evidence of freshness: it cannot suppress the banner
  assert.match(newsStaleBanner([...old, item({ time_ms: NOW + 30 * 60_000 })], NOW) || '',
    /newest is 9h ago/);
  // retained last-good headlines (a feed did not answer) get their own honest banner,
  // even when another feed's headline is fresh
  const partial = [item({ time_ms: NOW - 5 * 60_000 }),
    item({ time_ms: NOW - H, partial: true, stale: true })];
  assert.match(newsStaleBanner(partial, NOW) || '', /did not answer/);
  assert.match(newsStaleBanner(partial, NOW) || '', /marked partial/);
});

test('tag line de-duplicates symbols and currencies', () => {
  assert.equal(newsTags(ITEMS[0]!), 'EURUSD · EUR · USD');
  assert.equal(newsTags(ITEMS[3]!), '');
});
