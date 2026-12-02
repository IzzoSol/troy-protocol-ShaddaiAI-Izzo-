'use strict';
const assert = require('node:assert');
const { assessLaneQuote, feeFor } = require('./shaddai-lane-quote');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

// Proven onchain config from the 2026-12-01 read round-trip:
// baseFee 3000 pips, agentFee 1500 pips.
const proven = { baseFeePips: 3000, agentFeePips: 1500, proven: true };

check('proven config quotes mandate vs public', () => {
  const r = assessLaneQuote({ amountUsd: 1000, poolConfig: proven });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'lane-quote-ready');
  assert.strictEqual(r.mandateFeeUsd, 1.5);
  assert.strictEqual(r.publicFeeUsd, 3);
  assert.strictEqual(r.savingUsd, 1.5);
  assert.strictEqual(r.savingBps, 5000);
});

check('fee math: 3000 pips is 0.30 percent', () => {
  assert.strictEqual(feeFor(10000, 3000), 30);
});

check('unproven config fails closed', () => {
  const r = assessLaneQuote({ amountUsd: 1000, poolConfig: { baseFeePips: 3000, agentFeePips: 1500 } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('config-proven'));
  assert.strictEqual(r.savingUsd, null);
});

check('no discount claims no saving', () => {
  const r = assessLaneQuote({ amountUsd: 1000, poolConfig: { baseFeePips: 1500, agentFeePips: 1500, proven: true } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('agent-lane-discounted'));
});

check('agent fee above base fails closed', () => {
  const r = assessLaneQuote({ amountUsd: 1000, poolConfig: { baseFeePips: 1000, agentFeePips: 2000, proven: true } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.mandateFeeUsd, null);
});

check('missing amount fails closed', () => {
  const r = assessLaneQuote({ poolConfig: proven });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('amount-known'));
});

check('zero or negative amount fails closed', () => {
  assert.strictEqual(assessLaneQuote({ amountUsd: 0, poolConfig: proven }).ok, false);
  assert.strictEqual(assessLaneQuote({ amountUsd: -5, poolConfig: proven }).ok, false);
});

check('missing fees fail closed', () => {
  const r = assessLaneQuote({ amountUsd: 1000, poolConfig: { proven: true } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('base-fee-known'));
  assert.ok(r.blockers.includes('agent-fee-known'));
});

check('implausible pips above 100 percent fail closed', () => {
  const r = assessLaneQuote({ amountUsd: 1000, poolConfig: { baseFeePips: 2000000, agentFeePips: 1000000, proven: true } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('base-fee-known'));
  assert.strictEqual(r.publicFeeUsd, null);
});

check('fractional pips fail closed', () => {
  const r = assessLaneQuote({ amountUsd: 1000, poolConfig: { baseFeePips: 3000.5, agentFeePips: 1500.25, proven: true } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('base-fee-known'));
  assert.ok(r.blockers.includes('agent-fee-known'));
});

check('execution label stays none', () => {
  const r = assessLaneQuote({ amountUsd: 1000, poolConfig: proven });
  assert.ok(r.execution.startsWith('none'));
  assert.strictEqual(r.label, 'SIM');
});

check('large trade scales linearly', () => {
  const r = assessLaneQuote({ amountUsd: 250000, poolConfig: proven });
  assert.strictEqual(r.mandateFeeUsd, 375);
  assert.strictEqual(r.publicFeeUsd, 750);
});

check('overflow-sized trade fails closed instead of quoting Infinity', () => {
  const r = assessLaneQuote({ amountUsd: 1e308, poolConfig: { baseFeePips: 1000000, agentFeePips: 500000, proven: true } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('fees-finite'));
  assert.strictEqual(r.mandateFeeUsd, null);
});

console.log('\n' + passed + ' passed, 0 failed');
