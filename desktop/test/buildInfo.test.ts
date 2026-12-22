// Build stamp in the status bar (audit F5/A-5) + the engine bundler's pure helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLabel, staleWarning } from '../src/lib/buildInfo.ts';
// @ts-ignore - plain .mjs build script, exercised directly
import { embedPth, isBundleExcluded, stampedVersion } from '../scripts/bundle-engine.mjs';

const COMMIT = 'a'.repeat(40);

test('buildLabel shows version, short commit and build date', () => {
  const label = buildLabel({
    version: '0.1.0', commit: COMMIT, commit_short: COMMIT.slice(0, 12),
    built_at: '2026-12-22T18:00:00+06:00', dirty: false, stale: false,
  });
  assert.match(label, /0\.1\.0/);
  assert.match(label, new RegExp(COMMIT.slice(0, 12)));
  assert.match(label, /2026-12-22/);
});

test('buildLabel marks a dirty tree and an unknown build honestly', () => {
  assert.match(buildLabel({ commit: COMMIT, commit_short: 'aaaaaaaaaaaa', dirty: true }), /dirty/);
  assert.match(buildLabel(null), /unknown/i);
  assert.match(buildLabel({ commit: null }), /unknown/i);
});

test('staleWarning only fires when staleness is known', () => {
  assert.equal(staleWarning({ commit: COMMIT, stale: false }), null);
  assert.equal(staleWarning({ commit: COMMIT, stale: null }), null);
  assert.equal(staleWarning(null), null);
  const w = staleWarning({
    commit: COMMIT, commit_short: COMMIT.slice(0, 12), stale: true,
    relation: 'older', repo_head_short: 'b'.repeat(12),
  });
  assert.match(w ?? '', /older/);
  assert.match(w ?? '', /bbbbbbbbbbbb/);
});

test('embeddable python ._pth points at the bundled engine and site-packages', () => {
  const pth = embedPth('3.12');
  assert.match(pth, /python312\.zip/);
  assert.match(pth, /\.\.\\\.\./); // engine/ (holds tt_engine), relative to .venv/Scripts
  assert.match(pth, /Lib\\site-packages/);
  assert.match(pth, /import site/);
});

test('bundle excludes caches and bytecode but keeps skill markdown', () => {
  assert.equal(isBundleExcluded('tt_engine/__pycache__/x.pyc'), true);
  assert.equal(isBundleExcluded('tt_engine/server.pyc'), true);
  assert.equal(isBundleExcluded('tt_engine/ai/skills/risk-check.md'), false);
  assert.equal(isBundleExcluded('tt_engine/server.py'), false);
});

test('stampedVersion is valid semver carrying the commit', () => {
  assert.equal(stampedVersion('0.1.0', COMMIT), `0.1.0-${COMMIT.slice(0, 12)}`);
  assert.equal(stampedVersion('0.1.0', null), '0.1.0');
});
