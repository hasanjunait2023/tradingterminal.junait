// Startup + tick-to-paint bench (PARITY "Chart performance bench" gap: bench_chart.mjs covers
// pan FPS/heap; this covers the two latencies a trader feels first).
//
//   startup: RUNS fresh page loads of the chart workspace; per run, navigation timings plus
//     time-to-first-paint = performance.now() when the chart reports painted/interactive
//     (Vela chart.ready()) and two animation frames have run. First run is a fresh browser
//     context (cold-ish: browser process already up), later runs are warm contexts.
//   tick-to-paint: a synthetic in-page DataProvider (registered as ttbench:TTBENCH, offline
//     deterministic M1 bars, nothing sent to the engine) whose subscribe() onBar is driven
//     directly — the same callback the engine provider calls per tick, so this measures
//     Vela update -> painted frame (double-rAF), NOT engine WebSocket or ticket rendering.
//     Also reports the synchronous onBar cost separately from the frame wait.
//
// Paper/sim only: a fail-closed preflight (bench_stats.mjs, same rule as the e2e legacy
// spec) refuses to launch unless every account on the engine is simulator/demo/paper.
// No orders, no alerts, no settings writes; the synthetic symbol exists only in this page.
//
// Run it on the PC (numbers from a headless software renderer mean little):
//   1. start the engine (Paper) and the dev server as for the other UI tests (desktop: npm run dev)
//      — the dev server is required: window.__ttWorkspace exists in dev builds only.
//   2. PowerShell: $env:CHROME_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe"; $env:HEADED="1"; $env:TT_PORT="<engine port>"
//      node tests-ui\bench_startup_tick.mjs
//      (from a folder where `playwright` is installed; RUNS=3 TICKS=120 BARS=2000 to change the load)
// Writes the JSON result to stdout and to bench-startup-tick-<date>.json in the current folder.
// Exit 2 = refused/invalid setup (preflight or env), 1 = page errors or a failed measurement.
import { writeFileSync } from 'node:fs';
import { envInt, localUiUrl, preflightPaperEngine, summarize } from './bench_stats.mjs';

