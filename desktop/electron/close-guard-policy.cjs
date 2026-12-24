// Pure close-app guard policy (ATAS-style close warning, clean-room). No Electron,
// no timers, no I/O: main.cjs owns the dialog and the window/quit hooks, this file
// only decides whether closing needs a loud confirmation and what it must say.
// Unit-tested in desktop/test/closeGuard.test.ts.
//
// Why: closing the app stops the engine, and with it trailing/BE/OCO, the equity
// guard, copier and news lock. Open positions are NOT closed — only broker-side
// SL/TP keep protecting them, and a position with no stop loss has no protection
// at all. So a close with exposure must never be silent: the warning names the
// counts and symbols and highlights every missing SL/TP. An unknown or stale
// report is not "all clear" either (same rule as supervisor-policy.cjs): if the
// renderer has not reported recently, exposure cannot be confirmed and the user
// is told so before the app goes away.

const REPORT_STALE_MS = 60 * 1000; // older report is not proof (matches supervisor)
const MAX_ROWS = 200;              // sanity cap on a renderer report
const MAX_LINES = 12;              // dialog lines before "+N more"

function cleanLevel(v) {
  // MT5 reports "no SL/TP" as null here, but 0 / negative / non-finite also mean none.
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function cleanRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const symbol = typeof raw.symbol === 'string' ? raw.symbol.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 32) : '';
  if (!symbol) return null;
  const side = raw.side === 'sell' ? 'sell' : 'buy';
  const volume = typeof raw.volume === 'number' && Number.isFinite(raw.volume) && raw.volume > 0
    ? raw.volume : null;
  const account = typeof raw.account === 'string' ? raw.account.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 48) : '';
  return { symbol, side, volume, account, sl: cleanLevel(raw.sl), tp: cleanLevel(raw.tp) };
}

// Validate a renderer report before main trusts it. null = not a usable report
// (keep the previous one and let it age into stale). Rows are read-only exposure
// facts — symbol/side/volume/SL/TP — never anything order-shaped.
function sanitizeReport(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.positions) || !Array.isArray(raw.pendings)) return null;
  const clean = (rows) => rows.slice(0, MAX_ROWS).map(cleanRow).filter(Boolean);
  return { positions: clean(raw.positions), pendings: clean(raw.pendings) };
}

function summarize(report) {
  const pos = report ? report.positions : [];
  const pen = report ? report.pendings : [];
  return {
    positions: pos.length,
    pendings: pen.length,
    noSl: pos.filter((p) => p.sl === null).length,
    noTp: pos.filter((p) => p.tp === null).length,
    pendingNoSl: pen.filter((p) => p.sl === null).length,
  };
}

function rowLine(row, kind) {
  const vol = row.volume === null ? '' : ` ${row.volume}`;
  const acct = row.account ? ` [${row.account}]` : '';
  const missing = [];
  if (row.sl === null) missing.push('NO STOP LOSS');
  if (row.tp === null) missing.push('NO TAKE PROFIT');
  const mark = missing.length ? '⚠ ' : '• ';
  const levels = missing.length ? missing.join(', ') : 'SL and TP set';
  return `${mark}${row.symbol} ${row.side.toUpperCase()}${vol}${kind}${acct} — ${levels}`;
}

function linesFor(report) {
  const all = [
    ...report.positions.map((p) => rowLine(p, '')),
    ...report.pendings.map((p) => rowLine(p, ' (pending)')),
  ];
  // Unprotected rows first: the highlight must survive the line cap.
  all.sort((a, b) => (b.startsWith('⚠') ? 1 : 0) - (a.startsWith('⚠') ? 1 : 0));
  if (all.length <= MAX_LINES) return all;
  return [...all.slice(0, MAX_LINES), `…and ${all.length - MAX_LINES} more`];
}

const ENGINE_STOPS =
  'Closing the app does NOT close them. The engine stops, so trailing, break-even, ' +
  'OCO, the equity guard, copier and news lock all stop — only broker-side SL/TP ' +
  'keep protecting positions, and a position with NO STOP LOSS has no protection at all.';

// Decide the close confirmation. Returns null when closing may proceed silently
// (fresh report, no exposure), else { severity, message, detail } for the dialog.
function closeWarning(report, ageMs) {
  const stale = ageMs === null || ageMs === undefined || ageMs > REPORT_STALE_MS;
  if (!report || stale) {
    const known = report ? summarize(report) : null;
    const lastKnown = known && (known.positions > 0 || known.pendings > 0)
      ? ` Last known: ${known.positions} open position(s), ${known.pendings} pending order(s)` +
        (known.noSl > 0 ? `, ${known.noSl} with NO STOP LOSS` : '') + '.'
      : '';
    return {
      severity: 'warning',
      message: '⚠ Open positions could not be confirmed — close anyway?',
      detail:
        'The app has no fresh position report, so it cannot confirm the accounts are flat.' +
        lastKnown + '\n\n' + ENGINE_STOPS + '\n\nCheck MT5 if you are not sure.',
    };
  }
  const s = summarize(report);
  if (s.positions === 0 && s.pendings === 0) return null;
  const parts = [];
  if (s.positions > 0) parts.push(`${s.positions} open position${s.positions === 1 ? '' : 's'}`);
  if (s.pendings > 0) parts.push(`${s.pendings} pending order${s.pendings === 1 ? '' : 's'}`);
  const naked = s.noSl > 0
    ? ` ⚠ ${s.noSl} position${s.noSl === 1 ? ' has' : 's have'} NO STOP LOSS.`
    : '';
  return {
    severity: s.noSl > 0 ? 'error' : 'warning',
    message: `Close Trading Terminal with ${parts.join(' and ')}?${naked}`,
    detail: linesFor(report).join('\n') + '\n\n' + ENGINE_STOPS,
  };
}

module.exports = {
  REPORT_STALE_MS, MAX_ROWS, MAX_LINES,
  sanitizeReport, summarize, closeWarning,
};
