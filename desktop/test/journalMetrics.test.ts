// Journal upgrade helpers: exit efficiency, tilt meter words and levels, missed-trade form checks,
// outcome labels, replay framing and symbol matching for auto screenshots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMissed, capturedLabel, exitEfficiency, localInputToMs, msToLocalInput, outcomeLabel, replayFrame, sameSymbol,
  tiltFill, tiltLevel, tiltText, tiltTone, type MissedForm,
} from '../src/panels/journalMetrics.ts';

test('exit efficiency matches the engine arithmetic', () => {
  assert.deepEqual(exitEfficiency({ mfe: 100, mae: 25, gross: 60, net: 58, initial_risk: 50 }), { captured: 0.6, left: 40, maeOfRisk: 0.5 });
  assert.equal(exitEfficiency({ mfe: 80, gross: -20 }).captured, -0.25);
  assert.equal(exitEfficiency({ mfe: 10, gross: 500 }).captured, 1);          // capped: bar granularity
  assert.equal(exitEfficiency({ mfe: 10, gross: -500 }).captured, -5);        // floored
  assert.equal(exitEfficiency({ mfe: 50, net: 25 }).captured, 0.5);           // net when gross is missing
  assert.deepEqual(exitEfficiency({ mfe: 0, gross: -5, mae: 5 }), { captured: null, left: null, maeOfRisk: null });
  assert.deepEqual(capturedLabel(0.62), { text: '62%', tone: 'good' });
  assert.equal(capturedLabel(0.3).tone, 'warn');
  assert.equal(capturedLabel(-0.2).tone, 'bad');
  assert.equal(capturedLabel(null).text, '—');
});

test('tilt levels, tones, text and fill', () => {
  assert.deepEqual([0, 24.9, 25, 49, 50, 74.9, 75, 100].map(tiltLevel), ['calm', 'calm', 'watch', 'watch', 'elevated', 'elevated', 'high', 'high']);
  assert.equal(tiltTone('calm'), 'good');
  assert.equal(tiltTone('high'), 'bad');
  assert.equal(tiltText({ level: 'calm', drivers: [] }), 'Trading looks calm.');
  const t = tiltText({ level: 'elevated', drivers: [
    { key: 'a', label: 'A', count: 2, points: 24, detail: '2 trades opened within 15 min of a losing close' },
    { key: 'b', label: 'B', count: 3, points: 16, detail: '3 losses in a row' },
  ] }, 1);
  assert.match(t, /^Pressure is building\./);
  assert.ok(t.includes('15 min') && !t.includes('losses in a row'));
  assert.deepEqual([0, 0.4, 1, 63.6, 140, NaN].map(tiltFill), [0, 4, 4, 64, 100, 0]);
});

const form = (p: Partial<MissedForm> = {}): MissedForm => ({ symbol: 'xauusd', side: 'buy', time: '2026-12-21T10:30', entry: '2650', sl: '2645',
  tp: '2665', playbook: ' London sweep ', reason: 'hesitated', notes: '', timeframe: '5', ...p });

test('missed-trade form builds the engine body and refuses wrong levels', () => {
  const r = buildMissed(form(), 'paper', Date.UTC(2027, 0, 1));
  assert.ok(r.ok);
  const b = r.ok ? r.body : {};
  assert.equal(b.symbol, 'XAUUSD');
  assert.equal(b.playbook, 'London sweep');
  assert.equal(b.time_ms, new Date(2026, 11, 21, 10, 30).getTime());
  assert.deepEqual([b.entry, b.sl, b.tp, b.notes], [2650, 2645, 2665, null]);
  const bad = (p: Partial<MissedForm>) => { const x = buildMissed(form(p), 'paper', Date.UTC(2027, 0, 1)); return x.ok ? '' : x.error; };
  assert.match(bad({ sl: '2655' }), /below the entry/);
  assert.match(bad({ side: 'sell', sl: '2655', tp: '2670' }), /profit side/);
  assert.match(bad({ entry: '', sl: '2645', tp: '2640' }), /other side of the stop/);
  assert.match(bad({ sl: '' }), /stop loss/);
  assert.match(bad({ sl: '-1' }), /positive/);
  assert.match(bad({ entry: '1e3' }), /positive/);
  assert.match(bad({ symbol: 'XAU USD' }), /symbol/);
  assert.match(bad({ time: '' }), /when you saw/);
  assert.match(bad({ time: '2030-01-01T00:00' }), /future/);
  assert.ok(buildMissed(form({ entry: '', tp: '' }), 'paper', Date.UTC(2027, 0, 1)).ok); // market entry, no target
  assert.equal(buildMissed(form({ entry: '2650,5', sl: '2645' }), 'p', Date.UTC(2027, 0, 1)).ok && 1, 1);
});

