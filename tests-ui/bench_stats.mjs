// Pure helpers shared by the tests-ui benches (bench_chart.mjs,
// bench_startup_tick.mjs, bench_soak.mjs): sample statistics, env/arg parsing,
// soak leak-slope summary and the fail-closed paper-only preflight. No browser,
// no I/O except the injected fetch in preflightPaperEngine — unit-tested in
// desktop/test/benchStats.test.ts and desktop/test/benchSoak.test.ts.

const round1 = (x) => Math.round(x * 10) / 10;

function checkedSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0)
    throw new Error('bench stats: no samples (empty run — refusing to report NaN)');
  for (const s of samples)
    if (typeof s !== 'number' || !Number.isFinite(s))
      throw new Error(`bench stats: non-finite sample ${String(s)}`);
  return [...samples].sort((a, b) => a - b);
}

/** Percentile with linear interpolation between closest ranks (numpy default). q in [0, 1]. */
export function percentile(samples, q) {
  if (typeof q !== 'number' || !(q >= 0 && q <= 1))
    throw new Error(`bench stats: percentile q must be in [0, 1], got ${String(q)}`);
  const s = checkedSamples(samples);
  if (s.length === 1) return s[0];
  const rank = q * (s.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  return lo === hi ? s[lo] : s[lo] + (s[hi] - s[lo]) * (rank - lo);
}

/** { n, min, p50, p95, max, mean } in ms, rounded to 0.1. Throws on an empty/non-finite run. */
export function summarize(samples) {
  const s = checkedSamples(samples);
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  return {
    n: s.length,
    min: round1(s[0]),
    p50: round1(percentile(s, 0.5)),
    p95: round1(percentile(s, 0.95)),
    max: round1(s[s.length - 1]),
    mean: round1(mean),
  };
}

/** Parse an integer env knob; unset/blank -> fallback, anything else invalid is a loud error
 *  (the old `Number(process.env.X || d)` turned a typo into NaN and a crash or a silent no-op). */
export function envInt(name, value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max)
    throw new Error(`${name} must be an integer in [${min}, ${max}], got "${value}"`);
  return n;
}

/** TT_UI_URL guard (fail closed): benches drive a page with the engine token in the
 *  URL, so the UI must be this machine — a remote TT_UI_URL would hand that token (and
 *  a synthetic-provider page) to a third party. Unset/blank -> fallback. Only http(s)
 *  on localhost / 127.0.0.1 / ::1, no embedded credentials; the refused value is never
 *  echoed (it may itself carry a token). Returns the URL without a trailing slash. */
export function localUiUrl(value, fallback = 'http://localhost:5173') {
  const raw = value === undefined || String(value).trim() === '' ? fallback : String(value).trim();
  let u;
  try { u = new URL(raw); } catch { throw new Error('TT_UI_URL must be a localhost URL (e.g. http://localhost:5173) — refusing to run'); }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!['http:', 'https:'].includes(u.protocol) || !['localhost', '127.0.0.1', '::1'].includes(host) || u.username || u.password)
    throw new Error('TT_UI_URL must be a localhost URL (e.g. http://localhost:5173) — refusing to run');
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

// --- fail-closed paper-only preflight (same rule as desktop/e2e/legacy.spec.ts) ---

const PAPER_KINDS = ['sim', 'simulator', 'demo', 'paper'];

/** True only when the account positively identifies as simulator/demo/paper and
 *  carries no explicit live marker. Unknown shape = not paper (fail closed). */
export function isPaperAccount(account) {
  if (!account || typeof account !== 'object') return false;
  if (account.live === true) return false;
  if (String(account.environment ?? '').toLowerCase() === 'live') return false;
  // platform (mt5/sim/...) and kind (live/demo/prop) are separate contract
  // fields: an explicit live/prop kind refuses even on a sim platform, and a
  // demo kind passes even on a real platform (MT5 demo). Review P2 2026-12-24.
  const kind = String(account.kind ?? account.type ?? '').toLowerCase();
  if (kind.includes('live') || kind.includes('prop')) return false;
  const platform = String(account.platform ?? '').toLowerCase();
  return PAPER_KINDS.some((k) => kind.includes(k) || platform.includes(k));
}

