// Inline SL/TP edit (positions table): pure parsing, tested in test/slTpEdit.test.ts.
// The engine's modify route keeps a field that is left out and removes one sent as null, so a typed value must never
// turn into null: "1,085" is read as 1.085 (comma or dot decimals), and anything that is not a usable price refuses
// the whole save instead of silently dropping the stop or the target.
import { parseDecimal } from './tradeRules.ts';

export type LevelResult = { ok: true; value: number } | { ok: false; error: string };
export type SlTpBody = { sl?: number | null; tp?: number | null };
export type PatchResult = { ok: true; body: SlTpBody } | { ok: false; error: string };

/** A typed price level: a positive finite number, within 4x of the entry (a typo guard for "2,655" on gold). */
export function parseLevel(text: string, entry?: number | null): LevelResult {
  const v = parseDecimal(text);
  if (v == null) return { ok: false, error: `"${String(text).trim()}" is not a price (use digits and one . or , for decimals)` };
  if (!(v > 0) || !Number.isFinite(v)) return { ok: false, error: 'must be above 0' };
  if (entry != null && entry > 0 && (v < entry / 4 || v > entry * 4)) {
    return { ok: false, error: `${v} is far from the entry ${entry}; type the price without thousands separators` };
  }
  return { ok: true, value: v };
}

/** The modify body: unchanged fields are left out (kept), a field he cleared is null (removed), a typed one is its number. */
export function slTpPatch(slText: string, tpText: string, cur: { sl?: number | null; tp?: number | null; open_price?: number | null }): PatchResult {
  const body: SlTpBody = {};
  const fields: [keyof SlTpBody, string, string][] = [['sl', slText, 'Stop loss'], ['tp', tpText, 'Take profit']];
  for (const [key, text, label] of fields) {
    const orig = cur[key] ?? null;
    if (!String(text ?? '').trim()) {
      if (orig != null) body[key] = null; // he cleared it on purpose
      continue;
    }
    const r = parseLevel(text, cur.open_price);
    if (!r.ok) return { ok: false, error: `${label}: ${r.error}` };
    if (orig == null || Math.abs(r.value - orig) > 1e-12) body[key] = r.value;
  }
  return { ok: true, body };
}
