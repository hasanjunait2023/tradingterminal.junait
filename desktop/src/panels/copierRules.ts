// When saving the trade copier needs an explicit yes (pure: no React, no network, no storage).
// A save that starts copying onto an account (the copier turned on, a new master, a follower added or un-paused
// while it is on) asks first, and names every live or prop account that will receive orders on its own.
import { isRealMoney } from './tradeRules.ts';

export type CopierFollowerLike = { account_id: string; paused?: boolean };
export type CopierConfigLike = { enabled: boolean; master: string; followers: CopierFollowerLike[] };
export type CopierAccountLike = { id: string; name?: string; kind?: string | null };

/** Followers that will start receiving copies with this save (empty when nothing new starts). */
export function newlyCopying(saved: CopierConfigLike, next: CopierConfigLike): string[] {
  if (!next.enabled || !next.master) return [];
  const restart = !saved.enabled || saved.master !== next.master;
  return next.followers.filter((f) => !f.paused).filter((f) => {
    if (restart) return true;
    const before = saved.followers.find((o) => o.account_id === f.account_id);
    return !before || !!before.paused;
  }).map((f) => f.account_id);
}

/** The question to ask before saving, or null when the save starts no copying. */
export function copierConfirmText(saved: CopierConfigLike, next: CopierConfigLike, accounts: CopierAccountLike[]): string | null {
  const ids = newlyCopying(saved, next);
  if (!ids.length) return null;
  const acc = (id: string) => accounts.find((a) => a.id === id);
  const label = (id: string) => `${acc(id)?.name || id} (${(acc(id)?.kind || '?').toUpperCase()})`;
  const real = ids.filter((id) => isRealMoney(acc(id)?.kind));
  const head = !saved.enabled || saved.master !== next.master
    ? `Turn the copier on? New trades on ${next.master} will be copied to ${ids.length} follower(s): ${ids.map(label).join(', ')}.`
    : `Start copying ${next.master} to ${ids.map(label).join(', ')}?`;
  const money = real.length ? `\n\nREAL MONEY: ${real.map(label).join(', ')} will get orders without a click from you.` : '';
  return `${head} Each copy is checked by the follower's own risk rules.${money}`;
}

export type CopierStatusLike = { enabled?: boolean; last_error?: string | null; active_links?: number } | null | undefined;

/** Top-bar copier chip (UX-20): null while off and healthy, so "is copying on?" is answered at a
 * glance in every workspace; red when the last pass errored. */
export function copierChip(status: CopierStatusLike, config: CopierConfigLike | null | undefined,
  accounts: CopierAccountLike[]): { text: string; tone: 'good' | 'bad'; title: string } | null {
  const err = status?.last_error || '';
  if (!status?.enabled && !err) return null;
  const master = accounts.find((a) => a.id === config?.master)?.name || config?.master || '?';
  const followers = (config?.followers || []).filter((f) => !f.paused).length;
  const links = status?.active_links ?? 0;
  if (err) return { text: 'Copier error', tone: 'bad', title: `Trade copier ${status?.enabled ? 'on' : 'off'}: ${master} → ${followers} follower(s), ${links} active copies. Last error: ${err}` };
  return { text: `Copier ${master} → ${followers}`, tone: 'good', title: `Trade copier on: ${master} copied to ${followers} follower(s), ${links} active copies. Open the Copier panel for detail.` };
}
