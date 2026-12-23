import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dataUrlToBlob, dragRect, scaleRect, shotFilename } from '../src/lib/screenshot.ts';

test('dragRect normalizes any direction and clamps to bounds', () => {
  assert.deepEqual(dragRect(100, 80, 20, 10, 200, 150), { x: 20, y: 10, w: 80, h: 70 });
  assert.deepEqual(dragRect(-5, -5, 500, 500, 200, 150), { x: 0, y: 0, w: 200, h: 150 });
  assert.equal(dragRect(10, 10, 14, 40, 200, 150), null); // too narrow
});

test('scaleRect maps CSS pixels to canvas pixels (retina)', () => {
  assert.deepEqual(scaleRect({ x: 10, y: 20, w: 100, h: 50 }, 400, 300, 800, 600),
    { x: 20, y: 40, w: 200, h: 100 });
});

test('shotFilename is symbol-timeframe-stamp.png', () => {
  const name = shotFilename('XAUUSD', '15', new Date(2026, 11, 22, 23, 48, 5));
  assert.equal(name, 'XAUUSD-15-20261222-234805.png');
  assert.match(shotFilename('EUR/USD', ''), /^EURUSD-chart-\d{8}-\d{6}\.png$/);
});

test('dataUrlToBlob decodes base64 png, rejects junk', async () => {
  const blob = dataUrlToBlob('data:image/png;base64,aGk=');
  assert.equal(blob?.type, 'image/png');
  assert.equal(await blob!.text(), 'hi');
  assert.equal(dataUrlToBlob('not-a-url'), null);
});
