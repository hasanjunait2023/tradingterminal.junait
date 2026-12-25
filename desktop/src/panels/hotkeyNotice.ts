import type { DroppedBinding } from './hotkeyRules';

/** One user-visible line for dropped stored bindings, or null when none dropped.
 *  Lazy chunk (dynamic import from TradeHotkeys, only when something dropped):
 *  the wording must not sit in the entry chunk (perf budget 400 KiB). */
export function droppedBindingsNotice(dropped: readonly DroppedBinding[]): string | null {
  if (!dropped.length) return null;
  const parts = dropped.map((d) => `${d.label}${d.combo ? ` (${d.combo})` : ''}: ${d.reason}`);
  return `Trading hotkey binding${dropped.length > 1 ? 's' : ''} not loaded — ${parts.join('; ')}. Rebind in Order → Trading hotkeys; nothing is armed by this.`;
}
