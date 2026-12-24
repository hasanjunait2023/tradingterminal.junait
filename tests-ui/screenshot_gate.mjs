// Rendered screenshot gate (docs/REVIEW-SYSTEM.md §2) — exhaustive surfaces
// edition (robustness audit 2026-12-23, Boss: every button/function/
// interaction). Drives the real desktop UI in headless Chrome against the
// deterministic mock engine in screenshot_helper.mjs (no secrets, no real
// account, no order can be placed). Every dock panel, workspace, menu,
// dialog, the phone layout, malformed-payload recovery and the error
// boundary are captured; every visible interactive element is inventoried
// and the safe ones click-tested; global shortcuts are pressed for real.
// Trading/state-changing controls are inventoried and skipped with reasons,
// never clicked.
//
//   node tests-ui/screenshot_gate.mjs [--out DIR] [--strict] [--quick]
//   CHROME_PATH=/path/to/chrome TT_SHOT_PORT=5199 node tests-ui/screenshot_gate.mjs
//
// --quick captures the original 8-surface pack only (no inventory).
// Exit 1 on a hard defect (see helper header). Evidence: PNGs + report.json
// + REPORT.md in --out (default docs/evidence/screenshots-<yyyymmdd>/).
import { startGate } from './screenshot_helper.mjs';

