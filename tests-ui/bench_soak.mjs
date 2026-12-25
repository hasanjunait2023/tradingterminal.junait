// Chart soak bench (PARITY "Chart performance bench" gap: bench_chart.mjs and
// bench_startup_tick.mjs are minutes-long; this is the long-run leak/stability
// check — default 8 hours).
//
//   A synthetic in-page DataProvider (ttbench:TTBENCH, offline deterministic
//   M1 bars, nothing sent to the engine — same pattern as bench_startup_tick)
//   is driven by an in-page interval: every tick updates the live bar through
//   the provider's onBar callback, and a new bar is appended each minute, so
//   the chart accumulates history exactly like a session left open. Node only
//   samples periodically (default every 60s): JS heap, FPS over the interval,
//   tick-to-paint p50/p95 from in-page double-rAF probes, tick count, tab
//   visibility. The report carries the raw sample series plus a heap
//   leak-slope summary (MB/hour, least squares; heuristic flag only).
//   Excludes engine WebSocket and ticket rendering, like the tick bench.
//
// Paper/sim only: fail-closed preflight (bench_stats.mjs) refuses to launch
// unless every account on the engine is simulator/demo/paper. No orders, no
// alerts, no settings writes; the synthetic symbol exists only in this page.
//
// Run it on the PC (numbers from a headless software renderer mean little),
// headed and with the window visible/foreground — a hidden or minimised tab
// throttles rAF and the FPS numbers stop meaning anything (hidden samples
// are counted in the report):
//   1. start the engine (Paper) and the dev server as for the other UI tests
//      (desktop: npm run dev) — window.__ttWorkspace exists in dev builds only.
//   2. PowerShell: $env:CHROME_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe"; $env:HEADED="1"; $env:TT_PORT="<engine port>"
//      node tests-ui\bench_soak.mjs                 # 8h, sample every 60s
//      node tests-ui\bench_soak.mjs --duration 30m --sample-every 30s --tick-ms 250 --bars 2000
//      (env equivalents: SOAK_DURATION, SAMPLE_EVERY, TICK_MS, BARS, SOAK_OUT)
// Ctrl+C / SIGTERM stops gracefully: final sample, report written, exit 0
// (a second signal forces exit; the last checkpoint is already on disk).
// The JSON report is checkpointed to bench-soak-<date>.json (or --out) after
// every sample, so a crash/power loss keeps the data gathered so far, and
// printed to stdout at the end. Exit 2 = refused/invalid setup (preflight,
// args or env), 1 = page errors or a failed measurement.
import { writeFileSync } from 'node:fs';
import {
  envInt, localUiUrl, parseSoakArgs, preflightPaperEngine, summarize, summarizeSoak,
} from './bench_stats.mjs';

const USAGE = `usage: node tests-ui/bench_soak.mjs [--duration 8h] [--sample-every 60s] [--tick-ms 250] [--bars 2000] [--out file.json]
  --duration      total soak length, 5s..24h (default 8h; env SOAK_DURATION)
  --sample-every  heap/FPS/tick-to-paint sample interval (default 60s; env SAMPLE_EVERY)
  --tick-ms       synthetic tick interval in ms, 16..5000 (default 250; env TICK_MS)
  --bars          synthetic seed bars, 100..20000 (default 2000; env BARS)
  --out           report path (default bench-soak-<date>.json; env SOAK_OUT)
Paper/demo engine + dev server required; see the header of this file.`;

let cfg, PORT, UI;
try {
  cfg = parseSoakArgs(process.argv.slice(2), process.env);
  if (cfg.help) { console.log(USAGE); process.exit(0); }
  PORT = envInt('TT_PORT', process.env.TT_PORT, 8765, { min: 1, max: 65535 });
  UI = localUiUrl(process.env.TT_UI_URL); // localhost only: the URL carries the engine token
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
const TOKEN = process.env.TT_TOKEN || 'dev';
const headed = !!process.env.HEADED;
const outPath = cfg.out ?? `bench-soak-${new Date().toISOString().slice(0, 10)}.json`;

try {
  const accounts = await preflightPaperEngine({ port: PORT, token: TOKEN });
  console.error(`paper preflight ok: ${accounts.length} account(s), all simulator/demo/paper`);
} catch (e) {
  console.error(e.message);
  process.exit(2);
}

// Imported after args+preflight so a refusal works even where playwright is not installed.
const { chromium } = await import('playwright');
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH, headless: !headed,
  args: headed ? ['--enable-precise-memory-info'] : ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist', '--enable-precise-memory-info'],
});

