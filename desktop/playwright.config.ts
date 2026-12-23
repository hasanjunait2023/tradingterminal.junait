import { defineConfig } from '@playwright/test';

// E2E wiring for the tests-ui Playwright scripts (catalogue: tests-ui/README.md).
// Two projects:
//   smoke  - native @playwright/test spec (e2e/smoke.spec.ts); runs against the
//            Vite dev server and the production preview build alike.
//   legacy - the curated tests-ui/*.mjs scripts that need nothing but the
//            default Paper (simulator) engine, run as child processes
//            (e2e/legacy.spec.ts). They need the dev server (dev-only
//            window.__ttWorkspace hook), so TT_E2E_SERVER=preview is smoke-only.
// The stack (engine + Vite) is started by scripts/e2e-stack.mjs as the
// webServer below; locally an already-running stack on :5173 is reused.
const CI = !!process.env.CI;

export default defineConfig({
  testDir: './e2e',
  outputDir: 'test-results',
  // One shared paper engine: tests mutate its state (orders, settings), so
  // they must never run in parallel against it.
  workers: 1,
  fullyParallel: false,
  forbidOnly: CI,
  retries: CI ? 2 : 0,
  timeout: 180_000,
  expect: { timeout: 30_000 },
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: process.env.TT_E2E_REPORT_DIR || 'playwright-report' }],
    ...(CI ? [['github'] as const] : []),
  ],
  use: {
    baseURL: 'http://localhost:5173',
    viewport: { width: 1600, height: 950 },
    actionTimeout: 30_000,
    navigationTimeout: 60_000,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    // Software WebGL, same flags the legacy scripts launch Chromium with:
    // the chart canvas must paint on GPU-less CI runners.
    launchOptions: { args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--disable-dev-shm-usage'] },
  },
  projects: [
    { name: 'smoke', testMatch: /smoke\.spec\.ts/ },
    { name: 'legacy', testMatch: /legacy\.spec\.ts/ },
  ],
  webServer: {
    command: 'node scripts/e2e-stack.mjs',
    url: 'http://localhost:5173',
    reuseExistingServer: false, // P1 review: never reuse a dev stack (could hold real accounts)
    timeout: 180_000,
    stdout: 'pipe',
    stderr: 'pipe',
    gracefulShutdown: { signal: 'SIGTERM', timeout: 10_000 },
  },
});
