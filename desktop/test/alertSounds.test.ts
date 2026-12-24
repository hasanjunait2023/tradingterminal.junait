import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ALERT_SOUNDS, SOUND_CATEGORIES, isSoundId, soundById } from '../src/lib/alertSounds.ts';

test('reserve library: many sounds, every category filled, unique ids', () => {
  assert.ok(ALERT_SOUNDS.length >= 24, `${ALERT_SOUNDS.length} sounds`);
  assert.equal(new Set(ALERT_SOUNDS.map((s) => s.id)).size, ALERT_SOUNDS.length);
  for (const cat of SOUND_CATEGORIES) assert.ok(ALERT_SOUNDS.some((s) => s.category === cat), cat);
  for (const must of ['ord-failed', 'ord-filled', 'imp-boss-alert', 'al-classic']) assert.ok(isSoundId(must), must);
  for (const s of ALERT_SOUNDS) { assert.ok(s.notes.length >= 1); for (const nt of s.notes) assert.ok(nt.f > 50 && nt.f < 5000 && nt.dur > 0); }
});
test('unknown sound falls back to classic; empty means Boss default', () => {
  assert.equal(soundById('nope').id, 'al-classic');
  assert.equal(soundById('').id, 'al-classic');
  assert.equal(isSoundId(''), true); assert.equal(isSoundId('bad id!'), false);
});
test('generated tones only, off by default, per-alert choice wired', () => {
  const lib = readFileSync(new URL('../src/lib/alertSounds.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(lib, /\.mp3|\.wav|new Audio\(/);
  const store = readFileSync(new URL('../src/lib/store.ts', import.meta.url), 'utf8');
  assert.match(store, /get alerts\(\) \{ return localStorage\.getItem\('tt\.sound\.alerts'\) === '1'; \}/);
  assert.match(store, /get closes\(\) \{ return localStorage\.getItem\('tt\.sound\.closes'\) === '1'; \}/);
  assert.match(store, /beep\(e\.sound \|\| soundPrefs\.defaultId\)/);
  const alerts = readFileSync(new URL('../src/panels/Alerts.tsx', import.meta.url), 'utf8');
  assert.match(alerts, /Sound library/); assert.match(alerts, /aria-label="Alert sound"/);
  assert.doesNotMatch(alerts, /sounds\.set\(/);
});
