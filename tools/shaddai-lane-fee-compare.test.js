'use strict';
const assert = require('node:assert');
const { assessLaneFeeCompare, rankLanePools } = require('./shaddai-lane-fee-compare');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

// Proven onchain config from the 2026-12-01 read round-trip:
// baseFee 3000 pips, agentFee 1500 pips.
const proven = { baseFeePips: 3000, agentFeePips: 1500, proven: true };

check('comparison scales the saving across sizes', () => {
  const r = assessLaneFeeCompare({ amountsUsd: [100, 1000, 10000], poolConfig: proven });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'lane-fee-comparison-ready');
  assert.deepStrictEqual(r.rows.map((x) => x.mandateFeeUsd), [0.15, 1.5, 15]);
  assert.deepStrictEqual(r.rows.map((x) => x.publicFeeUsd), [0.3, 3, 30]);
  assert.strictEqual(r.totals.savingUsd, 16.65);
  assert.strictEqual(r.savingBps, 5000);
  assert.ok(r.rows.every((x) => x.cheapestLane === 'mandate'));
});

check('effective bps reported per lane', () => {
  const r = assessLaneFeeCompare({ amountsUsd: [1000], poolConfig: proven });
  assert.strictEqual(r.rows[0].mandateEffectiveBps, 15);
  assert.strictEqual(r.rows[0].publicEffectiveBps, 30);
});

check('unproven config fails closed with no rows', () => {
  const r = assessLaneFeeCompare({ amountsUsd: [1000], poolConfig: { baseFeePips: 3000, agentFeePips: 1500 } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.strictEqual(r.rows, null);
  assert.ok(r.blockers.includes('config-proven'));
});

check('undiscounted config claims no saving', () => {
  const r = assessLaneFeeCompare({ amountsUsd: [1000], poolConfig: { baseFeePips: 1500, agentFeePips: 1500, proven: true } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('agent-lane-discounted'));
});

check('empty, oversized, or non-positive amounts fail closed', () => {
  assert.strictEqual(assessLaneFeeCompare({ amountsUsd: [], poolConfig: proven }).ok, false);
  assert.strictEqual(assessLaneFeeCompare({ amountsUsd: [100, 0], poolConfig: proven }).ok, false);
  assert.strictEqual(assessLaneFeeCompare({ amountsUsd: Array(21).fill(100), poolConfig: proven }).ok, false);
  assert.strictEqual(assessLaneFeeCompare({ poolConfig: proven }).ok, false);
});

check('pool ranking orders by mandate cost', () => {
  const r = rankLanePools({
    amountUsd: 10000,
    pools: [
      { id: 'pool-b', baseFeePips: 3000, agentFeePips: 2000, proven: true },
      { id: 'pool-a', baseFeePips: 3000, agentFeePips: 1500, proven: true },
      { id: 'pool-c', baseFeePips: 5000, agentFeePips: 2500, proven: true },
    ],
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cheapestPoolId, 'pool-a');
  assert.deepStrictEqual(r.ranking.map((x) => x.poolId), ['pool-a', 'pool-b', 'pool-c']);
  assert.strictEqual(r.ranking[0].mandateFeeUsd, 15);
});

check('one unproven pool fails the whole ranking closed', () => {
  const r = rankLanePools({
    amountUsd: 1000,
    pools: [
      { id: 'pool-a', baseFeePips: 3000, agentFeePips: 1500, proven: true },
      { id: 'pool-b', baseFeePips: 3000, agentFeePips: 1000 },
    ],
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.strictEqual(r.ranking, null);
  assert.ok(r.blockers.includes('all-pools-proven-and-discounted'));
});

check('duplicate pool ids fail closed', () => {
  const r = rankLanePools({
    amountUsd: 1000,
    pools: [
      { id: 'pool-a', baseFeePips: 3000, agentFeePips: 1500, proven: true },
      { id: 'pool-a', baseFeePips: 3000, agentFeePips: 1200, proven: true },
    ],
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pool-ids-unique'));
});

check('single pool cannot be ranked', () => {
  const r = rankLanePools({ amountUsd: 1000, pools: [{ id: 'pool-a', baseFeePips: 3000, agentFeePips: 1500, proven: true }] });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pools-known'));
});

check('missing amount fails ranking closed', () => {
  const r = rankLanePools({ pools: [
    { id: 'a', baseFeePips: 3000, agentFeePips: 1500, proven: true },
    { id: 'b', baseFeePips: 3000, agentFeePips: 1200, proven: true },
  ] });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('amount-known'));
});

check('execution label stays none and label is SIM', () => {
  const r = assessLaneFeeCompare({ amountsUsd: [1000], poolConfig: proven });
  assert.ok(r.execution.startsWith('none'));
  assert.strictEqual(r.label, 'SIM');
  const p = rankLanePools({ amountUsd: 1000, pools: [
    { id: 'a', baseFeePips: 3000, agentFeePips: 1500, proven: true },
    { id: 'b', baseFeePips: 3000, agentFeePips: 1200, proven: true },
  ] });
  assert.ok(p.execution.startsWith('none'));
  assert.strictEqual(p.label, 'SIM');
});

check('empty input fails closed with named blockers', () => {
  const r = assessLaneFeeCompare({});
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.length >= 3);
});

check('fractional or over-100-percent pips fail closed like the single quote', () => {
  assert.strictEqual(assessLaneFeeCompare({ amountsUsd: [1000], poolConfig: { baseFeePips: 3000.5, agentFeePips: 1500.25, proven: true } }).ok, false);
  assert.strictEqual(assessLaneFeeCompare({ amountsUsd: [1000], poolConfig: { baseFeePips: 5000000, agentFeePips: 2500000, proven: true } }).ok, false);
  const r = rankLanePools({ amountUsd: 1000, pools: [
    { id: 'a', baseFeePips: 3000.5, agentFeePips: 1500, proven: true },
    { id: 'b', baseFeePips: 3000, agentFeePips: 1200, proven: true },
  ] });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('all-pools-proven-and-discounted'));
});

check('overflow-sized comparison fails closed', () => {
  const r = assessLaneFeeCompare({ amountsUsd: [1e308], poolConfig: { baseFeePips: 1000000, agentFeePips: 500000, proven: true } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('fees-finite'));
  assert.strictEqual(r.rows, null);
});

check('ranking uses exact pips when rounded fees tie', () => {
  const r = rankLanePools({ amountUsd: 0.001, pools: [
    { id: 'a-pool', baseFeePips: 3000, agentFeePips: 1501, proven: true },
    { id: 'b-pool', baseFeePips: 3000, agentFeePips: 1500, proven: true },
  ] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cheapestPoolId, 'b-pool');
});

console.log('\n' + passed + ' passed, 0 failed');