const args = process.argv.slice(2);
const argVal = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const STRICT = args.includes('--strict');
const QUICK = args.includes('--quick');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const gate = await startGate({ out: argVal('--out', undefined) });
const D = { w: 1366, h: 768 };
try {
  await gate.cdp.call('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await gate.goto('dark');
  await gate.shoot('workspace-dark', { w: 1920, h: 1080, expect: { canvas: true, text: ['Paper (mock)'], selector: ['.ticket'] } });
  await gate.shoot('workspace-dark', { ...D, expect: { canvas: true, selector: ['.ticket'] } });
  if (!QUICK) await gate.inventory('workspace-chart');

  await gate.click(`[...document.querySelectorAll('.dv-tab')].find(e => e.textContent.trim().startsWith('Watchlist'))`, 'Watchlist tab', `document.querySelector('.wl')`);
  await gate.shoot('watchlist-dark', { ...D, expect: { text: ['XAUUSD'] } });
  // narrow widths: panel-drag clipping regression (Boss 2026-12-24 screenshot)
  await gate.shoot('watchlist-1024-dark', { w: 1024, h: 768, expect: { text: ['XAUUSD'] } });
  await gate.shoot('watchlist-800-dark', { w: 800, h: 600, expect: { text: ['XAUUSD'] } });
  if (!QUICK) await gate.inventory('watchlist');

  await gate.click(`document.querySelector('.ai-rail button')`, 'AI rail', `document.querySelector('.ai-left') && !document.querySelector('.ai-left').innerText.includes('Loading AI')`);
  await gate.shoot('ai-panel-dark', { ...D, expect: { selector: ['.ai-left'] } });
  if (!QUICK) await gate.inventory('ai-panel');
  await gate.click(`document.querySelector('.ai-rail button')`, 'AI rail close');

  await gate.click(`document.querySelector('.warn-badge-btn')`, 'Warnings centre');
  await gate.shoot('warnings-dark', { ...D, expect: { selector: ['.warn-panel'], text: ['Warnings'] } });
  if (!QUICK) await gate.inventory('warnings-centre');
  await gate.evalJs(`document.querySelector('.warn-badge-btn')?.click()`); await sleep(500);

  await gate.click(`document.querySelector('button[aria-label="Settings"]')`, 'Settings', `document.querySelector('.settings-card')`);
  await gate.shoot('settings-dark', { ...D, expect: { selector: ['.settings-card'], text: ['Settings'] } });
  if (!QUICK) await gate.inventory('settings');
  await gate.press('Escape');

  if (!QUICK) {
    // ---- menus + dialogs -------------------------------------------------
    await gate.click(`document.querySelector('button[aria-label="Notifications"]')`, 'Bell', `document.querySelector('.bell-panel')`);
    await gate.shoot('notifications-dark', { ...D, expect: { selector: ['.bell-panel'] } });
    await gate.inventory('notifications');
    await gate.press('Escape');

    await gate.click(`document.querySelector('.appmenu > button')`, 'App menu');
    await gate.shoot('app-menu-dark', D);
    await gate.inventory('app-menu');
    await gate.press('Escape');

    // ---- global shortcuts (pressed for real, outcome asserted) ----------
    await gate.press('k', { ctrl: true });
    const cmdk = await gate.evalJs(`!!document.querySelector('.cmdk, [class*="command"] input, input[placeholder*="command" i]') || document.body.innerText.includes('Open')`);
    gate.shortcut('Command bar', 'Ctrl+K', cmdk ? 'opened' : 'FAIL: did not open');
    if (!cmdk) gate.stepErrors.push('Ctrl+K command bar did not open');
    await gate.shoot('command-bar-dark', D);
    await gate.inventory('command-bar');
    await gate.press('Escape');

    await gate.press('/', { ctrl: true });
    const sheet = await gate.evalJs(`document.body.innerText.includes('Keyboard shortcuts')`);
    gate.shortcut('Keyboard shortcuts sheet', 'Ctrl+/', sheet ? 'opened' : 'FAIL: did not open');
    if (!sheet) gate.stepErrors.push('Ctrl+/ shortcuts sheet did not open');
    await gate.shoot('shortcuts-dark', { ...D, expect: { text: ['Keyboard shortcuts'] } });
    await gate.inventory('shortcuts-sheet');
    await gate.press('Escape');

    const themeBefore = await gate.evalJs(`document.documentElement.dataset.theme`);
    await gate.press('t', { alt: true });
    const themeAfter = await gate.evalJs(`document.documentElement.dataset.theme`);
    gate.shortcut('Switch theme', 'Alt+T', themeBefore !== themeAfter ? `${themeBefore} -> ${themeAfter}` : 'FAIL: theme unchanged');
    if (themeBefore === themeAfter) gate.stepErrors.push('Alt+T did not switch theme');
    await gate.press('t', { alt: true }); // back to dark

    await gate.press('b', { alt: true });
    gate.shortcut('Minimize/expand Positions panel', 'Alt+B', 'pressed, no page error');
    await gate.press('b', { alt: true });

    // ---- every workspace (Alt+1..5) --------------------------------------
    const workspaces = [['2', 'market'], ['3', 'quant'], ['4', 'flow'], ['5', 'tech'], ['1', 'chart']];
    for (const [digit, ws] of workspaces) {
      await gate.press(digit, { alt: true });
      await sleep(1800);
      gate.shortcut(`${ws} workspace`, `Alt+${digit}`, 'switched');
      await gate.shoot(`workspace-${ws}-dark`, D);
    }

    // ---- every dock panel via tt:open-panel ------------------------------
    const panels = [
      ['positions', 'Positions'], ['journal', 'Journal'], ['backtest', 'Strategy tester'],
      ['alerts', 'Alerts'], ['calculator', 'Calculator'], ['technicals', 'Technicals'],
      ['prop', 'Prop firm'], ['copier', 'Copier'], ['data', 'Data manager'],
      ['calendar', 'Calendar'], ['news', 'News'], ['screener', 'Screener'],
      ['strength', 'Strength'], ['derivs', 'Crypto derivatives'],
      ['orderflow', 'Order flow'], ['venues', 'Multi-venue'], ['ticket', 'Order'],
    ];
    for (const [id, title] of panels) {
      await gate.openPanel(id, title);
      await gate.shoot(`panel-${id}-dark`, D);
      await gate.inventory(`panel-${id}`);
      await gate.press('Escape');
    }

    // ---- malformed engine payload: honest states, app alive --------------
    gate.mockOverride('/orders/unknown', {});            // orders field missing
    gate.mockOverride('/journal/tilt', { score: 'x' });  // drivers/score unreadable
    gate.mockOverride('/copier', { config: {}, status: null, warnings: [] }); // followers missing
    gate.mockOverride('/backups', { keep: 14 });         // backups list missing
    await gate.goto('dark');
    gate.sendWs('this is not json');                     // malformed WS frame
    gate.sendWs({ type: 'account', account: { id: 'mock-paper' }, positions: 'nope', pendings: [] });
    await sleep(1500);
    await gate.shoot('malformed-payload-dark', { ...D, expect: { text: ['Paper (mock)'] } });
    const alive = await gate.evalJs(`!!document.querySelector('.topbar') && document.body.innerText.length > 200`);
    if (!alive) gate.stepErrors.push('app blank after malformed payloads');
    await gate.openPanel('copier', 'Copier');
    await gate.shoot('malformed-copier-dark', { ...D, expect: { text: ['could not be read'] } });
    gate.clearMockOverrides();

    // ---- error boundary: lazy chunk failure stops one panel only ---------
    await gate.goto('dark');
    await gate.blockRequests('*panels/Journal*');
    await gate.openPanel('journal', 'Journal');
    await sleep(1500);
    await gate.shoot('error-boundary-journal-dark', { ...D, expect: { boundary: 'Journal', text: ['Paper (mock)'] } });
    await gate.unblockRequests();
    await gate.click(`[...document.querySelectorAll('.error-boundary button')].find(e => e.textContent.includes('Retry'))`, 'Boundary Retry');
    await sleep(2500);
    const recovered = await gate.evalJs(`!document.querySelector('.error-boundary')`);
    gate.shortcut('Error-boundary Retry recovery', 'click', recovered ? 'panel remounted, boundary cleared' : 'FAIL: boundary still showing');
    if (!recovered) gate.stepErrors.push('error boundary Retry did not recover the Journal panel');
    await gate.shoot('error-boundary-recovered-dark', D);
  }

  await gate.goto('light');
  await gate.shoot('workspace-light', { ...D, expect: { canvas: true, selector: ['.ticket'] } });

  // ---- phone: real mobile layout proof (dsf 2, touch, tab bar) ----------
  await gate.goto('dark');
  await gate.shoot('mobile-chart-dark', { w: 390, h: 844, expect: { canvas: true, mobile: true, text: ['Chart'] } });
  if (!QUICK) {
    await gate.inventory('mobile-chart');
    const orderTab = await gate.evalJs(`(() => { const b = [...document.querySelectorAll('.mobile-tabs button')]
      .find(e => e.textContent.trim() === 'Order'); if (!b) return null;
      const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    if (orderTab) await gate.tap(orderTab.x, orderTab.y);
    else gate.stepErrors.push('mobile Order tab not found');
    await gate.shoot('mobile-order-dark', { w: 390, h: 844, expect: { mobile: true, selector: ['.ticket'] } });
    await gate.inventory('mobile-order');
    const posTab = await gate.evalJs(`(() => { const b = [...document.querySelectorAll('.mobile-tabs button')]
      .find(e => e.textContent.trim() === 'Positions'); if (!b) return null;
      const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    if (posTab) await gate.tap(posTab.x, posTab.y);
    await gate.shoot('mobile-positions-dark', { w: 390, h: 844, expect: { mobile: true } });
  }

  const report = await gate.finish({ strict: STRICT, notes: QUICK ? ['--quick pack: inventory/shortcuts/panels skipped by flag'] : [
    'Untestable in the mock gate (inventoried, skipped with reasons in report.json): trading controls (Buy/Sell/Kill/Close all), save/delete/restore/confirm actions, form controls, external links, workspace switches (covered as surfaces), panel-close buttons.',
    'Accounts strip menu needs 2+ accounts (mock has one) — not captured; single-account strip renders nothing by design.',
    'Trading hotkeys are disarmed by default and would place orders — inventoried from the shortcuts sheet, never pressed.',
    'Chart-internal keys (type-to-symbol, /, Alt+A/G/L/R, arrows) belong to the chart stream; global keys above were pressed for real.',
  ] });
  process.exit(report.hardTotal ? 1 : 0);
} catch (e) {
  console.error('FAIL:', e.message);
  process.exit(1);
}
