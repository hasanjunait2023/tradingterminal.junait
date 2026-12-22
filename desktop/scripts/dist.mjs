// Installed build (audit F5/A-5): UI build -> bundle engine -> electron-builder.
//
//   npm run dist            NSIS installer + win-unpacked, engine bundled, no repo needed
//   npm run dist:portable   single portable exe (same bundle; extracts to Temp, slower)
//
// The app version is stamped from git: <package.json version>-<commit short>,
// and build-info.json (same commit) ships in resources/ + resources/engine/.
// Extra args pass to bundle-engine.mjs (e.g. --python-zip, --strict-clean).
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleEngine } from './bundle-engine.mjs';

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const win = process.platform === 'win32';

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: desktopDir, stdio: 'inherit', shell: win });
  if (r.error) throw new Error(`${cmd} failed to start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.status}`);
}

const argv = process.argv.slice(2);
const portable = argv.includes('--portable');
const bundleArgs = argv.filter((a) => a !== '--portable');

run(win ? 'npm.cmd' : 'npm', ['run', 'build']);
const { stamp } = await bundleEngine([...bundleArgs, '--require-dist']);

const builder = join(desktopDir, 'node_modules', '.bin', win ? 'electron-builder.cmd' : 'electron-builder');
if (!existsSync(builder)) throw new Error('electron-builder not installed: run `npm ci` in desktop/ first');
const targets = portable ? ['portable'] : ['nsis', 'dir'];
run(builder, ['--win', ...targets, `-c.extraMetadata.version=${stamp.stamped_version}`]);

const info = JSON.parse(readFileSync(join(desktopDir, 'build', 'engine-bundle', 'build-info.json'), 'utf8'));
console.log(`\ndist done: Trading Terminal ${info.stamped_version} (commit ${info.commit_short}${info.dirty ? ', DIRTY tree' : ''})`);
console.log(portable
  ? 'portable exe in desktop/release/ (self-contained, but extracts to Temp each launch)'
  : 'installer + win-unpacked in desktop/release/ — install, then the repo folder is not needed to run');
