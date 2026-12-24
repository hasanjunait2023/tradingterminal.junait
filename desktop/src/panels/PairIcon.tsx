import { memo } from 'react';
import { pairIconModel } from './pairIconModel';

/** Overlapping currency discs (TradingView-style, clean-room): base disc in
 *  front, quote disc tucked behind it. Pure CSS + emoji/glyph text — no image
 *  loads, no network, no per-tick work; memoised on the symbol string. */
export const PairIcon = memo(function PairIcon({ symbol, size = 'md' }: {
  symbol: string | null | undefined;
  size?: 'sm' | 'md' | 'lg';
}) {
  const m = pairIconModel(symbol);
  return (
    <span className={`pair-icon ${size}${m.quote ? ' pair' : ''}`} aria-hidden="true">
      <span className={`pair-disc tone-${m.base.tone}`}>{m.base.glyph}</span>
      {m.quote && <span className={`pair-disc quote tone-${m.quote.tone}`}>{m.quote.glyph}</span>}
    </span>
  );
});
