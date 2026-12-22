// Bundle the Python engine into the installed app (audit F5/A-5).
//
// The old packaged exe baked the repo path into resources/engine-path.txt and ran
// the repo's engine/.venv: move/rename/clean the repo and the "installed"
// terminal broke or silently ran stale code. This script stages a self-contained
// engine under desktop/build/engine-bundle/ for electron-builder extraResources:
//
//   engine-bundle/
//     build-info.json            git stamp (commit, branch, dirty, built_at)
//     engine/
//       tt_engine/               engine source (+ ai/skills/*.md)
//       requirements.txt
//       build-info.json          same stamp, where the engine reads it
//       .venv/Scripts/python.exe embeddable CPython (python.org zip) + DLLs + stdlib zip
//       .venv/Lib/site-packages/ wheels from engine/requirements.txt (incl. MetaTrader5)
//     desktop/dist/              UI copy for the remote gateway's static files
//
// The runtime sits at engine/.venv/Scripts/python.exe because that is where
// electron/main.cjs already looks (supervisor stream owns main.cjs); it is NOT a
// venv and has no reference to the build machine's Python or repo. The ._pth
// file beside python.exe puts engine/ and site-packages on sys.path.
//
// Usage: node scripts/bundle-engine.mjs [--python-zip PATH] [--skip-python]
//        [--skip-deps] [--strict-clean] [--require-dist] [--out DIR]
// Env: TT_EMBED_PYTHON_VERSION, TT_EMBED_PYTHON_SHA256, TT_BUILD_PYTHON.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PINNED_PYTHON = process.env.TT_EMBED_PYTHON_VERSION || '3.12.8';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(here, '..');
const repoRoot = resolve(desktopDir, '..');

/** sys.path for the embeddable runtime, relative to engine/.venv/Scripts/. */
export function embedPth(pyMinor = '3.12') {
  const tag = pyMinor.replace('.', '');
  return [
    `python${tag}.zip`,
    '.',
    '..\\Lib\\site-packages',
    '..\\..', // engine/ itself, so `python -m tt_engine` works with any cwd
    'import site',
    '',
  ].join('\r\n');
}

export function isBundleExcluded(rel) {
  const p = rel.split(sep).join('/');
  return p.includes('__pycache__/') || p.endsWith('.pyc') || p.endsWith('.pyo');
}

/** electron-builder version carrying the commit: 0.1.0-<short> (valid semver). */
export function stampedVersion(version, commit) {
  return commit ? `${version}-${String(commit).slice(0, 12)}` : version;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', ...opts });
  if (r.error) throw new Error(`${cmd} failed to start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}`);
  return r;
}

function capture(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Host python for pip/zipfile: [cmd, prefixArgs]. Never the bundled one. */
function hostPython(explicit) {
  if (explicit) return [explicit, []];
  if (process.env.TT_BUILD_PYTHON) return [process.env.TT_BUILD_PYTHON, []];
  if (process.platform === 'win32') return ['py', ['-3.12']];
  return ['python3', []];
}

function gitStamp() {
  const commit = capture('git', ['rev-parse', 'HEAD'], repoRoot);
  const branch = capture('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], repoRoot);
  const dirty = capture('git', ['status', '--porcelain', '--untracked-files=no'], repoRoot);
  const pkg = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
  return {
    app: 'trading-terminal',
    version: pkg.version,
    stamped_version: stampedVersion(pkg.version, commit),
    commit,
    commit_short: commit ? commit.slice(0, 12) : null,
    branch,
    dirty: dirty === null ? null : dirty.length > 0,
    built_at: new Date().toISOString(),
    python: PINNED_PYTHON,
    engine: 'bundled-embeddable',
  };
}

async function obtainEmbedZip(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`--python-zip not found: ${explicit}`);
    return resolve(explicit);
  }
  // cached under desktop/build/.cache so rebuilds do not re-download
  const name = `python-${PINNED_PYTHON}-embed-amd64.zip`;
  const dest = join(desktopDir, 'build', '.cache', name);
  if (existsSync(dest)) { console.log(`embeddable Python: cached ${dest}`); return dest; }
  const url = `https://www.python.org/ftp/python/${PINNED_PYTHON}/${name}`;
  console.log(`downloading embeddable Python: ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status}): ${url} — pass --python-zip instead`);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
  return dest;
}

function verifySha256(file) {
  const want = process.env.TT_EMBED_PYTHON_SHA256;
  if (!want) {
    console.warn('WARN: TT_EMBED_PYTHON_SHA256 not set; embeddable Python zip is not checksum-verified');
    return;
  }
  const got = createHash('sha256').update(readFileSync(file)).digest('hex');
  if (got.toLowerCase() !== want.toLowerCase()) throw new Error(`embeddable Python SHA256 mismatch: ${got}`);
  console.log('embeddable Python SHA256 verified');
}

