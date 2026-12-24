// Pure helpers shared by the tests-ui benches (bench_chart.mjs,
// bench_startup_tick.mjs): sample statistics, env parsing and the fail-closed
// paper-only preflight. No browser, no I/O except the injected fetch in
// preflightPaperEngine — unit-tested in desktop/test/benchStats.test.ts.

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
