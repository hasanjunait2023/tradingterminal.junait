// News panel rules (pure): filtering by text / currency tag / importance, age labels and the
// stale banner. The engine tags every headline (currencies, symbols, importance, stale); older
// engine copies without the tags still filter by text.
export interface NewsItem {
  title: string;
  link: string;
  time_ms: number;
  summary?: string;
  source: string;
  sources?: string[];
  currencies?: string[];
  symbols?: string[];
  importance?: 'high' | 'medium' | 'low' | string;
  stale?: boolean;
}

export const NEWS_CURRENCIES = ['USD', 'EUR', 'GBP', 'JPY', 'AUD', 'NZD', 'CAD', 'CHF', 'CNY'];

export function filterNews(items: NewsItem[], q: string, currency: string, importance: string): NewsItem[] {
  const needle = q.trim().toLowerCase();
  return items.filter((n) => {
    if (currency && !(n.currencies ?? []).includes(currency)) return false;
    if (importance === 'high' && n.importance !== 'high') return false;
    if (importance === 'medium' && n.importance !== 'high' && n.importance !== 'medium') return false;
    if (!needle) return true;
    const hay = [n.title, n.summary ?? '', n.source, ...(n.sources ?? []),
      ...(n.currencies ?? []), ...(n.symbols ?? [])].join(' ').toLowerCase();
    return needle.split(/\s+/).every((w) => hay.includes(w));
  });
}

/** "12m ago" / "3h ago" / "2d ago"; empty for an undated or future-dated headline. */
export function newsAgeLabel(timeMs: number, now: number): string {
  if (!timeMs || timeMs > now) return '';
  const mins = Math.floor((now - timeMs) / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

const STALE_BANNER_AFTER_MS = 6 * 3_600_000;

/** One honest line when the newest headline is old (feeds unreachable, or a quiet weekend):
 * the list is the last good copy, not a live wire. Null when headlines are fresh or absent. */
export function newsStaleBanner(items: NewsItem[], now: number): string | null {
  const newest = items.reduce((m, n) => Math.max(m, n.time_ms || 0), 0);
  if (!newest || now - newest <= STALE_BANNER_AFTER_MS) return null;
  return `Headlines may be stale — newest is ${newsAgeLabel(newest, now)} (feeds unreachable or quiet; free RSS, not a real-time wire).`;
}

/** Tag line under a headline: currencies and symbols the engine matched, de-duplicated. */
export function newsTags(n: NewsItem): string {
  const tags = [...(n.symbols ?? []), ...(n.currencies ?? [])];
  return [...new Set(tags)].join(' · ');
}
