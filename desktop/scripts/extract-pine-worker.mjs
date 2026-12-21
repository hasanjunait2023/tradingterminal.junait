// Writes public/pine-worker.js from @luxalgo/vela-pinets' inlined worker source.
// Why: PineTS evaluates scripts with eval inside its worker. A Blob worker inherits
// the page CSP (no 'unsafe-eval'), so Pine scripts fail. A same-origin worker file
// gets its own (empty) CSP, which keeps eval confined to the worker.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
// The package exports no package.json, so find dist/ from its CommonJS entry.
const distDir = dirname(require.resolve('@luxalgo/vela-pinets'));
const src = readFileSync(join(distDir, 'index.js'), 'utf8');
const start = src.indexOf('var worker_default = ');
if (start < 0) throw new Error('vela-pinets: worker_default not found (package layout changed)');
const end = src.indexOf('\n', start);
const stmt = src.slice(start, end);
// Evaluate only the string literal, in an empty sandbox.
const code = vm.runInNewContext(stmt.replace(/^var worker_default = /, '').replace(/;\s*$/, ''), {});
if (typeof code !== 'string' || code.length < 1000) throw new Error('vela-pinets: worker source looks wrong');
const out = fileURLToPath(new URL('../public/', import.meta.url));
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'pine-worker.js'), code);
console.log(`pine-worker.js written (${(code.length / 1024).toFixed(0)} KB)`);
