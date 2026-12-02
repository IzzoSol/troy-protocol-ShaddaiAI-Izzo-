'use strict';
// Tests for shaddai-launcher-liquidity.js
// Run: node shaddai-launcher-liquidity.test.js
const assert = require('assert');
const {
  planLauncherLiquidity,
  simulateLpVsHold,
  estimateExitCost,
} = require('./shaddai-launcher-liquidity');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}
function approx(actual, expected, tolerance, label) {
  assert.ok(Math.abs(actual - expected) <= tolerance,
    label + ': expected ~' + expected + ', got ' + actual);
}

const NOW = '2026-12-01T12:00:00.000Z';

function clean() {
  return {
    now: NOW,
    proposal: {
      poolId: 'pool-a',
      capitalUsd: 10000,
      entryPrice: 100,
      rangeMode: 'concentrated',
      rangeLowerPrice: 80,
      rangeUpperPrice: 125,
      horizonDays: 30,
      targetDepthUsd: 50000,
      existingDepthUsd: 45000,
      scenarioPriceMultipliers: [0.5, 0.8, 1, 1.25, 2],
      ilBudgetPct: 35,
      feeAssumptions: {
        feeBps: 30,
        dailyVolumeUsd: 200000,
        existingPoolTvlUsd: 90000,
        inRangeFraction: 0.8,
      },
      exitAssumptions: {
        gasUsd: 5,
        slippageBps: 20,
        unwindFeeBps: 10,
        exitBudgetPct: 1,
      },
    },
    mandate: {
      owner: 'owner-1',
      agent: 'agent-1',
      allowedPools: ['pool-a'],
      capitalCapUsd: 20000,
      perDayCapUsd: 50000,
      spentTodayUsd: 0,
      maxPoolSharePct: 25,
      maxSlippageBps: 50,
      drawdownHaltPct: 10,
      drawdownPct: 2,
      expiresAt: '2027-06-01T00:00:00.000Z',
      revoked: false,
    },
    oracle: { price: 100.2, asOf: NOW },
  };
}

check('clean concentrated proposal is paper-ready with a plan', () => {
  const r = planLauncherLiquidity(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'paper-ready');
  assert.strictEqual(r.label, 'SIM');
  assert.ok(r.plan !== null);
  assert.strictEqual(r.plan.capitalUsd, 10000);
  assert.strictEqual(r.blockers.length, 0);
  assert.strictEqual(r.refusals.length, 0);
});

check('result never claims keys, signing, custody, or live LP', () => {
  const r = planLauncherLiquidity(clean());
  assert.ok(/no keys, no signing, no custody, no live LP/.test(r.execution));
});

check('scenario at multiplier 1 has zero IL', () => {
  const r = planLauncherLiquidity(clean());
  const atEntry = r.simulation.scenarios.find((s) => s.priceMultiplier === 1);
  approx(atEntry.lpValueUsd, 10000, 0.01, 'lp at entry');
  approx(atEntry.holdValueUsd, 10000, 0.01, 'hold at entry');
  approx(atEntry.ilLossPct, 0, 0.01, 'il at entry');
  assert.strictEqual(atEntry.inRange, true);
});

check('full-range math matches the closed form', () => {
  const up = simulateLpVsHold({ capitalUsd: 10000, entryPrice: 100, rangeMode: 'full', priceMultiplier: 4 });
  approx(up.lpValueUsd, 20000, 0.01, 'full lp at 4x');
  approx(up.holdValueUsd, 25000, 0.01, 'full hold at 4x');
  approx(up.ilLossPct, 20, 0.01, 'full il at 4x');
  const down = simulateLpVsHold({ capitalUsd: 10000, entryPrice: 100, rangeMode: 'full', priceMultiplier: 0.25 });
  approx(down.lpValueUsd, 5000, 0.01, 'full lp at 0.25x');
  approx(down.holdValueUsd, 6250, 0.01, 'full hold at 0.25x');
  approx(down.ilLossPct, 20, 0.01, 'full il at 0.25x');
});

check('concentrated upside beyond the range sits in quote only', () => {
  const sim = simulateLpVsHold({
    capitalUsd: 10000, entryPrice: 100, rangeMode: 'concentrated',
    rangeLowerPrice: 80, rangeUpperPrice: 125, priceMultiplier: 2,
  });
  approx(sim.holdValueUsd, 15000, 0.5, 'hold at 2x');
  approx(sim.ilLossPct, 29.39, 0.05, 'concentrated il at 2x');
  assert.ok(sim.lpValueUsd < sim.holdValueUsd);
  assert.strictEqual(sim.inRange, false);
});

check('concentrated downside beyond the range sits in base only', () => {
  const sim = simulateLpVsHold({
    capitalUsd: 10000, entryPrice: 100, rangeMode: 'concentrated',
    rangeLowerPrice: 80, rangeUpperPrice: 125, priceMultiplier: 0.5,
  });
  approx(sim.holdValueUsd, 7500, 0.5, 'hold at 0.5x');
  approx(sim.ilLossPct, 29.39, 0.05, 'concentrated il at 0.5x');
  assert.strictEqual(sim.inRange, false);
});

check('exit-cost estimate is gas plus slippage and unwind fee', () => {
  assert.strictEqual(estimateExitCost({ lpValueUsd: 10000, gasUsd: 5, slippageBps: 20, unwindFeeBps: 10 }), 35);
  assert.strictEqual(estimateExitCost({ lpValueUsd: 10000, gasUsd: 5, slippageBps: 20 }), null);
});