test('local datetime input round-trips', () => {
  const ms = new Date(2026, 4, 3, 7, 5).getTime();
  assert.equal(msToLocalInput(ms), '2026-05-03T07:05');
  assert.equal(localInputToMs('2026-05-03T07:05'), ms);
  assert.equal(localInputToMs('03/05/2026'), null);
});

test('outcome labels', () => {
  assert.deepEqual(outcomeLabel({ result: 'tp', r: 2.5, detail: '' }), { text: 'TP first · +2.50R', tone: 'good' });
  assert.equal(outcomeLabel({ result: 'sl', r: -1, detail: '', both_in_bar: true }).text, 'SL first · -1.00R *');
  assert.equal(outcomeLabel({ result: 'open', r: -0.4, detail: '' }).text, 'running · -0.40R');
  assert.equal(outcomeLabel({ result: 'not_triggered', r: 0, detail: '' }).text, 'entry never reached');
  assert.equal(outcomeLabel(null).text, 'not checked');
});

test('replay picks a timeframe that fits the trade and pads both sides', () => {
  const t0 = Date.UTC(2026, 11, 1, 8);
  const f = replayFrame({ open_ms: t0, close_ms: t0 + 45 * 60_000, side: 'buy', avg_entry: 1, avg_exit: 2 }, t0 + 86_400_000);
  assert.equal(f.timeframe, '1');
  assert.equal(f.from, t0 - 20 * 60_000);                       // 20 bars beat a quarter of 45 min
  const g = replayFrame({ open_ms: t0, close_ms: t0 + 3 * 86_400_000, side: 'sell', avg_entry: 1, avg_exit: 2 }, t0 + 10 * 86_400_000);
  assert.equal(g.timeframe, '60');
  assert.equal(g.from, t0 - 20 * 3_600_000);                    // 20 one-hour bars beat a quarter of 3 days
  const open = replayFrame({ open_ms: t0, close_ms: null, side: 'buy', avg_entry: 1, avg_exit: null }, t0 + 30 * 60_000);
  assert.ok(open.to <= t0 + 30 * 60_000 + 5 * 60_000);
});

test('symbol matching ignores prefixes and broker suffixes', () => {
  assert.ok(sameSymbol('XAUUSD', 'XAUUSDm'));
  assert.ok(sameSymbol('mt5:EURUSD', 'EURUSD'));
  assert.ok(sameSymbol('BTC/USD', 'BTCUSD'));
  assert.ok(!sameSymbol('XAUUSD', 'XAGUSD'));
  assert.ok(!sameSymbol('US30', 'US3000X'));
  assert.ok(!sameSymbol('', 'EURUSD'));
});

import { tradesToCsv } from '../src/panels/journalMetrics.ts';
test('tradesToCsv: header, quoting, setup/note carried, oldest first', () => {
  const csv = tradesToCsv([
    { account_id: 'a0', position_id: 2, symbol: 'XAUUSD', side: 'buy', status: 'closed', open_ms: 2000, close_ms: 3000, net: 10, setup: 'Breakout', notes: 'said "go", then waited' },
    { account_id: 'a0', position_id: 1, symbol: 'EURUSD', side: 'sell', status: 'closed', open_ms: 1000, close_ms: 1500, net: -5 },
  ]);
  const lines = csv.trim().split('\n');
  assert.match(lines[0], /^account,position_id,symbol/);
  assert.match(lines[1], /EURUSD/);
  assert.match(lines[2], /Breakout/);
  assert.match(lines[2], /"said ""go"", then waited"/);
});

test('tradesToCsv: formula-leading text cells are escaped, numbers stay numeric', () => {
  const csv = tradesToCsv([
    { symbol: 'XAUUSD', open_ms: 1000, net: -5, setup: '=HYPERLINK("http://x")', notes: '+cmd' },
    { symbol: 'EURUSD', open_ms: 2000, net: 3, setup: '-2+3', notes: '@SUM(1+1)' },
  ]);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/x""\)"/);
  assert.match(csv, /,'\+cmd/);
  assert.match(csv, /,'-2\+3,/);
  assert.match(csv, /,'@SUM\(1\+1\)/);
  assert.match(csv, /,-5,/); // negative net not escaped
});
