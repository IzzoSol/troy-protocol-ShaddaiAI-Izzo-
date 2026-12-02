'use strict';
const assert = require('node:assert');
const { assessTwapWindow, assessTwapWindows } = require('./shaddai-twap-window');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

const NOW = 10000;
// Observations every 600s from 6400 to 10000, prices stepping up.
function fullObservations() {
  return [
    { price: 100, timestampSeconds: 6400 },
    { price: 102, timestampSeconds: 7000 },
    { price: 104, timestampSeconds: 7600 },
    { price: 106, timestampSeconds: 8200 },
    { price: 108, timestampSeconds: 8800 },
    { price: 110, timestampSeconds: 9400 },
    { price: 110, timestampSeconds: 10000 },
  ];
}

check('full window computes the time-weighted average', () => {
  const r = assessTwapWindow({ observations: fullObservations(), windowSeconds: 3600, nowSeconds: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'twap-window-proven');
  // Window [6400,10000]: six 600s segments at 100,102,104,106,108,110 -> mean 105.
  assert.strictEqual(r.twapPrice, 105);
  assert.strictEqual(r.coverageBps, 10000);
  assert.strictEqual(r.maxGapSeconds, 600);
});

check('unsorted observations are sorted before averaging', () => {
  const obs = fullObservations().reverse();
  const r = assessTwapWindow({ observations: obs, windowSeconds: 3600, nowSeconds: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.twapPrice, 105);
});

check('ISO timestamps are accepted', () => {
  const r = assessTwapWindow({
    observations: [
      { price: 50, at: '2026-12-01T11:00:00Z' },
      { price: 52, at: '2026-12-01T11:30:00Z' },
      { price: 52, at: '2026-12-01T12:00:00Z' },
    ],
    windowSeconds: 3600, now: '2026-12-01T12:00:00Z', maxGapSeconds: 3600,
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.twapPrice, 51);
});

check('missing window anchor fails closed', () => {
  const obs = fullObservations().slice(2); // starts at 7600, window starts 6400
  const r = assessTwapWindow({ observations: obs, windowSeconds: 3600, nowSeconds: NOW });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.strictEqual(r.twapPrice, null);
  assert.ok(r.blockers.includes('window-anchored'));
});

check('oversized gap fails closed', () => {
  const obs = [
    { price: 100, timestampSeconds: 6400 },
    { price: 110, timestampSeconds: 10000 },
  ];
  const r = assessTwapWindow({ observations: obs, windowSeconds: 3600, nowSeconds: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('gaps-within-limit'));
});

check('stale latest observation fails closed', () => {
  const obs = fullObservations().slice(0, 5); // latest 8800, age 1200s > 900s limit
  const r = assessTwapWindow({ observations: obs, windowSeconds: 3600, nowSeconds: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('latest-fresh'));
});

check('future observation fails closed', () => {
  const obs = fullObservations().concat([{ price: 111, timestampSeconds: 10500 }]);
  const r = assessTwapWindow({ observations: obs, windowSeconds: 3600, nowSeconds: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('latest-fresh'));
});

check('conflicting prices at one timestamp fail closed', () => {
  const obs = fullObservations().concat([{ price: 999, timestampSeconds: 8200 }]);
  const r = assessTwapWindow({ observations: obs, windowSeconds: 3600, nowSeconds: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('observations-unconflicted'));
});

check('spot agreement graded when spot supplied', () => {
  const good = assessTwapWindow({ observations: fullObservations(), windowSeconds: 3600, nowSeconds: NOW, spotPrice: 105.2 });
  assert.strictEqual(good.ok, true);
  assert.ok(good.spotDeviationBps < 50);
  const bad = assessTwapWindow({ observations: fullObservations(), windowSeconds: 3600, nowSeconds: NOW, spotPrice: 120 });
  assert.strictEqual(bad.ok, false);
  assert.ok(bad.blockers.includes('spot-agrees-with-twap'));
});

check('too few or malformed observations fail closed', () => {
  assert.strictEqual(assessTwapWindow({ observations: [{ price: 1, timestampSeconds: 1 }], windowSeconds: 60, nowSeconds: NOW }).ok, false);
  assert.strictEqual(assessTwapWindow({ observations: [{ price: -1, timestampSeconds: 1 }, { price: 2, timestampSeconds: 2 }], windowSeconds: 60, nowSeconds: NOW }).ok, false);
  assert.strictEqual(assessTwapWindow({ windowSeconds: 60, nowSeconds: NOW }).ok, false);
});

check('multi-window set requires every window proven', () => {
  const r = assessTwapWindows({ observations: fullObservations(), windowSecondsList: [1800, 3600], nowSeconds: NOW, maxGapSeconds: 900 });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.windows.length, 2);
  const bad = assessTwapWindows({ observations: fullObservations(), windowSecondsList: [3600, 7200], nowSeconds: NOW });
  assert.strictEqual(bad.ok, false);
  assert.ok(bad.blockers.includes('window-7200s'));
});

check('execution label stays none and label is SIM', () => {
  const r = assessTwapWindow({ observations: fullObservations(), windowSeconds: 3600, nowSeconds: NOW });
  assert.ok(r.execution.startsWith('none'));
  assert.strictEqual(r.label, 'SIM');
});

check('empty input fails closed with named blockers', () => {
  const r = assessTwapWindow({});
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.length >= 3);
});

check('out-of-range evaluation time fails closed instead of throwing', () => {
  const r = assessTwapWindow({ observations: fullObservations(), windowSeconds: 3600, nowSeconds: 1e20 });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('now-known'));
  assert.strictEqual(r.checkedAt, null);
});

check('overflow-priced window fails closed instead of proving Infinity', () => {
  const obs = [
    { price: 1e308, timestampSeconds: 6400 },
    { price: 1e308, timestampSeconds: 10000 },
  ];
  const r = assessTwapWindow({ observations: obs, windowSeconds: 3600, nowSeconds: NOW, maxGapSeconds: 4000 });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('twap-finite'));
  assert.strictEqual(r.twapPrice, null);
});

check('sparse stretch before the window does not count as an in-window gap', () => {
  const obs = [{ price: 100, timestampSeconds: 0 }, { price: 100, timestampSeconds: 5000 }].concat(fullObservations());
  const r = assessTwapWindow({ observations: obs, windowSeconds: 3600, nowSeconds: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.maxGapSeconds, 600);
});

check('invalid limit fails closed instead of defaulting', () => {
  const r = assessTwapWindow({ observations: fullObservations(), windowSeconds: 3600, nowSeconds: NOW, maxGapSeconds: NaN });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('limits-known'));
});

console.log('\n' + passed + ' passed, 0 failed');
