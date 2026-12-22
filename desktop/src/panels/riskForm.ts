/**
 * Which account's saved risk rules the Settings form should load now, or null to leave the form as it is.
 * It loads only when the chosen account differs from the one already in the form, so an account connecting
 * or disconnecting (which changes the live account list) never wipes edits that are not saved yet.
 */
export function riskFormToLoad(chosen: string, liveIds: string[], loadedFor: string): string | null {
  const target = chosen || liveIds[0] || '';
  if (!target || target === loadedFor) return null;
  return liveIds.includes(target) ? target : null;
}
