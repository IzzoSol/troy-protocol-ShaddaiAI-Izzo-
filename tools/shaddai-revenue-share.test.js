'use strict';
// Tests for shaddai-revenue-share.js — run: node tools/shaddai-revenue-share.test.js
const assert = require('assert');
const { splitRevenueShare, splitMicro } = require('./shaddai-revenue-share');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    revenue: {
      laneFees: { amountUsd: 600, proven: true },
      builderFees: { amountUsd: 300, proven: true },
      launchFees: { amountUsd: 100, proven: true },
    },
    splits: {
      stakersBps: 4000,
      holdersBps: 2000,
      liquidityBps: 1500,
      buybackBps: 1500,
      treasuryBps: 1000,
    },
  };
}

check('clean split prepares with exact allocations', () => {
  const r = splitRevenueShare(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'revenue-share-prepared');
  assert.strictEqual(r.totalRevenueUsd, 1000);
  assert.strictEqual(r.allocationsUsd.stakers, 400);
  assert.strictEqual(r.allocationsUsd.holders, 200);
  assert.strictEqual(r.allocationsUsd.liquidity, 150);
  assert.strictEqual(r.allocationsUsd.buyback, 150);
  assert.strictEqual(r.allocationsUsd.treasury, 100);
  assert.deepStrictEqual(r.blockers, []);
});

check('allocations sum to the total exactly', () => {
  const r = splitRevenueShare(clean());
  const sum = Object.values(r.allocationsUsd).reduce((s, v) => s + v, 0);
  assert.strictEqual(sum, r.totalRevenueUsd);
});

check('splitMicro distributes remainder micros exactly', () => {
  // 100 micros split in thirds-ish bps leaves a remainder to place.
  const parts = splitMicro(100, [3333, 3333, 3334]);
  assert.deepStrictEqual(parts, [33, 33, 34]);
  assert.strictEqual(parts.reduce((s, v) => s + v, 0), 100);
});

check('awkward revenue still sums exactly to the micro', () => {
  const args = clean();
  args.revenue.laneFees.amountUsd = 0.01;
  args.revenue.builderFees.amountUsd = 0.02;
  args.revenue.launchFees.amountUsd = 0;
  const r = splitRevenueShare(args);
  assert.strictEqual(r.ok, true);
  const sumMicro = Object.values(r.allocationsUsd)
    .reduce((s, v) => s + Math.round(v * 1e6), 0);
  assert.strictEqual(sumMicro, 30000);
});

check('splits not summing to 10000 fail closed', () => {
  const args = clean();
  args.splits.treasuryBps = 999;
  const r = splitRevenueShare(args);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('splits-sum-10000'));
  assert.strictEqual(r.allocationsUsd.stakers, null);
});

check('unproven revenue source fails closed', () => {
  const args = clean();
  args.revenue.builderFees.proven = false;
  const r = splitRevenueShare(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('builderFees-proven'));
  assert.strictEqual(r.totalRevenueUsd, null);
});

check('missing revenue source fails closed', () => {
  const args = clean();
  delete args.revenue.launchFees;
  const r = splitRevenueShare(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('launchFees-proven'));
});

check('negative revenue fails closed', () => {
  const args = clean();
  args.revenue.laneFees.amountUsd = -5;
  const r = splitRevenueShare(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('laneFees-proven'));
});

check('negative split share fails closed', () => {
  const args = clean();
  args.splits.buybackBps = -100;
  args.splits.treasuryBps = 2600;
  const r = splitRevenueShare(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('splits-known'));
});

check('fractional split share fails closed', () => {
  const args = clean();
  args.splits.stakersBps = 4000.5;
  args.splits.treasuryBps = 999.5;
  const r = splitRevenueShare(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('splits-known'));
});

check('zero proven revenue fails closed', () => {
  const args = clean();
  args.revenue.laneFees.amountUsd = 0;
  args.revenue.builderFees.amountUsd = 0;
  args.revenue.launchFees.amountUsd = 0;
  const r = splitRevenueShare(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('revenue-positive'));
});

check('a zero-bps bucket receives exactly zero', () => {
  const args = clean();
  args.splits.buybackBps = 0;
  args.splits.treasuryBps = 2500;
  const r = splitRevenueShare(args);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.allocationsUsd.buyback, 0);
  assert.strictEqual(r.allocationsUsd.treasury, 250);
});

check('empty input fails closed with named blockers', () => {
  const r = splitRevenueShare();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.length >= 5);
  assert.strictEqual(r.label, 'SIM');
  assert.ok(/prepare-only/.test(r.execution));
});

console.log(passed + ' passed, 0 failed');