export async function bundleEngine(argv = []) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const has = (name) => argv.includes(name);
  const out = resolve(arg('--out') || join(desktopDir, 'build', 'engine-bundle'));
  if (!out.startsWith(join(desktopDir, 'build') + sep)) {
    throw new Error(`--out must stay under desktop/build (refusing to clean ${out})`);
  }
  const stamp = gitStamp();
  if (!stamp.commit) throw new Error('git HEAD unknown: build from a git checkout so the stamp is real');
  if (stamp.dirty) {
    const msg = 'working tree is DIRTY: the stamp will say so and the app will show it';
    if (has('--strict-clean')) throw new Error(`${msg} (--strict-clean)`);
    console.warn(`WARN: ${msg}`);
  }

  rmSync(out, { recursive: true, force: true });
  const engineOut = join(out, 'engine');
  mkdirSync(engineOut, { recursive: true });

  // engine source (tests/venv/data stay behind)
  cpSync(join(repoRoot, 'engine', 'tt_engine'), join(engineOut, 'tt_engine'), {
    recursive: true,
    filter: (src) => !isBundleExcluded(src.slice(join(repoRoot, 'engine').length + 1)),
  });
  cpSync(join(repoRoot, 'engine', 'requirements.txt'), join(engineOut, 'requirements.txt'));
  writeFileSync(join(engineOut, 'build-info.json'), JSON.stringify(stamp, null, 1) + '\n');
  writeFileSync(join(out, 'build-info.json'), JSON.stringify(stamp, null, 1) + '\n');
  writeFileSync(join(out, 'README-BUNDLE.txt'),
    'Self-contained engine bundle (docs/PACKAGING.md). engine/.venv is the embeddable\n'
    + 'CPython runtime placed where electron/main.cjs looks for python.exe; it is not a\n'
    + 'venv and does not reference the repo or the build machine. Do not edit by hand:\n'
    + 'rebuild with `npm run dist`.\n');

  // UI copy for the remote gateway (engine serves parents[2]/desktop/dist)
  const distSrc = join(desktopDir, 'dist');
  mkdirSync(join(out, 'desktop'), { recursive: true });
  if (existsSync(join(distSrc, 'index.html'))) {
    cpSync(distSrc, join(out, 'desktop', 'dist'), { recursive: true });
  } else if (has('--require-dist')) {
    throw new Error('desktop/dist missing: run `npm run build` first (npm run dist does)');
  } else {
    console.warn('WARN: desktop/dist missing; remote gateway static files not bundled');
  }

  const [py, pyArgs] = hostPython(arg('--python'));
  const scriptsDir = join(engineOut, '.venv', 'Scripts');
  const sitePackages = join(engineOut, '.venv', 'Lib', 'site-packages');

  if (!has('--skip-python')) {
    const zip = await obtainEmbedZip(arg('--python-zip'));
    verifySha256(zip);
    mkdirSync(scriptsDir, { recursive: true });
    run(py, [...pyArgs, '-m', 'zipfile', '-e', zip, scriptsDir]);
    if (!existsSync(join(scriptsDir, 'python.exe'))) throw new Error('embeddable zip had no python.exe');
    const minor = PINNED_PYTHON.split('.').slice(0, 2).join('.');
    writeFileSync(join(scriptsDir, `python${minor.replace('.', '')}._pth`), embedPth(minor));
  }

  if (!has('--skip-deps')) {
    mkdirSync(sitePackages, { recursive: true });
    const cross = process.platform !== 'win32';
    let reqFile = join(engineOut, 'requirements.txt');
    const extra = [];
    if (cross) {
      // Staging on Linux/macOS for a Windows install: fetch win_amd64 cp312 wheels.
      // pip evaluates environment markers for the HOST, so uvicorn[standard] would
      // demand uvloop (no Windows wheel) and Windows-only deps would be skipped.
      // Expand [standard] to the deps that apply on win32 and name the rest.
      const req = readFileSync(reqFile, 'utf8')
        .replace(/^uvicorn\[standard\].*$/m, 'uvicorn>=0.30');
      reqFile = join(out, 'requirements-cross.txt');
      writeFileSync(reqFile, req);
      extra.push('httptools', 'watchfiles', 'python-dotenv', 'pyyaml',
        'MetaTrader5>=5.0.45', 'pywin32-ctypes', 'colorama');
    }
    const pipArgs = [...pyArgs, '-m', 'pip', 'install',
      '--cache-dir', join(desktopDir, 'build', '.cache', 'pip'), '--upgrade',
      '--target', sitePackages, '-r', reqFile, ...extra];
    if (cross) {
      pipArgs.push('--platform', 'win_amd64', '--python-version', '312',
        '--implementation', 'cp', '--abi', 'cp312', '--only-binary=:all:');
    }
    run(py, pipArgs);
    if (cross) rmSync(reqFile);
  }

  // verify the staged bundle is actually self-contained
  const required = [
    join(engineOut, 'tt_engine', '__main__.py'),
    join(engineOut, 'tt_engine', 'ai', 'skills'),
    join(engineOut, 'build-info.json'),
    ...(has('--skip-python') ? [] : [join(scriptsDir, 'python.exe')]),
    ...(has('--skip-deps') ? [] : [join(sitePackages, 'fastapi'), join(sitePackages, 'MetaTrader5')]),
  ];
  const missing = required.filter((p) => !existsSync(p));
  if (missing.length) throw new Error(`bundle incomplete, missing:\n  ${missing.join('\n  ')}`);

  let bytes = 0;
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name); if (e.isDirectory()) walk(p); else bytes += statSync(p).size; } };
  walk(out);
  console.log(`engine bundle: ${out} (${(bytes / 1048576).toFixed(1)} MB)`);
  console.log(`stamp: ${stamp.stamped_version} commit ${stamp.commit_short}${stamp.dirty ? ' DIRTY' : ''} built ${stamp.built_at}`);
  return { out, stamp };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  bundleEngine(process.argv.slice(2)).catch((e) => { console.error(`bundle-engine: ${e.message}`); process.exit(1); });
}
