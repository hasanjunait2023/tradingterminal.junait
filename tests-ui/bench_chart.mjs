// Chart performance bench (PRODUCT_GAP_RESEARCH gap 16): frame rate and memory of the real chart with
// long history and many indicators. It loads offline synthetic M1 bars (10k and 100k by default) into
// the app's own chart, adds native indicators, then pans for a few seconds frame by frame and reports
// average FPS, p95 and worst frame time, load time and JS heap. Nothing is sent to the engine.
//
// Run it on the PC (numbers from a headless software renderer mean little):
//   1. start the engine and the dev server as for the other UI tests (desktop: npm run dev)
//   2. PowerShell: $env:CHROME_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe"; $env:HEADED="1"; $env:TT_PORT="<engine port>"
//      node tests-ui\bench_chart.mjs
//      (from a folder where `playwright` is installed; BARS=10000,100000 INDICATORS=12 SECONDS=6 to change the load)
// Writes the JSON result to stdout and to bench-chart-<date>.json in the current folder.
// Targets used in docs (README "Performance bench"): p95 frame <= 16.7 ms at 10k bars and <= 33 ms at 100k.
import { writeFileSync } from 'node:fs';
import { envInt, preflightPaperEngine, summarize } from './bench_stats.mjs';

let PORT, BARS, INDICATORS, SECONDS;
try {
  PORT = envInt('TT_PORT', process.env.TT_PORT, 8765, { min: 1, max: 65535 });
  const barParts = (process.env.BARS || '10000,100000').split(',').map((v) => v.trim()).filter(Boolean);
  if (!barParts.length) throw new Error('BARS must list at least one bar count, e.g. BARS=10000,100000');
  BARS = barParts.map((v) => envInt('BARS', v, 0, { min: 1 }));
  INDICATORS = envInt('INDICATORS', process.env.INDICATORS, 12, { min: 0, max: 100 });
  SECONDS = envInt('SECONDS', process.env.SECONDS, 5, { min: 1, max: 600 });
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
const TOKEN = process.env.TT_TOKEN || 'dev';
const headed = !!process.env.HEADED;

// Paper/sim only, fail-closed (same rule as the e2e legacy spec): refuse to
// launch unless every account on the engine is simulator/demo/paper.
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
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('tt.startupSeen', '9999999999999'));
  await page.goto(`http://localhost:5173/?port=${PORT}&token=${TOKEN}&workspace=chart`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(2500);

  const results = [];
  for (const n of BARS) {
    const r = await page.evaluate(async ({ n, k, seconds }) => {
      const chart = window.__ttWorkspace.chart;
      const frame = () => new Promise((res) => requestAnimationFrame(res));
      const heap = () => (performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null);
      // synthetic M1 random walk ending now
      const bars = [];
      let px = 2000, t = Math.floor(Date.now() / 60000) * 60000 - (n - 1) * 60000;
      for (let i = 0; i < n; i++, t += 60000) {
        const o = px, c = o + (Math.random() - 0.5) * 2;
        bars.push({ time: t, open: o, high: Math.max(o, c) + Math.random(), low: Math.min(o, c) - Math.random(), close: c, volume: 100 + Math.random() * 900 });
        px = c;
      }
      for (const h of chart.indicators?.() || []) { try { h.remove?.(); } catch { /* gone */ } }
      const heap0 = heap();
      const t0 = performance.now();
      await chart.setMarket({ symbol: 'BENCH', timeframe: '1', data: bars });
      await frame(); await frame();
      const loadMs = Math.round(performance.now() - t0);
      const types = (await chart.availableNativeIndicators()).filter((x) => x.supported !== false).map((x) => x.type);
      const pick = [...types.filter((x) => !x.startsWith('tt.')), ...types.filter((x) => x.startsWith('tt.'))].slice(0, k);
      const t1 = performance.now();
      for (const type of pick) { try { chart.addNativeIndicator(type); } catch { /* skip a type the renderer refuses */ } }
      await new Promise((res) => setTimeout(res, 1500));
      const indMs = Math.round(performance.now() - t1);
      chart.setVisibleRangePreset?.('ALL');
      await frame(); await frame();
      // pan back and forth one step per frame
      const dts = [];
      let last = performance.now(), dir = -1, steps = 0;
      const end = last + seconds * 1000;
      while (performance.now() < end) {
        chart.panBy(dir * 0.01);
        if (++steps % 60 === 0) dir = -dir;
        await frame();
        const now = performance.now();
        dts.push(now - last);
        last = now;
      }
      return { bars: n, indicators: pick.length, load_ms: loadMs, indicators_ms: indMs, frames: dts.length, dts,
        heap_mb_before: heap0, heap_mb_after: heap() };
    }, { n, k: INDICATORS, seconds: SECONDS });
    const frame = summarize(r.dts); // throws on an empty pan instead of reporting NaN
    delete r.dts;
    Object.assign(r, { fps: Math.round(1000 / frame.mean), p50_ms: frame.p50, p95_ms: frame.p95, worst_ms: Math.round(frame.max) });
    results.push(r);
    console.error(`${n} bars: ${r.fps} fps, p95 ${r.p95_ms} ms, worst ${r.worst_ms} ms, heap ${r.heap_mb_after} MB`);
  }
  const out = { when: new Date().toISOString(), headed, ua: await page.evaluate(() => navigator.userAgent), results, errors };
  writeFileSync(`bench-chart-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out, null, 1));
} finally {
  await browser.close(); // never leak the browser on a failed measurement
}
process.exit(errors.length ? 1 : 0);
