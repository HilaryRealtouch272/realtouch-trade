import assert from 'node:assert/strict';
import test from 'node:test';
import {matches, signalEvents, validSubscription} from './events.mjs';

const time = '2026-12-30T10:00:00Z';
const row = {
  id: 'triggered-row', symbol: 'ETH/USDT', timeframe: 'Weekly', setupModel: 'RangeBoundaryRejection',
  entry: 1600, entryTimeUtc: time, tp1: 1500, tp1HitAtUtc: '2026-12-30T10:10:00Z',
  tp2: 1400, tp2HitAtUtc: '2026-12-30T10:20:00Z'
};
const pending = {...row, status: 'Watchlist', triggered: false, grade: 'B',
  sourceSetupId: 'pending-setup', detectedAtUtc: time, expiryUtc: '2026-12-31T00:00:00Z'};

test('pending, trigger, each take-profit, stop and expiry are distinct dashboard events', () => {
  const snapshot = {generatedAtUtc: time, results: [{success: true, signal: pending},
    {success: false, signal: {...pending, sourceSetupId: 'unavailable'}}]};
  const events = signalEvents(snapshot, [
    {...row, status: 'Expired', closedAtUtc: '2026-12-30T10:40:00Z'},
    {...row, id: 'stopped-row', status: 'StoppedOut', entryTimeUtc: null, tp1HitAtUtc: null,
      tp2HitAtUtc: null, stopHitAtUtc: '2026-12-30T10:30:00Z'}
  ]);
  assert.deepEqual(events.map(event => event.kind),
    ['pending', 'triggered', 'take-profit', 'take-profit', 'stop-loss', 'expired']);
  assert.equal(new Set(events.map(event => event.id)).size, events.length);
  assert.equal(signalEvents({...snapshot, results: [{success: true, signal: {...pending,
    detectedAtUtc: '2026-12-30T10:01:00Z'}}]}, [])[0].id, events[0].id);
  assert.equal(matches(events.at(-1), {
    kinds: ['expired'], symbols: ['ETH/USDT'], strategies: ['RangeBoundaryRejection']
  }), true);
  assert.equal(matches(events.at(-1), {
    kinds: ['expired'], symbols: ['BTC/USDT'], strategies: []
  }), false);
});

test('only recognized HTTPS push endpoints with valid key lengths can be registered', () => {
  const keys = {p256dh: 'A'.repeat(87), auth: 'A'.repeat(22)};
  assert.equal(validSubscription({endpoint: 'https://web.push.apple.com/Q', keys}), true);
  assert.equal(validSubscription({endpoint: 'https://fcm.googleapis.com/fcm/send/Q', keys}), true);
  assert.equal(validSubscription({endpoint: 'https://push.apple.com.example.org/Q', keys}), false);
  assert.equal(validSubscription({endpoint: 'https://127.0.0.1/Q', keys}), false);
});

test('Pending alert labels the planned entry, stop and every available target', () => {
  const signal = {...pending, direction: 'Short', preferredEntry: 1600.123456789, stop: 1650, tp3: 1300};
  const eventFor = signal => signalEvents({generatedAtUtc: time, results: [{success: true, signal}]}, [])[0];
  assert.equal(eventFor(signal).body,
    'Entry 1600.12346 · SL 1650 · TP1 1500 · TP2 1400 · TP3 1300 · Short · Range Boundary Rejection');
  assert.equal(eventFor({...signal, tp3: null}).body,
    'Entry 1600.12346 · SL 1650 · TP1 1500 · TP2 1400 · Short · Range Boundary Rejection');
  assert.deepEqual(eventFor(signal).details.levels, [
    {label: 'Entry', value: 1600.12346}, {label: 'SL', value: 1650},
    {label: 'TP1', value: 1500}, {label: 'TP2', value: 1400}, {label: 'TP3', value: 1300}
  ]);
});

test('timeframe filtering applies to Pending and tracked milestones and preserves old subscriptions', () => {
  const snapshot = {generatedAtUtc: time, results: [{
    success: true, signal: {...pending, analysisTimeframe: '4H'}
  }]};
  const events = signalEvents(snapshot, [row]);
  const prefs = {kinds: ['pending', 'triggered', 'take-profit'], symbols: ['ETH/USDT'], strategies: []};
  assert.equal(events.filter(event => matches(event, prefs)).length, 4);
  assert.equal(events.filter(event => matches(event, {...prefs, timeframes: []})).length, 4);
  assert.deepEqual(events.filter(event => matches(event, {...prefs, timeframes: ['4H']}))
    .map(event => event.kind), ['pending']);
  assert.deepEqual(events.filter(event => matches(event, {...prefs, timeframes: ['Weekly']}))
    .map(event => event.kind), ['triggered', 'take-profit', 'take-profit']);
});
