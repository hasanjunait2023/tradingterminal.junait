// Records where this repo's engine lives, so the packaged exe starts it with the repo's .venv.
// The exe is a personal build for this PC; rebuild it (npm run dist) if the repo moves.
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
const engine = resolve(fileURLToPath(new URL('../../engine', import.meta.url)));
if (!existsSync(resolve(engine, 'tt_engine'))) throw new Error(`engine not found at ${engine}`);
mkdirSync(fileURLToPath(new URL('../build/', import.meta.url)), { recursive: true });
writeFileSync(fileURLToPath(new URL('../build/engine-path.txt', import.meta.url)), engine);
console.log(`engine path: ${engine}`);
