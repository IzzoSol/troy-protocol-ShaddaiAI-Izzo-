'use strict';
// Tests for shaddai-lane-eligibility.js — run: node tools/shaddai-lane-eligibility.test.js
const assert = require('assert');
const { assessLaneEligibility } = require('./shaddai-lane-eligibility');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    nowSeconds: 1000,
    account: {
      address: '0x6f043507729D617c78235dE20Bd4812b44be5E46',
      existsOnchain: true,
      laneAuthorized: true,
      revoked: false,
      expiresAtSeconds: 2000,
      dailyCapUsd: 500,
      dailyUsedUsd: 100,
    },
    action: { kind: 'swap', amountUsd: 250 },
  };
}

check('clean mandate is lane-eligible', () => {
  const r = assessLaneEligibility(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'lane-eligible');
  assert.strictEqual(r.remainingBudgetUsd, 400);
});

check('account not proven onchain fails closed', () => {
  const a = clean(); a.account.existsOnchain = false;
  const r = assessLaneEligibility(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('account-exists-onchain'));
});

check('unauthorized account fails closed', () => {
  const a = clean(); a.account.laneAuthorized = false;
  assert.strictEqual(assessLaneEligibility(a).ok, false);
});

check('revoked mandate fails closed', () => {
  const a = clean(); a.account.revoked = true;
  assert.strictEqual(assessLaneEligibility(a).ok, false);
});

check('unknown revocation state fails closed', () => {
  const a = clean(); delete a.account.revoked;
  assert.strictEqual(assessLaneEligibility(a).ok, false);
});

check('expired mandate fails closed', () => {
  const a = clean(); a.nowSeconds = 2000;
  const r = assessLaneEligibility(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('not-expired'));
});

check('action beyond remaining budget fails closed', () => {
  const a = clean(); a.action.amountUsd = 401;
  const r = assessLaneEligibility(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('within-remaining-budget'));
});

check('action exactly at the remaining budget passes', () => {
  const a = clean(); a.action.amountUsd = 400;
  assert.strictEqual(assessLaneEligibility(a).ok, true);
});

check('unknown action kind fails closed', () => {
  const a = clean(); a.action.kind = 'borrow';
  assert.strictEqual(assessLaneEligibility(a).ok, false);
});

check('empty input fails closed with named blockers', () => {
  const r = assessLaneEligibility({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.length >= 5);
});

console.log(passed + ' passed, 0 failed');
