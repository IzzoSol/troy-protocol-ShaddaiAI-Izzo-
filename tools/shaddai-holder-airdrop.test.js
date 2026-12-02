'use strict';
const assert = require('node:assert');
const { assessHolderAirdrop, scoreFor, leafHash, merkleRoot } = require('./shaddai-holder-airdrop');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

const policy = { minHoldDays: 30, minBalance: 100, capBps: 6000 };
const holders = [
  { address: 'wallet-a', balance: 1000, daysHeld: 100 },
  { address: 'wallet-b', balance: 500, daysHeld: 400 },
  { address: 'wallet-c', balance: 200, daysHeld: 25 },
  { address: 'wallet-d', balance: 50, daysHeld: 900 },
];
const base = { snapshotBlock: 123456, totalAirdrop: 1000, holders, policy };

check('score weights duration by square root', () => {
  assert.strictEqual(scoreFor(1000, 100), 10000);
  assert.strictEqual(scoreFor(500, 400), 10000);
  assert.strictEqual(scoreFor(100, 0), 0);
  assert.strictEqual(scoreFor(-1, 10), null);
});

check('equal scores split the airdrop evenly', () => {
  const r = assessHolderAirdrop(base);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'holder-airdrop-prepared');
  assert.strictEqual(r.eligibleCount, 2);
  assert.strictEqual(r.excludedCount, 2);
  assert.strictEqual(r.allocations[0].allocation, 500);
  assert.strictEqual(r.allocations[1].allocation, 500);
});

check('floor excludes short holds and dust balances', () => {
  const r = assessHolderAirdrop(base);
  const names = r.allocations.map((x) => x.address);
  assert.ok(!names.includes('wallet-c'));
  assert.ok(!names.includes('wallet-d'));
});

check('allocations sum to the total airdrop', () => {
  const r = assessHolderAirdrop({
    snapshotBlock: 7, totalAirdrop: 999,
    holders: [
      { address: 'w1', balance: 300, daysHeld: 90 },
      { address: 'w2', balance: 700, daysHeld: 40 },
      { address: 'w3', balance: 100, daysHeld: 365 },
    ],
    policy: { minHoldDays: 30, minBalance: 100, capBps: 9000 },
  });
  assert.strictEqual(r.ok, true);
  const sum = r.allocations.reduce((s, x) => s + x.allocation, 0);
  assert.ok(Math.abs(sum - 999) < 1e-6);
});

check('per-wallet cap binds and redistributes', () => {
  const r = assessHolderAirdrop({
    snapshotBlock: 7, totalAirdrop: 1000,
    holders: [
      { address: 'whale', balance: 100000, daysHeld: 100 },
      { address: 'small-1', balance: 100, daysHeld: 100 },
      { address: 'small-2', balance: 100, daysHeld: 100 },
    ],
    policy: { minHoldDays: 30, minBalance: 100, capBps: 4000 },
  });
  assert.strictEqual(r.ok, true);
  const whale = r.allocations.find((x) => x.address === 'whale');
  assert.strictEqual(whale.allocation, 400);
  for (const x of r.allocations) assert.ok(x.allocation <= 400 + 1e-6);
});

check('missing snapshot block fails closed', () => {
  const r = assessHolderAirdrop({ totalAirdrop: 1000, holders, policy });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('snapshot-block-known'));
  assert.strictEqual(r.allocations, null);
  assert.strictEqual(r.merkleRoot, null);
});

check('empty holder set fails closed', () => {
  const r = assessHolderAirdrop({ snapshotBlock: 1, totalAirdrop: 1000, holders: [], policy });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('holder-set-nonempty'));
});

check('duplicate or malformed holder records fail closed', () => {
  const dup = assessHolderAirdrop({
    snapshotBlock: 1, totalAirdrop: 10, policy,
    holders: [
      { address: 'w1', balance: 500, daysHeld: 90 },
      { address: 'W1', balance: 500, daysHeld: 90 },
    ],
  });
  assert.strictEqual(dup.ok, false);
  assert.ok(dup.blockers.includes('holder-records-valid'));
  const bad = assessHolderAirdrop({
    snapshotBlock: 1, totalAirdrop: 10, policy,
    holders: [{ address: 'w1', balance: 'lots', daysHeld: 90 }],
  });
  assert.strictEqual(bad.ok, false);
});

check('nobody passing the floor fails closed', () => {
  const r = assessHolderAirdrop({
    snapshotBlock: 1, totalAirdrop: 10, policy,
    holders: [{ address: 'w1', balance: 500, daysHeld: 5 }],
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('eligible-set-nonempty'));
});

check('infeasible cap fails closed instead of breaching', () => {
  const r = assessHolderAirdrop({
    snapshotBlock: 1, totalAirdrop: 1000,
    holders: [{ address: 'w1', balance: 500, daysHeld: 90 }],
    policy: { minHoldDays: 30, minBalance: 100, capBps: 1000 },
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('cap-feasible'));
});

check('leaf hashes and merkle root are deterministic', () => {
  const r1 = assessHolderAirdrop(base);
  const r2 = assessHolderAirdrop(base);
  assert.deepStrictEqual(r1.leaves, r2.leaves);
  assert.strictEqual(r1.merkleRoot, r2.merkleRoot);
  assert.strictEqual(leafHash('wallet-a', 500), r1.leaves[0]);
  assert.strictEqual(merkleRoot([r1.leaves[0]]), r1.leaves[0]);
  assert.notStrictEqual(leafHash('wallet-a', 501), r1.leaves[0]);
});

check('execution label stays none', () => {
  const r = assessHolderAirdrop(base);
  assert.ok(r.execution.startsWith('none'));
  assert.strictEqual(r.label, 'SIM');
  assert.strictEqual(r.snapshotBlock, 123456);
});

console.log('\n' + passed + ' passed, 0 failed');
