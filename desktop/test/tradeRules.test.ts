// Safety rules of the trading panels: one-click blocking and per-window arming, partial close
// parsing, bulk close counts, pip maths, order-form level freshness and the workspace filter.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ONECLICK_OFF, bulkSummary, bulkTargets, entryMovedMeaningfully, freshOneClickState, guessPipSize, isSafetyKey,
  levelsInputKey, levelsNeedEntry, mergeRemoteOneClick, oneClickBlocked, parseDecimal, parseOneClickStored,
  parsePartialVolume, pipsMoved, realMoneyConfirmed, realMoneyWord, serializeOneClick, workspaceExportEntries,
  workspaceImportEntries, workspaceKeyAllowed, type OneClickCfg,
} from '../src/panels/tradeRules.ts';

const armed = (p: Partial<OneClickCfg> = {}): OneClickCfg => ({ ...ONECLICK_OFF, on: true, lots: 0.1, ...p });

test('parseDecimal accepts comma or dot decimals and nothing else', () => {
  assert.equal(parseDecimal('0,5'), 0.5);
  assert.equal(parseDecimal(' 0.01 '), 0.01);
  assert.equal(parseDecimal('.5'), 0.5);
  assert.equal(parseDecimal('2.'), 2);
  assert.equal(parseDecimal('0.'), 0);
  for (const bad of ['', ' ', 'abc', '-1', '1e3', '1.2.3', '1,2,3', 'NaN', 'Infinity', '0x10']) assert.equal(parseDecimal(bad), null, bad);
});

test('partial close: comma works, must be strictly between 0 and the position volume', () => {
  assert.deepEqual(parsePartialVolume('0,5', 1), { ok: true, volume: 0.5 });
  assert.deepEqual(parsePartialVolume('0.25', 1), { ok: true, volume: 0.25 });
  for (const [t, v] of [['', 1], ['abc', 1], ['0', 1], ['0,0', 1], ['1', 1], ['1.5', 1], ['0.01', 0.01], ['-0.5', 1]] as const) {
    const r = parsePartialVolume(t, v);
    assert.equal(r.ok, false, `${t} of ${v}`);
  }
  // a bad entry never turns into "close everything": there is no volume to send
  const r = parsePartialVolume('0,5x', 1);
  assert.equal(r.ok, false);
  assert.equal((r as any).volume, undefined);
});

test('one-click is blocked when off, when the account is not loaded and without lots', () => {
  assert.equal(oneClickBlocked(ONECLICK_OFF, 'demo'), 'one-click trading is off');
  assert.equal(oneClickBlocked(armed(), undefined), 'account not loaded');
  assert.equal(oneClickBlocked(armed(), null), 'account not loaded');
  assert.equal(oneClickBlocked(armed(), 'weird'), 'account not loaded');
  assert.equal(oneClickBlocked(armed({ lots: 0 }), 'demo'), 'set the lots');
  assert.equal(oneClickBlocked(armed({ lots: NaN }), 'demo'), 'set the lots');
  assert.equal(oneClickBlocked(armed(), 'demo'), null);
  assert.equal(oneClickBlocked(armed({ lots: 50 }), 'demo'), null, 'no cap on demo');
});

test('live and prop accounts need the extra switch and respect the lot cap', () => {
  for (const kind of ['live', 'prop']) {
    assert.match(oneClickBlocked(armed(), kind)!, /not allowed/);
    assert.equal(oneClickBlocked(armed({ allowLive: true }), kind), null);
    assert.equal(oneClickBlocked(armed({ allowLive: true, lots: 1 }), kind), null, 'at the default cap of 1.0');
    assert.match(oneClickBlocked(armed({ allowLive: true, lots: 1.01 }), kind)!, /above the one-click cap of 1/);
    assert.equal(oneClickBlocked(armed({ allowLive: true, lots: 2, maxLots: 2 }), kind), null);
    assert.match(oneClickBlocked(armed({ allowLive: true, maxLots: 0 }), kind)!, /lot cap/);
  }
  assert.equal(realMoneyWord('live'), 'LIVE');
  assert.equal(realMoneyWord('prop'), 'PROP');
  assert.ok(realMoneyConfirmed(' live ', 'live'));
  assert.ok(!realMoneyConfirmed('yes', 'live'));
  assert.ok(!realMoneyConfirmed('LIVE', 'prop'));
});

