// Supervisor reconnect integration (audit F1 repair): when the engine dies the
// dead socket schedules a 1s retry to the old port. If the supervisor restarts
// the engine and reconnectEngine() connects to the new port before that timer
// fires, the stale timer must not open a second live socket (every event would
// be delivered twice). A plain disconnect with no restart must still retry.
import { test } from 'node:test';
import assert from 'node:assert/strict';

class FakeWebSocket {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  url: string; readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  sent: string[] = [];
  constructor(url: string) { this.url = url; FakeWebSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = FakeWebSocket.CLOSED; }
  die() { this.readyState = FakeWebSocket.CLOSED; this.onclose?.({ code: 1006 }); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('stale retry timer after a supervisor restart opens no duplicate socket', async () => {
  (globalThis as any).WebSocket = FakeWebSocket;
  (globalThis as any).window = { tt: { engine: async () => ({ port: 1111, token: 't1' }) } };
  (globalThis as any).location = { search: '', protocol: 'http:', host: 'x', origin: 'http://x', href: '' };
  const { connectEngine, reconnectEngine, onEvent } = await import('../src/lib/api.ts');
  const events: string[] = [];
  onEvent((e) => events.push(e.type));

  await connectEngine();
  assert.equal(FakeWebSocket.instances.length, 1);
  const dead = FakeWebSocket.instances[0];
  assert.match(dead.url, /:1111\//);
  dead.readyState = FakeWebSocket.OPEN; dead.onopen?.();

  dead.die(); // engine died: 1s retry to the old port is now pending
  reconnectEngine({ port: 2222, token: 't2' }); // supervisor restarted it meanwhile
  assert.equal(FakeWebSocket.instances.length, 2);
  const live = FakeWebSocket.instances[1];
  assert.match(live.url, /:2222\//);
  live.readyState = FakeWebSocket.OPEN; live.onopen?.();

  await sleep(1200); // the stale timer fires inside this window
  assert.equal(FakeWebSocket.instances.length, 2, 'no second socket to the new engine');

  // events arrive exactly once, and only from the current socket
  dead.onmessage?.({ data: JSON.stringify({ type: 'tick' }) });
  live.onmessage?.({ data: JSON.stringify({ type: 'tick' }) });
  assert.deepEqual(events, ['engine_connected', 'engine_disconnected', 'engine_connected', 'tick']);

  // a plain disconnect (no supervisor restart) still retries after 1s
  live.die();
  await sleep(1200);
  assert.equal(FakeWebSocket.instances.length, 3);
  assert.match(FakeWebSocket.instances[2].url, /:2222\//);
});
