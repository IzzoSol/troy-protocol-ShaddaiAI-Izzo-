'use strict';
// Tests for shaddai-creator-rewards-router.js — run: node tools/shaddai-creator-rewards-router.test.js
const assert = require('node:assert');
const {
  planCreatorRewardsRoute,
  creatorFeeForVolumeQuote,
  CREATOR_FEE_BPS,
  TOTAL_FEE_BPS,
} = require('./shaddai-creator-rewards-router');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

function clean() {
  return {
    accrual: { amountQuote: 10, quoteAsset: 'SOL', proven: true },
    coin: { sharingConfig: false, claimMethod: 'collect_creator_fee_v2' },
    split: { mandateBps: 4000, liquidityBps: 3000, buybackBurnBps: 2000, holdBps: 1000 },
    mandate: {
      active: true, revoked: false, killSwitchEngaged: false,
      maxLeverage: 3, remainingDailyBudgetUsd: 1000,
    },
    custody: { model: 'non-custodial', userSigned: true },
    quotePriceUsd: 100,
  };
}

check('clean inputs prepare an exact route', () => {
  const r = planCreatorRewardsRoute(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'creator-rewards-route-prepared');
  assert.strictEqual(r.legsQuote.mandate, 4);
  assert.strictEqual(r.legsQuote.liquidity, 3);
  assert.strictEqual(r.legsQuote.buybackBurn, 2);
  assert.strictEqual(r.legsQuote.hold, 1);
  assert.strictEqual(r.legsUsd.mandate, 400);
  assert.strictEqual(r.claimMethod, 'collect_creator_fee_v2');
});

check('legs sum back to the accrual exactly', () => {
  const a = clean(); a.accrual.amountQuote = 1.234567;
  const r = planCreatorRewardsRoute(a);
  const sum = Object.values(r.legsQuote).reduce((s, v) => s + v, 0);
  assert.strictEqual(Math.round(sum * 1e6), 1234567);
});

check('creator fee is 0.300 percent of volume', () => {
  assert.strictEqual(CREATOR_FEE_BPS, 30);
  assert.strictEqual(TOTAL_FEE_BPS, 125);
  assert.strictEqual(creatorFeeForVolumeQuote(1000), 3);
  assert.strictEqual(creatorFeeForVolumeQuote('x'), null);
});

check('unproven accrual fails closed', () => {
  const a = clean(); a.accrual.proven = false;
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('accrual-proven'));
  assert.strictEqual(r.legsQuote.mandate, null);
});

check('traded-coin quote asset fails closed', () => {
  const a = clean(); a.accrual.quoteAsset = 'COIN';
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('quote-asset-known'));
});

check('splits not summing to 10000 fail closed', () => {
  const a = clean(); a.split.holdBps = 999;
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('splits-sum-10000'));
});

check('sharing-config coin must claim through Pump Fees', () => {
  const a = clean(); a.coin.sharingConfig = true;
  assert.strictEqual(planCreatorRewardsRoute(a).ok, false);
  a.coin.claimMethod = 'pump-fees';
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.claimMethod, 'pump-fees');
});

check('unknown sharing state fails closed', () => {
  const a = clean(); delete a.coin.sharingConfig;
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('claim-path-valid'));
});

check('mandate leg without an active mandate fails closed', () => {
  const a = clean(); a.mandate.active = false;
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('mandate-active'));
});

check('mandate leg over remaining daily budget fails closed', () => {
  const a = clean(); a.mandate.remainingDailyBudgetUsd = 399;
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('mandate-leg-within-budget'));
});

check('engaged kill switch fails closed', () => {
  const a = clean(); a.mandate.killSwitchEngaged = true;
  assert.strictEqual(planCreatorRewardsRoute(a).ok, false);
});

check('leverage above the 3x Laws ceiling fails closed', () => {
  const a = clean(); a.mandate.maxLeverage = 5;
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('leverage-within-laws'));
});

check('zero mandate leg needs no mandate', () => {
  const a = clean();
  a.split = { mandateBps: 0, liquidityBps: 5000, buybackBurnBps: 3000, holdBps: 2000 };
  delete a.mandate;
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.legsQuote.mandate, 0);
});

check('custody claim fails closed', () => {
  const a = clean(); a.custody = { model: 'custodial', userSigned: true };
  const r = planCreatorRewardsRoute(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('non-custodial'));
  const b = clean(); b.custody.holdsKeys = true;
  assert.strictEqual(planCreatorRewardsRoute(b).ok, false);
});

check('plan states non-custodial and user-signed, execution none', () => {
  const r = planCreatorRewardsRoute(clean());
  assert.ok(/non-custodial/.test(r.custody));
  assert.ok(r.execution.startsWith('none'));
  assert.strictEqual(r.label, 'SIM');
  assert.ok(/shown before any charge/.test(r.costBeforeCharge));
});

check('empty input fails closed with named blockers', () => {
  const r = planCreatorRewardsRoute({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.length >= 5);
  assert.deepStrictEqual(r.claimPlan, []);
});

console.log('\n' + passed + ' passed, 0 failed');