// Errors are capped: an 8h run must not grow the harness itself without bound.
const errors = [];
let errorCount = 0;
const recordError = (msg) => { errorCount++; if (errors.length < 20) errors.push(String(msg)); };

let stopReason = null; // 'signal' once Ctrl+C/SIGTERM asks for a graceful stop
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (stopReason) process.exit(130); // second signal: force, checkpoint is on disk
    stopReason = 'signal';
    console.error(`\n${sig}: stopping gracefully (final sample + report); signal again to force`);
  });
}

const samples = [];
const startedAt = new Date();
const t0 = Date.now();
let ua = null;
let failure = null;

const buildReport = () => ({
  when: startedAt.toISOString(), headed, ua,
  config: {
    duration_ms: cfg.durationMs, sample_every_ms: cfg.sampleEveryMs,
    tick_ms: cfg.tickMs, bars: cfg.bars,
  },
  stopped_early: Date.now() - t0 < cfg.durationMs,
  stop_reason: failure ? 'failed' : (stopReason ?? 'completed'),
  note: 'synthetic provider onBar ticks in-page; heap/FPS/tick-to-paint sampled per interval; excludes engine WebSocket and ticket rendering; hidden_samples > 0 means rAF was throttled and FPS is not meaningful for those intervals',
  summary: summarizeSoak(samples),
  samples,
  errors, error_count: errorCount,
});
const checkpoint = () => writeFileSync(outPath, JSON.stringify(buildReport(), null, 1));

const sleepInterruptible = async (ms) => {
  const end = Date.now() + ms;
  while (!stopReason && Date.now() < end)
    await new Promise((r) => setTimeout(r, Math.min(250, end - Date.now())));
};