check('fee income uses capital share and the in-range haircut', () => {
  const r = planLauncherLiquidity(clean());
  // 200000 * 0.30% * 10% share * 30 days * 0.8 in-range = 1440
  assert.strictEqual(r.simulation.feeIncomeUsd, 1440);
  assert.strictEqual(r.simulation.poolSharePct, 10);
  assert.strictEqual(r.simulation.exitCostAtEntryUsd, 35);
  approx(r.simulation.exitCostPctAtEntry, 0.35, 0.001, 'exit pct');
  assert.strictEqual(r.simulation.depthAfterUsd, 55000);
});

check('worst scenario drives the IL budget gate', () => {
  const r = planLauncherLiquidity(clean());
  approx(r.simulation.worstIlLossPct, 29.39, 0.05, 'worst il');
  assert.ok([0.5, 2].includes(r.simulation.worstScenarioMultiplier));
  const tight = clean(); tight.proposal.ilBudgetPct = 10;
  const blocked = planLauncherLiquidity(tight);
  assert.strictEqual(blocked.ok, false);
  assert.ok(blocked.blockers.includes('il-within-budget'));
  assert.strictEqual(blocked.plan, null);
});

check('warnings are named but do not block a compliant plan', () => {
  const r = planLauncherLiquidity(clean());
  assert.strictEqual(r.ok, true);
  assert.ok(r.warnings.includes('net-vs-hold-at-worst'));
});

check('capital above the per-pool cap is refused with a reason', () => {
  const a = clean(); a.proposal.capitalUsd = 25000;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('capital-within-cap'));
  const refusal = r.refusals.find((x) => x.name === 'capital-within-cap');
  assert.ok(refusal && refusal.reason.length > 0);
});

check('capital beyond the remaining day cap is refused', () => {
  const a = clean(); a.mandate.spentTodayUsd = 45000;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('capital-within-day-cap'));
});

check('pool outside the allowlist is refused', () => {
  const a = clean(); a.proposal.poolId = 'pool-b';
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pool-allowed'));
});

check('revoked or unknown-revocation mandate fails closed', () => {
  const a = clean(); a.mandate.revoked = true;
  assert.ok(planLauncherLiquidity(a).blockers.includes('not-revoked'));
  const b = clean(); delete b.mandate.revoked;
  assert.ok(planLauncherLiquidity(b).blockers.includes('not-revoked'));
});

check('stale oracle blocks the plan', () => {
  const a = clean(); a.oracle.asOf = '2026-12-01T11:00:00.000Z';
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('oracle-fresh'));
});

check('entry far from the oracle blocks the plan', () => {
  const a = clean(); a.oracle.price = 110;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('entry-vs-oracle-within-slippage'));
});

check('mandate expiring before the horizon end blocks the plan', () => {
  const a = clean(); a.mandate.expiresAt = '2026-12-11T12:00:00.000Z';
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('mandate-covers-horizon'));
});

check('unmet depth target blocks the plan', () => {
  const a = clean(); a.proposal.targetDepthUsd = 100000;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('depth-target-met'));
});

check('entry outside the range fails closed with no simulation', () => {
  const a = clean(); a.proposal.rangeLowerPrice = 110;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('range-valid'));
  assert.strictEqual(r.simulation, null);
});

check('hairline range fails the width guard', () => {
  const a = clean(); a.proposal.rangeLowerPrice = 99.5; a.proposal.rangeUpperPrice = 100.5;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('range-width-sane'));
});

check('one-sided scenarios fail closed', () => {
  const a = clean(); a.proposal.scenarioPriceMultipliers = [1, 1.25, 2];
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('scenarios-valid'));
  assert.strictEqual(r.simulation, null);
});

check('missing fee assumptions fail closed', () => {
  const a = clean(); delete a.proposal.feeAssumptions.dailyVolumeUsd;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('fee-assumptions-known'));
  assert.strictEqual(r.simulation, null);
});

check('exit cost above the exit budget blocks the plan', () => {
  const a = clean(); a.proposal.exitAssumptions.exitBudgetPct = 0.1;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('exit-cost-within-budget'));
});

check('pool share above the mandate cap blocks the plan', () => {
  const a = clean(); a.proposal.feeAssumptions.existingPoolTvlUsd = 10000;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pool-share-within-cap'));
});

check('full-range variant is paper-ready without range bounds', () => {
  const a = clean();
  a.proposal.rangeMode = 'full';
  delete a.proposal.rangeLowerPrice;
  delete a.proposal.rangeUpperPrice;
  delete a.proposal.feeAssumptions.inRangeFraction;
  const r = planLauncherLiquidity(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.plan.rangeLowerPrice, null);
  approx(r.simulation.worstIlLossPct, 5.72, 0.05, 'full-range worst il');
});

check('simulation helper refuses indescribable positions', () => {
  assert.strictEqual(simulateLpVsHold({ capitalUsd: 0, entryPrice: 100, rangeMode: 'full', priceMultiplier: 2 }), null);
  assert.strictEqual(simulateLpVsHold({
    capitalUsd: 10000, entryPrice: 100, rangeMode: 'concentrated',
    rangeLowerPrice: 110, rangeUpperPrice: 125, priceMultiplier: 2,
  }), null);
  assert.strictEqual(simulateLpVsHold({ capitalUsd: 10000, entryPrice: 100, rangeMode: 'mystery', priceMultiplier: 2 }), null);
});

check('empty input fails closed with named blockers', () => {
  const r = planLauncherLiquidity({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'blocked');
  assert.strictEqual(r.simulation, null);
  assert.strictEqual(r.plan, null);
  assert.ok(r.blockers.length >= 8);
  assert.strictEqual(r.refusals.length, r.blockers.length);
});

console.log(passed + ' passed, 0 failed');
