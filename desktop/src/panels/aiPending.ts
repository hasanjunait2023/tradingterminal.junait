// AI pending-action cards (AIChat): what the card shows for an action that waits for Junait's Confirm click.
// The card must show everything Confirm would store, so it is built from the action's display (sent by the engine,
// see engine/tt_engine/ai/pending.py display()) or its args, never only from the clipped one-line summary.
export const NOTE_PREVIEW_CHARS = 600;

export interface PendingAction { id?: string; kind: string; summary: string; args?: Record<string, any>; display?: Record<string, any> }
export interface PendingView {
  text: string;                       // the main line: full memory text, note title, alert written out
  rows: [string, string][];           // labelled facts under it
  body?: { preview: string; full: string; truncated: boolean };  // a note's body (preview + Show all)
}

const tfName = (tf: string) => (tf === '60' ? 'H1' : tf === '240' ? 'H4' : tf === 'D' ? 'D1' : tf === 'W' ? 'W1' : /^\d+$/.test(tf) ? `M${tf}` : tf);

export function pendingView(a: PendingAction): PendingView {
  const d: Record<string, any> = a.display || {};
  const args: Record<string, any> = a.args || {};
  if (a.kind === 'memory') {
    const text = String(d.text ?? args.text ?? a.summary ?? '');
    const rows: [string, string][] = [['Type', String(d.kind ?? args.kind ?? '')]];
    const sym = d.symbol ?? args.symbol;
    if (sym) rows.push(['Symbol', String(sym)]);
    return { text, rows };
  }
  if (a.kind === 'note') {
    const full = String(d.body ?? args.body ?? '');
    const title = String(d.title ?? args.title ?? '');
    const tags: string[] = (d.tags ?? args.tags ?? []).map(String);
    const rows: [string, string][] = [['Title', title], ['Kind', String(d.kind ?? args.kind ?? 'research')]];
    if (tags.length) rows.push(['Tags', tags.join(', ')]);
    rows.push(['Length', `${full.length} characters`]);
    const truncated = full.length > NOTE_PREVIEW_CHARS;
    return { text: title || a.summary, rows, body: { preview: truncated ? `${full.slice(0, NOTE_PREVIEW_CHARS)}…` : full, full, truncated } };
  }
  if (a.kind === 'alert') {
    const sym = String(d.symbol ?? args.symbol ?? '');
    const cond = String(d.condition ?? (args.condition ? JSON.stringify(args.condition) : ''));
    const rows: [string, string][] = [['Symbol', sym], ['Timeframe', tfName(String(d.timeframe ?? args.timeframe ?? '1'))], ['Condition', cond],
      ['Checked', (d.trigger ?? args.trigger) === 'bar_close' ? 'at bar close' : 'on every tick'],
      ['Repeats', String(d.frequency ?? args.frequency ?? 'once').replace(/_/g, ' ')],
      ['Delivery', (d.delivery ?? args.delivery ?? ['app']).join(', ')]];
    const name = d.name ?? args.name;
    if (name) rows.push(['Name (from the AI)', String(name)]);
    const msg = d.message ?? args.message;
    if (msg) rows.push(['Message (from the AI)', String(msg)]);
    return { text: cond ? `${sym}: ${cond}` : a.summary, rows };
  }
  return { text: a.summary, rows: [] };
}
