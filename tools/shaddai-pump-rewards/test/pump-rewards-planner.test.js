'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { planPumpRewardsRoute, BLOCKER } = require('../src/pump-rewards-planner');

const NOW = Date.parse('2026-12-01T17:00:00Z');
function base() {
  return {
    now: NOW,
    sources: [
      { type: 'creator_fee', received: true, amount: 2.5, asset: 'SOL', venue: 'bonding_curve', sharingConfigStatus: 'absent' },
      { type: 'callout', received: true, amount: 40, asset: 'USDC' },
    ],
    destinationSurface: 'Elysium',
    routeQuote: { inputAmount: 2.5, minimumReceived: 2.41, receivedAsset: 'HYPE', feeAsset: 'SOL', expiresAt: NOW + 120000, legs: [{ type: 'swap', from: 'SOL', to: 'USDC', fee: 0.01 }, { type: 'bridge', from: 'Solana', to: 'Elysium', fee: 0.02 }] },
    mandate: { perTradeCapUsd: 500, dailyCapUsd: 1000, spentTodayUsd: 100, leverageCap: 3, maxImpactPct: 5, maxSlippageBps: 100, allowedAssets: ['HYPE'], allowedPools: ['HYPE/USDC'], expiresAt: NOW + 86400000, revoked: false, killSwitchEngaged: false, userRestricted: false, eligibilityKnown: true },
    intent: { kind: 'trade', asset: 'HYPE', pool: 'HYPE/USDC', side: 'buy', amountUsd: 200, leverage: 2, priceImpactPct: 1.2, expectedPrice: 25.1, oraclePrice: 25, oracleAsOf: NOW - 5000, laneFeeBps: 30 },
    costAcknowledged: true,
  };
}
const codes = r => r.blockers.map(b => b.code);

test('1 happy path: paper plan ready, user signs every leg, no custody', () => {
  const r = planPumpRewardsRoute(base());
  assert.equal(r.ok, true); assert.equal(r.status, 'paper_plan_ready');
  assert.equal(r.totalReceived, 42.5);
  assert.equal(r.plan.route.minimumReceived, 2.41);
  assert.equal(r.plan.route.destinationSurface, 'Elysium');
  assert.ok(r.plan.route.legs.every(l => l.signer === 'user_wallet_only' && l.shaddaiSigns === false));
  assert.equal(r.plan.unsignedIntent.unsigned, true);
  assert.equal(r.shaddaiSigns, false); assert.equal(r.custody, 'none');
  assert.equal(r.plan.claimSteps[0].instruction, 'collect_creator_fee_v2');
});

test('2 forecast/expected rewards blocked', () => {
  const i = base(); i.sources = [{ type: 'callout', received: false, expected: true, amount: 100, asset: 'USDC' }];
  const r = planPumpRewardsRoute(i);
  assert.equal(r.ok, false); assert.ok(codes(r).includes(BLOCKER.FORECAST_REWARDS_BLOCKED)); assert.equal(r.totalReceived, 0);
});

test('3 sharing_config unknown fails closed', () => {
  const i = base(); i.sources[0].sharingConfigStatus = 'unknown';
  const r = planPumpRewardsRoute(i);
  assert.ok(codes(r).includes(BLOCKER.SHARING_CONFIG_UNKNOWN));
});

test('4 sharing_config present routes to Pump Fees branch', () => {
  const i = base(); i.sources[0].sharingConfigStatus = 'present';
  const r = planPumpRewardsRoute(i);
  assert.equal(r.ok, true); assert.equal(r.plan.claimSteps[0].branch, 'pump_fees'); assert.equal(r.plan.claimSteps[0].instruction, null);
});

test('5 AMM venue uses collect_coin_creator_fee', () => {
  const i = base(); i.sources[0].venue = 'amm';
  const r = planPumpRewardsRoute(i);
  assert.equal(r.plan.claimSteps[0].instruction, 'collect_coin_creator_fee');
});