try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 950 } });
  page.on('pageerror', (e) => recordError(e.message));
  await page.addInitScript(() => localStorage.setItem('tt.startupSeen', '9999999999999'));
  await page.goto(`${UI}/?port=${PORT}&token=${TOKEN}&workspace=chart`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__ttWorkspace?.chart, null, { timeout: 30000 });
  await page.waitForTimeout(1000); // let the real chart settle; the bench symbol replaces it in-page
  ua = await page.evaluate(() => navigator.userAgent);

  // Install the synthetic provider + in-page tick driver. Everything hot runs
  // in-page; Node only calls __ttSoak.sample() per interval.
  await page.evaluate(async ({ bars: nBars, tickMs }) => {
    const chart = window.__ttWorkspace.chart;
    let seed = 123456789; // deterministic series, same as bench_startup_tick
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

    const state = {
      ticks: 0, frames: 0, worstFrameMs: 0, paintMs: [],
      intervalStart: performance.now(), lastFrame: performance.now(), stopped: false,
    };
    let bar = { ...bars[bars.length - 1] };
    const frameLoop = () => {
      if (state.stopped) return;
      const now = performance.now();
      state.worstFrameMs = Math.max(state.worstFrameMs, now - state.lastFrame);
      state.lastFrame = now;
      state.frames++;
      requestAnimationFrame(frameLoop);
    };
    requestAnimationFrame(frameLoop);

    const timer = setInterval(() => {
      const minute = Math.floor(Date.now() / 60000) * 60000;
      if (minute > bar.time) // new minute: append a fresh bar, history grows like a live session
        bar = { time: minute, open: bar.close, high: bar.close, low: bar.close, close: bar.close, volume: 0 };
      const price = bar.close + (rnd() - 0.5) * 0.4;
      bar = { ...bar, high: Math.max(bar.high, price), low: Math.min(bar.low, price), close: price, volume: (bar.volume ?? 0) + 1 };
      state.ticks++;
      if (state.ticks % 20 === 0) { // tick-to-paint probe: onBar -> painted frame (double-rAF)
        const probeT0 = performance.now();
        onBar(bar);
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (state.paintMs.length < 1000) state.paintMs.push(performance.now() - probeT0);
        }));
      } else {
        onBar(bar); // the exact callback the engine provider invokes per tick
      }
    }, tickMs);

    window.__ttSoak = {
      sample() {
        const now = performance.now();
        const intervalMs = now - state.intervalStart;
        const out = {
          intervalMs: Math.round(intervalMs),
          ticks: state.ticks,
          fps: intervalMs > 0 ? Math.round((state.frames / (intervalMs / 1000)) * 10) / 10 : null,
          worstFrameMs: Math.round(state.worstFrameMs * 10) / 10,
          paintMs: state.paintMs,
          heapMb: performance.memory ? Math.round((performance.memory.usedJSHeapSize / 1048576) * 10) / 10 : null,
          hidden: document.visibilityState !== 'visible',
        };
        state.frames = 0; state.worstFrameMs = 0; state.paintMs = [];
        state.intervalStart = now; state.lastFrame = now;
        return out;
      },
      stop() { state.stopped = true; clearInterval(timer); },
    };
  }, { bars: cfg.bars, tickMs: cfg.tickMs });

  const takeSample = async () => {
    const s = await page.evaluate(() => window.__ttSoak.sample());
    const paint = s.paintMs.length ? summarize(s.paintMs) : null;
    const sample = {
      elapsedMs: Date.now() - t0,
      heapMb: s.heapMb,
      // A sub-second interval (baseline/final) has no meaningful FPS.
      fps: s.intervalMs >= 1000 ? s.fps : null,
      worstFrameMs: s.intervalMs >= 1000 ? s.worstFrameMs : null,
      tickPaintP50Ms: paint?.p50 ?? null,
      tickPaintP95Ms: paint?.p95 ?? null,
      ticks: s.ticks,
      hidden: s.hidden,
    };
    samples.push(sample);
    checkpoint(); // also proves the out path is writable before hour 8, not after
    const mins = (sample.elapsedMs / 60000).toFixed(1);
    console.error(`soak ${mins}m/${(cfg.durationMs / 60000).toFixed(0)}m: heap ${sample.heapMb ?? '?'} MB, fps ${sample.fps ?? '?'}, tick-paint p95 ${sample.tickPaintP95Ms ?? '?'} ms, ticks ${sample.ticks}${sample.hidden ? ' [hidden tab]' : ''}`);
    return sample;
  };

  console.error(`soak started: ${(cfg.durationMs / 3600000).toFixed(2)}h, sample every ${cfg.sampleEveryMs / 1000}s, tick ${cfg.tickMs}ms, ${cfg.bars} seed bars -> ${outPath}`);
  await takeSample(); // baseline heap before the long run
  while (!stopReason && Date.now() - t0 < cfg.durationMs) {
    await sleepInterruptible(Math.min(cfg.sampleEveryMs, cfg.durationMs - (Date.now() - t0)));
    if (stopReason && Date.now() - samples[samples.length - 1].elapsedMs < 1000) break;
    await takeSample();
  }
  await page.evaluate(() => window.__ttSoak?.stop()).catch(() => { /* page already gone */ });
} catch (e) {
  failure = e;
  recordError(e.message);
  console.error(`soak failed after ${((Date.now() - t0) / 60000).toFixed(1)}m: ${e.message} — report with ${samples.length} sample(s) still written`);
} finally {
  await browser.close().catch(() => { /* never mask the report */ });
}

const report = buildReport();
try {
  writeFileSync(outPath, JSON.stringify(report, null, 1));
} catch (e) {
  console.error(`cannot write report to ${outPath}: ${e.message}`);
  process.exit(1);
}
const s = report.summary;
console.error(`soak done (${report.stop_reason}, ${(s.elapsed_ms / 3600000).toFixed(2)}h, ${s.samples} samples, ${s.ticks_total} ticks): heap ${s.heap_mb ? `${s.heap_mb.first}->${s.heap_mb.last} MB, slope ${s.heap_mb.slope_mb_per_hour ?? '?'} MB/h` : 'unavailable'}, fps p50 ${s.fps?.p50 ?? '?'}, tick-paint p95 p50 ${s.tick_paint_p95_ms?.p50 ?? '?'} ms, suspected leak: ${s.suspected_leak}, errors: ${errorCount}`);
console.log(JSON.stringify(report, null, 1));
process.exit(errorCount ? 1 : 0);