test('stored one-click records never arm a window', () => {
  const crafted = JSON.stringify({ on: true, allowLive: true, lots: 5, maxLots: 99, slPips: 10 });
  const st = freshOneClickState(crafted);
  assert.equal(st.cfg.on, false);
  assert.equal(st.cfg.allowLive, false);
  assert.equal(st.cfg.lots, 5);
  assert.equal(st.cfg.maxLots, 99);
  const back = JSON.parse(serializeOneClick(parseOneClickStored(crafted)));
  assert.equal('on' in back, false);
  assert.equal('allowLive' in back, false);
  // garbage falls back to safe defaults
  assert.deepEqual(freshOneClickState('not json').cfg, ONECLICK_OFF);
  assert.deepEqual(freshOneClickState(JSON.stringify({ lots: -1, maxLots: 'x' })).cfg, ONECLICK_OFF);
});

test('another window can disarm this one but never arm it', () => {
  const base = { ...freshOneClickState(null), offAt: 100, liveOffAt: 100 };
  const on = { ...base, cfg: { ...base.cfg, on: true, allowLive: true } };
  // other window only changed lots: we stay armed and take the lots
  const lots = mergeRemoteOneClick(on, JSON.stringify({ lots: 0.3, offAt: 100, liveOffAt: 100 }));
  assert.equal(lots.cfg.on, true); assert.equal(lots.cfg.allowLive, true); assert.equal(lots.cfg.lots, 0.3);
  // other window switched the live switch off
  const live = mergeRemoteOneClick(on, JSON.stringify({ offAt: 100, liveOffAt: 200 }));
  assert.equal(live.cfg.on, true); assert.equal(live.cfg.allowLive, false);
  // other window switched one-click off
  const off = mergeRemoteOneClick(on, JSON.stringify({ offAt: 200, liveOffAt: 100 }));
  assert.equal(off.cfg.on, false); assert.equal(off.cfg.allowLive, false);
  // key removed / storage cleared
  assert.equal(mergeRemoteOneClick(on, null).cfg.on, false);
  // a disarmed window is never armed by a record that says on
  const still = mergeRemoteOneClick(base, JSON.stringify({ on: true, allowLive: true, offAt: 0, liveOffAt: 0 }));
  assert.equal(still.cfg.on, false); assert.equal(still.cfg.allowLive, false);
});

test('bulk close counts match the engine: pendings only for all and pendings', () => {
  const pos = [
    { side: 'buy', profit: 5, symbol: 'EURUSD' }, { side: 'sell', profit: -2, symbol: 'EURUSD' },
    { side: 'buy', profit: -1, symbol: 'XAUUSD' },
  ];
  assert.deepEqual(bulkTargets('all', pos, 2, 'EURUSD'), { positions: 3, pendings: 2 });
  assert.deepEqual(bulkTargets('buys', pos, 2, 'EURUSD'), { positions: 2, pendings: 0 });
  assert.deepEqual(bulkTargets('sells', pos, 2, 'EURUSD'), { positions: 1, pendings: 0 });
  assert.deepEqual(bulkTargets('symbol', pos, 2, 'EURUSD'), { positions: 2, pendings: 0 });
  assert.deepEqual(bulkTargets('profitable', pos, 2, 'EURUSD'), { positions: 1, pendings: 0 });
  assert.deepEqual(bulkTargets('losing', pos, 2, 'EURUSD'), { positions: 2, pendings: 0 });
  assert.deepEqual(bulkTargets('pendings', pos, 2, 'EURUSD'), { positions: 0, pendings: 2 });
  assert.equal(bulkSummary({ positions: 1, pendings: 2 }), '1 position and 2 pending orders');
  assert.equal(bulkSummary({ positions: 3, pendings: 0 }), '3 positions');
});

