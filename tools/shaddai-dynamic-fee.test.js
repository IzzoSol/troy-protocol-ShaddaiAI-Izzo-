'use strict';
// Tests for shaddai-dynamic-fee.js — run: node tools/shaddai-dynamic-fee.test.js
const assert = require('assert');
const { assessDynamicFee } = require('./shaddai-dynamic-fee');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    poolConfig: { restingFeePips: 3000, proven: true },
    recentMoves: { upMoveBps: 5, downMoveBps: 8, windowSeconds: 300 },
  };
}

check('calm market quotes the resting fee both ways', () => {
  const r = assessDynamicFee(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.regime, 'calm');
  assert.strictEqual(r.upFeePips, 3000);
  assert.strictEqual(r.downFeePips, 3000);
});

check('volatile up-move widens only the up fee', () => {
  const a = clean(); a.recentMoves.upMoveBps = 110;
  const r = assessDynamicFee(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.regime, 'volatile');
  assert.strictEqual(r.upFeePips, 6000);
  assert.strictEqual(r.downFeePips, 3000);
});

check('mandate-lane resting fee widens from 1500 pips', () => {
  const a = clean(); a.poolConfig.restingFeePips = 1500; a.recentMoves.downMoveBps = 60;
  const r = assessDynamicFee(a);
  assert.strictEqual(r.downFeePips, 2250);
});

check('widening never exceeds 4x resting', () => {
  const a = clean(); a.recentMoves.upMoveBps = 5000;
  const r = assessDynamicFee(a);
  assert.strictEqual(r.upFeePips, 12000);
});

check('resting fee above the venue cap fails closed', () => {
  const a = clean(); a.poolConfig.restingFeePips = 999999;
  const r = assessDynamicFee(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('resting-fee-known'));
});

check('unproven config fails closed', () => {
  const a = clean(); a.poolConfig.proven = false;
  const r = assessDynamicFee(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.upFeePips, null);
});

check('missing move evidence fails closed', () => {
  const a = clean(); delete a.recentMoves.upMoveBps;
  const r = assessDynamicFee(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('moves-known'));
});

check('empty input fails closed with named blockers', () => {
  const r = assessDynamicFee({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.regime, 'unknown');
  assert.ok(r.blockers.length >= 3);
});

console.log(passed + ' passed, 0 failed');