/** Validate a GET /accounts body; returns the account list or throws saying why.
 *  Never echoes account objects (ids/logins stay out of bench logs). */
export function assertPaperAccounts(body) {
  const accounts = Array.isArray(body) ? body : body?.accounts;
  if (!Array.isArray(accounts) || accounts.length === 0)
    throw new Error('paper preflight: engine reported no accounts — cannot confirm non-live, refusing to run');
  for (const a of accounts) {
    if (!isPaperAccount(a)) {
      const kind = String(a?.platform ?? a?.kind ?? a?.type ?? 'unknown');
      throw new Error(`paper preflight: non-paper account on this engine (kind "${kind}") — benches run on Paper/demo only, refusing to run`);
    }
  }
  return accounts;
}

/** Ask the engine for its accounts and refuse unless every one is paper/demo.
 *  Any transport/HTTP/parse failure is a refusal, never a pass. */
export async function preflightPaperEngine({ port, token, fetchImpl = fetch, timeoutMs = 10_000 }) {
  let res;
  try {
    res = await fetchImpl(`http://127.0.0.1:${port}/accounts`, {
      headers: { 'X-TT-Token': token },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`paper preflight: cannot reach engine on 127.0.0.1:${port} (${e.message}) — cannot confirm non-live, refusing to run`);
  }
  if (!res.ok)
    throw new Error(`paper preflight: GET /accounts answered HTTP ${res.status} — cannot confirm non-live, refusing to run`);
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error('paper preflight: GET /accounts did not answer JSON — cannot confirm non-live, refusing to run');
  }
  return assertPaperAccounts(body);
}

// --- soak helpers (bench_soak.mjs) ---

const round2 = (x) => Math.round(x * 100) / 100;

/** Parse a duration like "500ms", "30s", "15m", "8h" (bare number = seconds).
 *  Anything else is a loud error — a typo must never become an 8-hour no-op
 *  or an instant "pass". Returns whole milliseconds > 0. */
export function parseDurationMs(value, name = 'duration') {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(value ?? '').trim().toLowerCase());
  if (!m) throw new Error(`${name} must be a duration like 30s, 15m or 8h, got "${String(value)}"`);
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? 's'];
  const ms = Math.round(Number(m[1]) * mult);
  if (!(ms > 0)) throw new Error(`${name} must be a duration like 30s, 15m or 8h, got "${String(value)}"`);
  return ms;
}

/** bench_soak config from CLI args over env over defaults (8h soak, sample
 *  every 60s, synthetic tick every 250ms, 2000 seed bars). Unknown flags and
 *  positionals are refused (values are never echoed — an arg could be a token
 *  pasted by mistake). sampleEveryMs is clamped to the duration so a short
 *  smoke run (--duration 30s) still samples instead of erroring. */
export function parseSoakArgs(argv = [], env = {}) {
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const raw = {
    duration: env.SOAK_DURATION, sampleEvery: env.SAMPLE_EVERY,
    tickMs: env.TICK_MS, bars: env.BARS, out: env.SOAK_OUT,
  };
  const flags = { '--duration': 'duration', '--sample-every': 'sampleEvery', '--tick-ms': 'tickMs', '--bars': 'bars', '--out': 'out' };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (!(flag in flags)) throw new Error(`unknown argument "${flag.startsWith('--') ? flag : '(positional)'}" — try --help`);
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || String(value).trim() === '') throw new Error(`${flag} needs a value — try --help`);
    raw[flags[flag]] = value;
  }
  const durationMs = parseDurationMs(raw.duration ?? '8h', '--duration');
  if (durationMs < 5000 || durationMs > 24 * 3_600_000)
    throw new Error('--duration must be between 5s and 24h');
  const sampleEveryMs = Math.min(
    parseDurationMs(raw.sampleEvery ?? '60s', '--sample-every'), durationMs);
  if (sampleEveryMs < 1000) throw new Error('--sample-every must be at least 1s');
  const tickMs = envInt('--tick-ms', raw.tickMs, 250, { min: 16, max: 5000 });
  const bars = envInt('--bars', raw.bars, 2000, { min: 100, max: 20000 }); // capped: synthetic bars live in-page
  return {
    help: false, durationMs, sampleEveryMs, tickMs, bars,
    out: raw.out === undefined || String(raw.out).trim() === '' ? null : String(raw.out),
  };
}

