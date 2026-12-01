'use strict';
// Tests for shaddai-mandate-risk.js — run: node tools/shaddai-mandate-risk.test.js
const assert = require('assert');
const { assessMandateRisk } = require('./shaddai-mandate-risk');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    position: { equityUsd: 1000, notionalUsd: 2000, markPx: 100, liquidationPx: 70, fundingRateBpsPerHour: 1 },
    mandate: { dailyCapUsd: 500, dailyUsedUsd: 100 },
  };
}

check('clean position grades healthy with exact numbers', () => {
  const r = assessMandateRisk(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.grade, 'healthy');
  assert.strictEqual(r.leverage, 2);
  assert.strictEqual(r.liquidationBufferBps, 3000);
  assert.strictEqual(r.dailyRemainingUsd, 400);
  assert.strictEqual(r.fundingCostPerDayUsd, 4.8);
});

check('leverage above 3x Laws ceiling fails closed', () => {
  const a = clean(); a.position.notionalUsd = 3500;
  const r = assessMandateRisk(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.grade, 'unknown');
  assert.ok(r.blockers.includes('leverage-within-laws'));
});

check('leverage exactly at 3x passes', () => {
  const a = clean(); a.position.notionalUsd = 3000;
  assert.strictEqual(assessMandateRisk(a).ok, true);
});

check('liquidation buffer under 5% fails closed', () => {
  const a = clean(); a.position.liquidationPx = 97;
  const r = assessMandateRisk(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('liquidation-buffer'));
});

check('buffer between 5% and 15% grades tight', () => {
  const a = clean(); a.position.liquidationPx = 90;
  const r = assessMandateRisk(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.grade, 'tight');
});

check('exhausted daily budget trips the circuit breaker', () => {
  const a = clean(); a.mandate.dailyUsedUsd = 500;
  const r = assessMandateRisk(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('daily-circuit-breaker'));
});

check('missing liquidation price fails closed', () => {
  const a = clean(); delete a.position.liquidationPx;
  const r = assessMandateRisk(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('prices-known'));
  assert.strictEqual(r.liquidationBufferBps, null);
});

check('zero equity fails closed instead of dividing by zero', () => {
  const a = clean(); a.position.equityUsd = 0;
  const r = assessMandateRisk(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.leverage, null);
});

check('unknown funding blocks grading', () => {
  const a = clean(); delete a.position.fundingRateBpsPerHour;
  const r = assessMandateRisk(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('funding-known'));
});

check('empty input fails closed with named blockers', () => {
  const r = assessMandateRisk({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.length >= 4);
});

check('result never claims execution', () => {
  const r = assessMandateRisk(clean());
  assert.ok(/read-only/.test(r.execution));
  assert.strictEqual(r.label, 'SIM');
});

console.log(passed + ' passed, 0 failed');
