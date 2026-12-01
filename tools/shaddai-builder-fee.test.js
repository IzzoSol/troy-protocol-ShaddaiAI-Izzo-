'use strict';
// Tests for shaddai-builder-fee.js — run: node tools/shaddai-builder-fee.test.js
const assert = require('assert');
const { assessBuilderFee, feeFieldFromBps } = require('./shaddai-builder-fee');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    builder: { accountValueUsd: 250, accountMode: 'standard' },
    approval: { signedByMainWallet: true, active: true, activeApprovals: 2, maxFeeBps: 5 },
    order: { market: 'perp', side: 'buy', feeBps: 3, notionalUsd: 1000 },
  };
}

check('clean perp order prepares with exact fee', () => {
  const r = assessBuilderFee(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'builder-fee-prepared');
  assert.strictEqual(r.feeUsd, 0.3);
  assert.strictEqual(r.feeField, 30);
});

check('fee field converts bps to tenths of a bp', () => {
  assert.strictEqual(feeFieldFromBps(1), 10);
  assert.strictEqual(feeFieldFromBps(2.5), 25);
});

check('builder below value floor fails closed', () => {
  const a = clean(); a.builder.accountValueUsd = 99;
  const r = assessBuilderFee(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('builder-value-floor'));
  assert.strictEqual(r.feeUsd, null);
});

check('unknown builder value fails closed', () => {
  const a = clean(); delete a.builder.accountValueUsd;
  const r = assessBuilderFee(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('builder-value-known'));
});

check('non-standard account mode fails closed', () => {
  const a = clean(); a.builder.accountMode = 'portfolio';
  assert.strictEqual(assessBuilderFee(a).ok, false);
});

check('agent-wallet approval fails closed', () => {
  const a = clean(); a.approval.signedByMainWallet = false;
  const r = assessBuilderFee(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('approval-main-wallet'));
});

check('revoked approval fails closed', () => {
  const a = clean(); a.approval.active = false;
  assert.strictEqual(assessBuilderFee(a).ok, false);
});

check('approval count over limit fails closed', () => {
  const a = clean(); a.approval.activeApprovals = 11;
  const r = assessBuilderFee(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('approval-count-within-limit'));
});

check('perp fee above venue cap fails closed', () => {
  const a = clean(); a.order.feeBps = 11; a.approval.maxFeeBps = 50;
  const r = assessBuilderFee(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('fee-within-venue-cap'));
});

check('fee above user approved maximum fails closed', () => {
  const a = clean(); a.order.feeBps = 6;
  const r = assessBuilderFee(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('fee-within-user-approval'));
});

check('spot buy cannot carry a builder fee', () => {
  const a = clean(); a.order.market = 'spot'; a.order.side = 'buy';
  const r = assessBuilderFee(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('spot-sell-side-only'));
});

check('spot sell within 1% cap prepares', () => {
  const a = clean(); a.order.market = 'spot'; a.order.side = 'sell'; a.order.feeBps = 50; a.approval.maxFeeBps = 100;
  const r = assessBuilderFee(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.feeUsd, 5);
});

check('empty input fails closed with named blockers', () => {
  const r = assessBuilderFee({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.length >= 5);
});

check('result never claims execution', () => {
  const r = assessBuilderFee(clean());
  assert.ok(/prepare-only/.test(r.execution));
  assert.strictEqual(r.label, 'SIM');
});

console.log(passed + ' passed, 0 failed');
