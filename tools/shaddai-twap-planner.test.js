'use strict';
// Tests for shaddai-twap-planner.js — run: node tools/shaddai-twap-planner.test.js
const assert = require('assert');
const { planTwapSlices } = require('./shaddai-twap-planner');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    intent: { totalUsd: 10000, slices: 10, durationSeconds: 3600, maxDeviationBps: 100 },
    market: { depthUsdAt1Pct: 500000, twapPx: 69.17, spotPx: 69.20 },
  };
}

check('clean intent prepares an exact schedule', () => {
  const r = planTwapSlices(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.sliceUsd, 1000);
  assert.strictEqual(r.intervalSeconds, 360);
  assert.strictEqual(r.schedule.length, 10);
  assert.strictEqual(r.schedule[9].atSecond, 3240);
});

check('schedule sums back to the total', () => {
  const r = planTwapSlices(clean());
  const sum = r.schedule.reduce((s, x) => s + x.usd, 0);
  assert.strictEqual(sum, 10000);
});

check('single slice is not a TWAP plan', () => {
  const a = clean(); a.intent.slices = 1;
  const r = planTwapSlices(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('slices-valid'));
});

check('slice count above the cap fails closed', () => {
  const a = clean(); a.intent.slices = 201;
  assert.strictEqual(planTwapSlices(a).ok, false);
});

check('duration beyond 24h fails closed', () => {
  const a = clean(); a.intent.durationSeconds = 90000;
  assert.strictEqual(planTwapSlices(a).ok, false);
});

check('interval under 5 seconds fails closed', () => {
  const a = clean(); a.intent.durationSeconds = 30; a.intent.slices = 10;
  const r = planTwapSlices(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('interval-sane'));
});

check('slice impact above the Laws ceiling fails closed', () => {
  const a = clean(); a.market.depthUsdAt1Pct = 10000;
  const r = planTwapSlices(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('slice-impact-within-laws'));
});

check('unknown depth fails closed', () => {
  const a = clean(); delete a.market.depthUsdAt1Pct;
  const r = planTwapSlices(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.schedule, null);
});

check('spot beyond the deviation guard pauses the plan', () => {
  const a = clean(); a.market.spotPx = 71;
  const r = planTwapSlices(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('deviation-guard-clear'));
});

check('missing deviation guard fails closed', () => {
  const a = clean(); delete a.intent.maxDeviationBps;
  assert.strictEqual(planTwapSlices(a).ok, false);
});

check('empty input fails closed with named blockers', () => {
  const r = planTwapSlices({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.length >= 4);
});

check('result never claims execution', () => {
  const r = planTwapSlices(clean());
  assert.ok(/prepare-only/.test(r.execution));
  assert.strictEqual(r.label, 'SIM');
});

console.log(passed + ' passed, 0 failed');
