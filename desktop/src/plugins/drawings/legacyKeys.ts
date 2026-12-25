// Backward-compatible READ of drawings saved before the Vela key rename
// (2026-12-25). The tt.* tools originally declared defaults with legacy keys
// — style {fill,color,width}, text {content} — which Vela spread through
// untouched into the saved drawing, while its own DrawingStyle/DrawingText
// name them fillColor/lineColor/lineWidth + value. Defaults are now declared
// with the Vela names (register.ts), so new drawings save new-format only.
// Old saved drawings still carry the legacy keys inside Vela's opaque
// workspace document, and Vela offers no load/migrate hook, so the compat
// seam is the read side: shapes() reads text/fill through the helpers below,
// and migrateDrawingKeys() is the pure old->new transform for any serialized
// drawing our code does handle. Precedence: a present Vela key always wins
// (it is what the renderer/settings actually used); a legacy key only fills
// a gap the Vela key never occupied.

export interface LegacyStyleKeys { fill?: string; color?: string; width?: number }
export interface VelaStyleKeys { fillColor?: string; lineColor?: string; lineWidth?: number }
export interface LegacyTextKeys { content?: string }
export interface VelaTextKeys { value?: string }

/** The words of a drawing's text block, old or new format. An empty `value`
 *  falls back to legacy `content`: on an old drawing `value` was never set,
 *  so content is the only words it has. */
export function readTextValue(text: (VelaTextKeys & LegacyTextKeys) | undefined): string {
  return text?.value || text?.content || '';
}

/** The fill colour shapes() paints itself (e.g. the anchored-note plate),
 *  old or new format. `fillColor: 'transparent'` is a real choice and wins. */
export function readFillColor(style: (VelaStyleKeys & LegacyStyleKeys) | undefined): string | undefined {
  return style?.fillColor !== undefined ? style.fillColor : style?.fill;
}

/** Old-format style -> new-format: legacy keys renamed into any gap, then
 *  dropped. Non-mutating; unknown keys pass through untouched. */
export function migrateStyleKeys<T extends object>(style: T): T {
  const out = { ...(style as Record<string, unknown>) };
  if (out.fillColor === undefined && typeof out.fill === 'string') out.fillColor = out.fill;
  if (out.lineColor === undefined && typeof out.color === 'string') out.lineColor = out.color;
  if (out.lineWidth === undefined && typeof out.width === 'number') out.lineWidth = out.width;
  delete out.fill; delete out.color; delete out.width;
  return out as T;
}

/** Old-format text -> new-format: `content` becomes `value` unless words are
 *  already there, then the legacy key is dropped. Non-mutating. */
export function migrateTextKeys<T extends object>(text: T): T {
  const out = { ...(text as Record<string, unknown>) };
  if (!out.value && typeof out.content === 'string') out.value = out.content;
  delete out.content;
  return out as T;
}

/** A serialized drawing (the persistence shape) with legacy style/text keys
 *  migrated to the Vela names; everything else passes through. This is the
 *  new-format save shape: re-saving a migrated drawing writes Vela keys only. */
export function migrateDrawingKeys<T extends { style?: object; text?: object }>(drawing: T): T {
  return {
    ...drawing,
    ...(drawing.style ? { style: migrateStyleKeys(drawing.style) } : {}),
    ...(drawing.text ? { text: migrateTextKeys(drawing.text) } : {}),
  };
}
