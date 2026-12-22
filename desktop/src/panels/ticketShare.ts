// The order ticket's current SL / TP / sizing inputs, shared in this window's memory so click-to-place
// on the chart uses the same settings. Never stored, never sent anywhere by itself.
import type { TicketLevels } from './hotkeyRules';

let current: { account: string; symbol: string; levels: TicketLevels } | null = null;

export function publishTicketLevels(account: string, symbol: string, levels: TicketLevels) {
  current = { account, symbol, levels };
}
/** The ticket's inputs, only when they were set for this account and symbol. */
export function ticketLevelsFor(account: string, symbol: string): TicketLevels | null {
  return current && current.account === account && current.symbol === symbol ? current.levels : null;
}
