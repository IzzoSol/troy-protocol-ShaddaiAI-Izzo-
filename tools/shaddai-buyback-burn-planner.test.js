'use strict';
// Tests for shaddai-buyback-burn-planner.js
// Run: node shaddai-buyback-burn-planner.test.js
const assert = require('assert');
const { planBuybackBurn } = require('./shaddai-buyback-burn-planner');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    now: '2026-12-01T17:00:00.000Z',
    budget: { totalUsd: 100000, portionBps: 1000, source: 'creator-rewards' },
    allocation: { liquidityBps: 5000, buybackBps: 3000, burnBps: 2000 },
    caps: {
      maxTotalUsd: 20000, liquidityMaxUsd: 6000, buybackMaxUsd: 4000,
      burnMaxUsd: 3000, periodLabel: 'daily',
    },
    intent: {
      purpose: 'creator-reward-recycling', mandateRef: 'mandate-1',
      maxSlippageBps: 100, burnMechanism: 'contract-burn', burnSource: 'buyback-output',
    },
    market: {
      spotPx: 69.20, twapPx: 69.17, oracleAsOf: '2026-12-01T16:59:30.000Z',
      oracleBlock: 14794725, depthUsdAt1Pct: 500000, poolId: 'pool-a',
    },
    cooldown: { cooldownSeconds: 3600, lastRunAt: '2026-12-01T15:00:00.000Z' },
  };
}

check('clean plan prepares exact buckets and paper intents', () => {
  const r = planBuybackBurn(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'buyback-burn-plan-prepared');
  assert.strictEqual(r.allocatableUsd, 10000);
  assert.deepStrictEqual(r.buckets, { liquidityUsd: 5000, buybackUsd: 3000, burnUsd: 2000 });
  assert.strictEqual(r.paperIntents.length, 3);
  assert.strictEqual(r.estimatedImpactBps, 60);
});

check('buckets sum back to the allocatable portion under rounding', () => {
  const a = clean();
  a.budget = { totalUsd: 99999, portionBps: 777, source: 'creator-rewards' };
  a.allocation = { liquidityBps: 3333, buybackBps: 3333, burnBps: 3334 };
  a.caps = {
    maxTotalUsd: 20000, liquidityMaxUsd: 9000, buybackMaxUsd: 9000,
    burnMaxUsd: 9000, periodLabel: 'daily',
  };
  a.intent.burnSource = 'treasury-holdings';
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, true);
  const sum = r.buckets.liquidityUsd + r.buckets.buybackUsd + r.buckets.burnUsd;
  assert.strictEqual(Math.round(sum * 1e6), Math.round(r.allocatableUsd * 1e6));
});

check('portion above 10000 bps fails closed', () => {
  const a = clean(); a.budget.portionBps = 10001;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('portion-valid'));
});

check('allocation not summing to 10000 fails closed', () => {
  const a = clean(); a.allocation.burnBps = 1000;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('allocation-sums-10000'));
  assert.strictEqual(r.paperIntents, null);
});

check('price-support purpose is rejected outright', () => {
  const a = clean(); a.intent.purpose = 'price-support';
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('purpose-allowed'));
});

check('bucket over its cap blocks the whole plan', () => {
  const a = clean(); a.caps.buybackMaxUsd = 2000;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('buyback-within-cap'));
  assert.strictEqual(r.paperIntents, null);
});

check('allocatable portion over the period cap fails closed', () => {
  const a = clean(); a.caps.maxTotalUsd = 5000;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('allocatable-within-total-cap'));
});

check('stale oracle fails closed', () => {
  const a = clean(); a.market.oracleAsOf = '2026-12-01T16:50:00.000Z';
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('oracle-fresh'));
});

check('spot beyond the TWAP deviation guard fails closed', () => {
  const a = clean(); a.market.spotPx = 71;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('spot-twap-agree'));
});

check('buyback impact above the slippage gate fails closed', () => {
  const a = clean(); a.market.depthUsdAt1Pct = 50000;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('impact-within-gate'));
});

check('slippage gate above the hard ceiling fails closed', () => {
  const a = clean(); a.intent.maxSlippageBps = 600;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('impact-within-gate'));
});

check('active cooldown blocks with remaining time and next eligible time', () => {
  const a = clean(); a.cooldown.lastRunAt = '2026-12-01T16:30:00.000Z';
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('cooldown-clear'));
  assert.strictEqual(r.cooldownRemainingSeconds, 1800);
  assert.strictEqual(r.nextEligibleAt, '2026-12-01T17:30:00.000Z');
});

check('unknown last run time fails closed', () => {
  const a = clean(); delete a.cooldown.lastRunAt;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('cooldown-clear'));
});

check('explicit first run passes the cooldown gate', () => {
  const a = clean(); a.cooldown.lastRunAt = null;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.cooldownRemainingSeconds, 0);
});

check('burn above buyback output fails closed', () => {
  const a = clean();
  a.allocation = { liquidityBps: 2000, buybackBps: 3000, burnBps: 5000 };
  a.caps.burnMaxUsd = 6000;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('burn-source-consistent'));
});

check('burn without a stated mechanism fails closed', () => {
  const a = clean(); delete a.intent.burnMechanism;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('burn-mechanism-known'));
});

check('liquidity bucket without a stated pool fails closed', () => {
  const a = clean(); delete a.market.poolId;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pool-stated'));
});

check('dust buckets fail closed', () => {
  const a = clean();
  a.budget = { totalUsd: 1000, portionBps: 10, source: 'creator-rewards' };
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('dust-free'));
});

check('missing budget source fails closed', () => {
  const a = clean(); delete a.budget.source;
  const r = planBuybackBurn(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('budget-source-stated'));
});

check('empty input fails closed with named blockers', () => {
  const r = planBuybackBurn({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.strictEqual(r.paperIntents, null);
  assert.ok(r.blockers.length >= 10);
});

check('result never claims execution or price support', () => {
  const r = planBuybackBurn(clean());
  assert.ok(/paper allocation plan only/.test(r.execution));
  assert.ok(/no claim about price/.test(r.claims));
  assert.strictEqual(r.label, 'SIM');
  assert.ok(r.paperIntents.every((i) => i.status === 'paper-only'));
});

console.log(passed + ' passed, 0 failed');
