import { expect, test } from '@playwright/test';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Runs the curated tests-ui/*.mjs scripts as child processes against the stack
// from playwright.config.ts (engine :8765 token dev, Vite dev :5173).
// Curated = needs nothing but the default Paper (simulator) engine and exits
// non-zero on failure. The rest of the 24 scripts need special setup (mock
// LLM settings, fixture settings.json, remote gateway, a real GPU, ...) and
// are catalogued in tests-ui/README.md; run any of them on demand with
//   TT_E2E_SCRIPTS=ui_tester,ui_research npm run test:e2e:legacy
// after doing the setup its header comment describes.
const CURATED = [
  'ui_smoke',      // load, chart, ticket preview, paper order, toast, pan fps
  'ui_indicators', // every tt.* native indicator mounts without errors
  'ui_drawings',   // every tt.* drawing tool paints without errors
  'ui_orderflow',  // order-flow workspace on the simulator source
  'ui_seconds',    // seconds/tick charts on the simulator
  'ui_mobile',     // phone viewport layout + Order tab
];
// These three take an optional screenshot path as argv[2].
const SCREENSHOT_ARG = new Set(['ui_smoke', 'ui_indicators', 'ui_drawings']);

const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoDir = path.resolve(desktopDir, '..');
const scripts = (process.env.TT_E2E_SCRIPTS || CURATED.join(','))
  .split(',').map((s) => s.trim().replace(/\.mjs$/, '')).filter(Boolean);

// The scripts import 'playwright', which is a desktop devDependency; Node
// resolves imports from the script's folder, so tests-ui needs a node_modules
// link to desktop's (git-ignored, created here if missing).
function ensureTestsUiNodeModules() {
  const link = path.join(repoDir, 'tests-ui', 'node_modules');
  try {
    if (lstatSync(link)) return; // link or real folder already there
  } catch { /* missing: create it below */ }
  symlinkSync(path.join('..', 'desktop', 'node_modules'), link,
    process.platform === 'win32' ? 'junction' : 'dir');
}


// Fail-closed paper-only preflight (review P1): legacy scripts click send,
// so every account on the engine must be simulator/demo before any runs.
test.beforeAll(async () => {
  const res = await fetch('http://127.0.0.1:8765/accounts', { headers: { 'X-TT-Token': 'dev' } });
  expect(res.ok, 'accounts preflight failed').toBe(true);
  const body: any = await res.json();
  const accounts = Array.isArray(body) ? body : body.accounts ?? [];
  expect(accounts.length, 'no accounts on e2e engine').toBeGreaterThan(0);
  for (const a of accounts) {
    const kind = String(a.platform ?? a.kind ?? a.type ?? '').toLowerCase();
    expect(['sim','simulator','demo','paper'].some(k=>kind.includes(k)), `non-paper account in e2e: ${JSON.stringify(a).slice(0,200)}`).toBe(true);
  }
});

for (const name of scripts) {
  test(`legacy ${name}`, async ({}, testInfo) => {
    test.setTimeout(240_000);
    ensureTestsUiNodeModules();
    const scriptPath = path.join(repoDir, 'tests-ui', `${name}.mjs`);
    expect(existsSync(scriptPath), `no such script: tests-ui/${name}.mjs`).toBe(true);
    const args = [scriptPath];
    if (SCREENSHOT_ARG.has(name)) args.push(testInfo.outputPath(`${name}.png`));
    const env = {
      ...process.env,
      TT_PORT: '8765', PORT: '8765', ENGINE_PORT: '8765',
    };
    if (!env.CHROME_PATH) delete env.CHROME_PATH; // empty = Playwright's own Chromium
    const { code, output } = await new Promise<{ code: number | null; output: string }>((resolve) => {
      const child = spawn(process.execPath, args, { cwd: repoDir, env });
      let output = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 210_000);
      child.stdout.on('data', (d) => { output += d; });
      child.stderr.on('data', (d) => { output += d; });
      child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, output: output + String(e) }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, output }); });
    });
    await testInfo.attach(`${name}.log`, { body: output, contentType: 'text/plain' });
    console.log(`--- ${name} (exit ${code}) ---\n${output.trim().slice(-4000)}`);
    expect(code, `${name} exited ${code}; last output:\n${output.trim().slice(-2000)}`).toBe(0);
  });
}