/** Least-squares line through [{x, y}] -> { n, slope, intercept, r2 }.
 *  Fewer than 2 points or zero x-variance -> slope/intercept/r2 null (an
 *  early-stopped soak still reports, it just cannot claim a slope). */
export function linearSlope(points) {
  if (!Array.isArray(points)) throw new Error('bench stats: slope points must be an array');
  for (const p of points)
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y))
      throw new Error('bench stats: slope point is non-finite');
  const n = points.length;
  if (n < 2) return { n, slope: null, intercept: null, r2: null };
  const mx = points.reduce((a, p) => a + p.x, 0) / n;
  const my = points.reduce((a, p) => a + p.y, 0) / n;
  let sxx = 0, sxy = 0, syy = 0;
  for (const p of points) {
    sxx += (p.x - mx) ** 2; sxy += (p.x - mx) * (p.y - my); syy += (p.y - my) ** 2;
  }
  if (sxx === 0) return { n, slope: null, intercept: null, r2: null };
  const slope = sxy / sxx;
  return {
    n, slope, intercept: my - slope * mx,
    r2: syy === 0 ? 1 : (sxy ** 2) / (sxx * syy),
  };
}

/** Summarise soak samples [{ elapsedMs, heapMb, fps, tickPaintP95Ms, ticks,
 *  hidden }] (heap/fps/paint may be null when the browser cannot report them).
 *  Heap slope is MB/hour by least squares over the whole run; suspected_leak
 *  is a heuristic flag only (>10 MB/h and >50 MB growth) — GC sawtooth and
 *  warm-up growth can fake a slope, so it is never a verdict by itself. */
export function summarizeSoak(samples) {
  if (!Array.isArray(samples)) throw new Error('bench stats: soak samples must be an array');
  for (const s of samples)
    if (!s || !Number.isFinite(s.elapsedMs) || s.elapsedMs < 0)
      throw new Error('bench stats: soak sample has no finite elapsedMs');
  const finite = (key) => samples.map((s) => s[key]).filter((v) => Number.isFinite(v));
  const heapPts = samples
    .filter((s) => Number.isFinite(s.heapMb))
    .map((s) => ({ x: s.elapsedMs / 3_600_000, y: s.heapMb }));
  const fit = linearSlope(heapPts);
  const heapVals = heapPts.map((p) => p.y);
  const growthMb = heapVals.length >= 2 ? round1(heapVals[heapVals.length - 1] - heapVals[0]) : null;
  const slopeMbPerHour = fit.slope === null ? null : round2(fit.slope);
  const fpsVals = finite('fps');
  const paintVals = finite('tickPaintP95Ms');
  const tickVals = finite('ticks');
  return {
    samples: samples.length,
    elapsed_ms: samples.length ? Math.round(samples[samples.length - 1].elapsedMs) : 0,
    ticks_total: tickVals.length ? Math.max(...tickVals) : 0,
    hidden_samples: samples.filter((s) => s.hidden === true).length,
    heap_mb: heapVals.length ? {
      first: round1(heapVals[0]), last: round1(heapVals[heapVals.length - 1]),
      min: round1(Math.min(...heapVals)), max: round1(Math.max(...heapVals)),
      growth_mb: growthMb, slope_mb_per_hour: slopeMbPerHour,
      slope_r2: fit.r2 === null ? null : round2(fit.r2),
    } : null,
    suspected_leak: slopeMbPerHour !== null && slopeMbPerHour > 10 && growthMb !== null && growthMb > 50,
    leak_note: 'heuristic only: slope >10 MB/h and growth >50 MB; GC sawtooth/warm-up can fake a slope — inspect the sample series before calling it a leak',
    fps: fpsVals.length ? summarize(fpsVals) : null,
    tick_paint_p95_ms: paintVals.length ? summarize(paintVals) : null,
  };
}