let PORT, RUNS, TICKS, BARS, UI;
try {
  PORT = envInt('TT_PORT', process.env.TT_PORT, 8765, { min: 1, max: 65535 });
  RUNS = envInt('RUNS', process.env.RUNS, 3, { min: 1, max: 10 });
  TICKS = envInt('TICKS', process.env.TICKS, 120, { min: 10, max: 5000 });
  BARS = envInt('BARS', process.env.BARS, 2000, { min: 100, max: 20000 }); // capped: synthetic bars live in-page
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
const TOKEN = process.env.TT_TOKEN || 'dev';
// localhost-only, fail closed (the page URL carries the engine token): a remote
// TT_UI_URL is refused before preflight/browser, never silently honoured.
try {
  UI = localUiUrl(process.env.TT_UI_URL);
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
const headed = !!process.env.HEADED;

try {
  const accounts = await preflightPaperEngine({ port: PORT, token: TOKEN });
  console.error(`paper preflight ok: ${accounts.length} account(s), all simulator/demo/paper`);
} catch (e) {
  console.error(e.message);
  process.exit(2);
}

// Imported after env+preflight so a refusal works even where playwright is not installed.
const { chromium } = await import('playwright');
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH, headless: !headed,
  args: headed ? ['--enable-precise-memory-info'] : ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--enable-precise-memory-info'],
});
const errors = [];
try {
  // --- startup: fresh context per run, keep the last page for the tick bench ---
  const startup = [];
  let page = null;
  for (let run = 0; run < RUNS; run++) {
    const ctx = await browser.newContext({ viewport: { width: 1600, height: 950 } });
    page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(() => localStorage.setItem('tt.startupSeen', '9999999999999'));
    await page.goto(`${UI}/?port=${PORT}&token=${TOKEN}&workspace=chart`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
    const m = await page.evaluate(async () => {
      const chart = window.__ttWorkspace.chart;
      const hookMs = performance.now();
      await chart.ready(); // resolves once painted + interactive (first candle paint)
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const nav = performance.getEntriesByType('navigation')[0];
      const canvases = [...document.querySelectorAll('canvas')].filter((c) => c.width > 0 && c.height > 0);
      return {
        hook_ms: Math.round(hookMs),
        first_paint_ms: Math.round(performance.now()),
        response_end_ms: nav ? Math.round(nav.responseEnd) : null,
        dom_content_loaded_ms: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
        canvases: canvases.length,
        heap_mb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
      };
    });
    if (m.canvases === 0) throw new Error(`startup run ${run + 1}: chart hook present but no sized canvas painted`);
    startup.push({ run: run + 1, cold_context: run === 0, ...m });
    console.error(`startup run ${run + 1}: first paint ${m.first_paint_ms} ms (hook ${m.hook_ms} ms, ${m.canvases} canvases)`);
    if (run < RUNS - 1) await ctx.close();
  }

  // --- tick-to-paint on the last startup page, synthetic provider only ---
  await page.waitForTimeout(1000); // let the real chart settle; the bench symbol replaces it in-page
  const tick = await page.evaluate(async ({ bars: nBars, ticks }) => {
    const chart = window.__ttWorkspace.chart;
    // deterministic bars (seeded LCG — same series every run, unlike Math.random)
    let seed = 123456789;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const bars = [];
    let px = 2000;
    const lastT = Math.floor(Date.now() / 60000) * 60000;
    for (let i = 0, t = lastT - (nBars - 1) * 60000; i < nBars; i++, t += 60000) {
      const o = px, c = o + (rnd() - 0.5) * 2;
      bars.push({ time: t, open: o, high: Math.max(o, c) + rnd(), low: Math.min(o, c) - rnd(), close: c, volume: 100 + rnd() * 900 });
      px = c;
    }
    let onBar = null;
    chart.data.registerProvider('ttbench', {
      info: () => ({ name: 'ttbench', description: 'Synthetic bench provider (offline)' }),
      listSymbols: async () => [{ ticker: 'TTBENCH', description: 'Synthetic bench symbol', type: 'forex' }],
      getSymbolInfo: async (ticker) => ({ ticker, timezone: 'Etc/UTC', session: '24x7', type: 'forex' }),
      getBars: async (_ticker, _tf, range) => {
        const hit = bars.filter((b) =>
          (range?.from == null || b.time >= range.from) && (range?.to == null || b.time <= range.to));
        return hit.length ? hit : bars; // never answer empty: the bench symbol must paint
      },
      subscribe: (_ticker, _tf, cb) => { onBar = cb; return () => { if (onBar === cb) onBar = null; }; },
    });
    await chart.setMarket({ symbol: 'ttbench:TTBENCH', timeframe: '1' });
    await chart.ready();
    for (let i = 0; i < 100 && !onBar; i++) await new Promise((r) => setTimeout(r, 50));
    if (!onBar) throw new Error('synthetic provider subscribe() was never called — tick path not live');
    const frame = () => new Promise((res) => requestAnimationFrame(res));
    await frame(); await frame();
    const WARMUP = 10;
    const syncMs = [], paintMs = [];
    let bar = { ...bars[bars.length - 1] };
    for (let i = 0; i < WARMUP + ticks; i++) {
      const price = bar.close + (rnd() - 0.5) * 0.4;
      bar = { ...bar, high: Math.max(bar.high, price), low: Math.min(bar.low, price), close: price, volume: (bar.volume ?? 0) + 1 };
      const t0 = performance.now();
      onBar(bar); // the exact callback the engine provider invokes per tick
      const t1 = performance.now();
      await frame(); await frame(); // second frame runs after the updated candle painted
      const t2 = performance.now();
      if (i >= WARMUP) { syncMs.push(t1 - t0); paintMs.push(t2 - t0); }
      // jittered gap (30-70 ms) so ticks land at varying phases of the frame clock
      await new Promise((r) => setTimeout(r, 30 + rnd() * 40));
    }
    return { syncMs, paintMs, heap_mb: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null };
  }, { bars: BARS, ticks: TICKS });

  const out = {
    when: new Date().toISOString(), headed,
    ua: await page.evaluate(() => navigator.userAgent),
    startup: { runs: startup, first_paint_ms: summarize(startup.map((s) => s.first_paint_ms)) },
    tick_to_paint: {
      bars: BARS, ticks: TICKS,
      note: 'synthetic provider onBar -> painted frame (double-rAF), workspace indicators as loaded; excludes engine WebSocket and ticket rendering',
      sync_update_ms: summarize(tick.syncMs),
      paint_ms: summarize(tick.paintMs),
      heap_mb_after: tick.heap_mb,
    },
    errors,
  };
  console.error(`tick-to-paint (${TICKS} ticks, ${BARS} bars): paint p50 ${out.tick_to_paint.paint_ms.p50} ms, p95 ${out.tick_to_paint.paint_ms.p95} ms; sync update p95 ${out.tick_to_paint.sync_update_ms.p95} ms`);
  writeFileSync(`bench-startup-tick-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out, null, 1));
} finally {
  await browser.close();
}
process.exit(errors.length ? 1 : 0);