test('pip maths: guessed pip size and signed pips', () => {
  assert.ok(Math.abs(guessPipSize('EURUSD', 1.08123) - 0.0001) < 1e-12);
  assert.ok(Math.abs(guessPipSize('USDJPY', 151.123) - 0.01) < 1e-12);
  assert.ok(Math.abs(guessPipSize('XAUUSD', 2350.12) - 0.1) < 1e-12);
  assert.ok(Math.abs(pipsMoved('buy', 1.1, 1.101, 0.0001) - 10) < 1e-9);
  assert.ok(Math.abs(pipsMoved('sell', 1.1, 1.101, 0.0001) + 10) < 1e-9);
  // a price that prints with fewer digits (1.1 instead of 1.10000) is exactly why the engine's pip_size is used
  assert.ok(Math.abs(guessPipSize('EURUSD', 1.1) - 0.0001) > 1e-6);
});

test('order form: converted levels are keyed by every input they depend on', () => {
  const base = { account: 'a', symbol: 'EURUSD', sl: '50', slUnit: 'pips' as const, tp: '2', tpUnit: 'r' as const, side: 'buy', lots: '0.1', entryKey: 'mkt#1' };
  const k = levelsInputKey(base);
  for (const [f, v] of [['sl', '40'], ['slUnit', 'price'], ['tp', '3'], ['tpUnit', 'pips'], ['side', 'sell'], ['lots', '0.2'], ['entryKey', 'mkt#2'], ['symbol', 'GBPUSD'], ['account', 'b']] as const) {
    assert.notEqual(levelsInputKey({ ...base, [f]: v } as any), k, f);
  }
  assert.equal(levelsInputKey({ ...base }), k);
  assert.equal(levelsNeedEntry('1.1', 'price', '', 'pips'), false);
  assert.equal(levelsNeedEntry('50', 'pips', '', 'price'), true);
  assert.equal(levelsNeedEntry('1.1', 'price', '2', 'r'), true);
});

test('order form: a market entry re-converts only on a meaningful move', () => {
  const pip = 0.0001;
  assert.equal(entryMovedMeaningfully(1.1, 1.10005, pip, null), false, 'half a pip');
  assert.equal(entryMovedMeaningfully(1.1, 1.1001, pip, null), true, 'one pip');
  // 50 pip stop: threshold is 5% of it = 2.5 pips
  assert.equal(entryMovedMeaningfully(1.1, 1.1002, pip, 1.095), false);
  assert.equal(entryMovedMeaningfully(1.1, 1.10026, pip, 1.095), true);
  assert.equal(entryMovedMeaningfully(1.1, 1.0997, pip, 1.095), true, 'either direction');
  // no pip known yet: still a small, non-zero threshold
  assert.equal(entryMovedMeaningfully(1.1, 1.1, 0, null), false);
});

test('workspace export and import never carry secrets or safety switches', () => {
  const store: [string, string][] = [
    ['tt.layout.chart', '{}'], ['tt.theme', 'light'], ['vela.chart.1', '{}'], ['tt.oneclick.acc1', '{"on":true,"allowLive":true}'],
    ['tt.ai.apikey', 'x'], ['tt.notices', '[]'], ['tt.focusWindow', '1'], ['other', '1'], ['tt.remote.token', 't'], ['tt.allowLive', 'true'],
  ];
  assert.deepEqual(Object.keys(workspaceExportEntries(store)).sort(), ['tt.layout.chart', 'tt.theme', 'vela.chart.1']);
  const crafted = { 'tt.layout.chart': '{}', 'tt.oneclick.live-1': '{"on":true,"allowLive":true,"lots":50}', 'tt.ONECLICK.x': '{}', 'tt.theme': 7, 'tt.kill': 'off', 'tt.password': 'p' };
  assert.deepEqual(workspaceImportEntries(crafted), [['tt.layout.chart', '{}']]);
  assert.deepEqual(workspaceImportEntries(null), []);
  assert.deepEqual(workspaceImportEntries(['tt.x']), []);
  assert.ok(isSafetyKey('tt.oneclick.a'));
  assert.ok(!isSafetyKey('tt.alarms'), 'no false positive on words that merely contain "arm"');
  assert.ok(workspaceKeyAllowed('tt.alerts.sound'));
});
