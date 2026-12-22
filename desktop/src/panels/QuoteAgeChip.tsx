// Quote age chip: re-renders itself twice a second so a frozen feed turns amber, then red,
// without any tick traffic through React state (the stamp comes from the store quote).
import { useEffect, useRef, useState } from 'react';
import { warn } from '../lib/store';
import { quoteFreshness } from './quoteAge';

export function useNow(intervalMs = 500): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function QuoteAgeChip({ timeMs, symbol }: { timeMs: number | null | undefined; symbol?: string }) {
  const now = useNow();
  const f = quoteFreshness(timeMs, now);
  const title = f.state === 'none' ? `No quote yet${symbol ? ` for ${symbol}` : ''}`
    : f.state === 'unknown' ? 'Quote stamp is ahead of this PC clock: broker clock offset not confirmed, age unknown'
    : `Last tick ${f.label} ago${f.state === 'stale' ? ' — feed frozen or market closed; the engine refuses orders on a 30s old price' : ''}`;
  const sent = useRef('');
  useEffect(() => {
    const sig = f.state === 'stale' ? `${symbol || ''}|stale` : '';
    if (sig && sent.current !== sig) {
      sent.current = sig;
      warn(`Stale quote${symbol ? ` ${symbol}` : ''} — feed frozen or market closed`, 'warn', { source: 'Quote', key: `quote-stale-${symbol || 'active'}` });
    }
    if (!sig) sent.current = '';
  }, [f.state, symbol]);
  return <span className={`chip quote-age ${f.tone}`} role="status" title={title}>{f.state === 'fresh' ? `● ${f.label}` : f.label}</span>;
}