test('6 stale quote blocked', () => {
  const i = base(); i.routeQuote.expiresAt = NOW - 1;
  assert.ok(codes(planPumpRewardsRoute(i)).includes(BLOCKER.STALE_QUOTE));
});

test('7 missing minimumReceived blocked', () => {
  const i = base(); delete i.routeQuote.minimumReceived;
  assert.ok(codes(planPumpRewardsRoute(i)).includes(BLOCKER.MISSING_MINIMUM_RECEIVED));
});

test('8 invalid destination blocked', () => {
  const i = base(); i.destinationSurface = 'Solana';
  assert.ok(codes(planPumpRewardsRoute(i)).includes(BLOCKER.INVALID_DESTINATION));
});

test('9 route input exceeding received funds blocked', () => {
  const i = base(); i.routeQuote.inputAmount = 999;
  assert.ok(codes(planPumpRewardsRoute(i)).includes(BLOCKER.ROUTE_EXCEEDS_RECEIVED));
});

test('10 unknown eligibility blocks leverage with named blocker', () => {
  const i = base(); i.mandate.eligibilityKnown = false; i.intent.leverage = 2;
  const r = planPumpRewardsRoute(i);
  assert.ok(codes(r).includes(BLOCKER.RESTRICTED_OR_UNKNOWN));
  assert.ok(codes(r).includes(BLOCKER.LEVERAGE_ELIGIBILITY_UNKNOWN));
});

test('11 restricted user fails closed', () => {
  const i = base(); i.mandate.userRestricted = true; i.intent.leverage = 1;
  assert.ok(codes(planPumpRewardsRoute(i)).includes(BLOCKER.RESTRICTED_OR_UNKNOWN));
});

test('12 leverage above 3x refused, never clamped', () => {
  const i = base(); i.intent.leverage = 5;
  const r = planPumpRewardsRoute(i);
  assert.ok(codes(r).includes(BLOCKER.LEVERAGE_CAP)); assert.equal(r.plan, null);
});

test('13 price impact above 5% blocked', () => {
  const i = base(); i.intent.priceImpactPct = 6;
  assert.ok(codes(planPumpRewardsRoute(i)).includes(BLOCKER.IMPACT_CAP));
});

test('14 kill switch halts planning', () => {
  const i = base(); i.mandate.killSwitchEngaged = true;
  assert.ok(codes(planPumpRewardsRoute(i)).includes(BLOCKER.KILL_SWITCH));
});

test('15 per-trade and daily caps enforced', () => {
  const i = base(); i.intent.amountUsd = 600;
  const r = planPumpRewardsRoute(i);
  assert.ok(codes(r).includes(BLOCKER.PER_TRADE_CAP));
  const j = base(); j.mandate.spentTodayUsd = 900; j.intent.amountUsd = 200;
  assert.ok(codes(planPumpRewardsRoute(j)).includes(BLOCKER.DAILY_CAP));
});

test('16 cost-before-charge: unacknowledged cost blocks readiness but cost is shown', () => {
  const i = base(); i.costAcknowledged = false;
  const r = planPumpRewardsRoute(i);
  assert.equal(r.ok, false); assert.ok(codes(r).includes(BLOCKER.COST_NOT_ACKNOWLEDGED));
  assert.ok(r.costEstimate && r.costEstimate.shownBeforeCharge === true && r.costEstimate.totalEstimatedCostUsd > 0);
});

test('17 stale oracle fails closed', () => {
  const i = base(); i.intent.oracleAsOf = NOW - 120000;
  assert.ok(codes(planPumpRewardsRoute(i)).includes(BLOCKER.ORACLE_STALE));
});

test('18 refusal log mirrors every blocker with sequence; withdrawal intent refused', () => {
  const i = base(); i.intent.kind = 'withdraw'; i.mandate.killSwitchEngaged = true;
  const r = planPumpRewardsRoute(i);
  assert.equal(r.refusalLog.length, r.blockers.length);
  assert.equal(r.refusalLog[0].seq, 1);
  assert.ok(codes(r).includes(BLOCKER.INVALID_INTENT));
  assert.ok(codes(r).includes(BLOCKER.KILL_SWITCH));
});
