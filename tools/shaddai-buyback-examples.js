'use strict';
// Runnable examples for the Lane 5 buyback/burn + launchpad tools.
// Run: node examples.js   (no dependencies, no keys, no network)

const { planBuybackBurn } = require('./shaddai-buyback-burn-planner');
const { assessLaunchpadReadiness } = require('./shaddai-launchpad-readiness');

const now = new Date().toISOString();
const freshOracleAsOf = new Date(Date.now() - 30_000).toISOString();

// 1. Allocate 10% of a stated creator-reward budget across liquidity,
//    buyback, and burn buckets — paper intents only, never orders.
const plan = planBuybackBurn({
  now,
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
    spotPx: 69.20, twapPx: 69.17, oracleAsOf: freshOracleAsOf,
    oracleBlock: 14794725, depthUsdAt1Pct: 500000, poolId: 'pool-a',
  },
  cooldown: { cooldownSeconds: 3600, lastRunAt: null },
});
console.log('buyback/burn plan:', plan.status,
  '| buckets:', JSON.stringify(plan.buckets),
  '| impact:', plan.estimatedImpactBps, 'bps');
console.log('paper intents:', plan.paperIntents.map((i) => i.action + ' $' + i.usd).join(', '));

// 2. A stale oracle blocks the same plan — unknown is never dressed up as safe.
const stale = planBuybackBurn({
  now,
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
    spotPx: 69.20, twapPx: 69.17,
    oracleAsOf: new Date(Date.now() - 600_000).toISOString(),
    oracleBlock: 14794725, depthUsdAt1Pct: 500000, poolId: 'pool-a',
  },
  cooldown: { cooldownSeconds: 3600, lastRunAt: null },
});
console.log('stale oracle:', stale.status, '| blockers:', stale.blockers.join(', '));

// 3. Grade a launcher integration for mandate-aware paper readiness.
const readiness = assessLaunchpadReadiness({
  launcher: { name: 'Troy Launcher', version: '0.1.0' },
  pool: {
    baseAsset: 'TROY', quoteAsset: 'HYPE', feeTierBps: 30,
    rangeModel: 'concentrated', tickSpacing: 60,
    initialLiquidityUsd: 50000, creatorRef: 'creator-1',
  },
  fees: {
    feeLane: 'mandate', builderFeeBps: 25, feeRecipientRef: 'fee-1',
    feeSplit: { creatorBps: 5000, protocolBps: 2000, lpBps: 3000 },
  },
  mandateHooks: {
    mandateRequired: true, capCheckHook: true,
    expiryCheckHook: true, revocationCheckHook: true,
  },
  oracle: {
    source: 'elysium-oracle', maxAgeMs: 60000, twapWindowSeconds: 3600,
    maxDeviationBps: 50, secondSource: 'second-reader',
  },
  disclosure: {
    riskText: 'This is an unaudited paper integration. Tokens can lose value; no outcome is promised.',
    unauditedStated: true, simLabelAcknowledged: true,
  },
  license: {
    upstreamLicense: 'BSL-1.1', attributionPreserved: true,
    changeDate: '2028-11-27', originalCodeOnly: true, productionUseClaimed: false,
  },
});
console.log('launchpad readiness:', readiness.status,
  '| checklist:', readiness.checklist.passed + '/' + readiness.checklist.total);

// 4. Outcome-promise copy in the disclosure grades the integration not-ready.
const hyped = assessLaunchpadReadiness({
  launcher: { name: 'Troy Launcher', version: '0.1.0' },
  disclosure: {
    riskText: 'This is an unaudited paper integration. Tokens can lose value; no outcome is promised.',
    marketingText: 'Guaranteed returns for early buyers.',
    unauditedStated: true, simLabelAcknowledged: true,
  },
});
console.log('hyped disclosure:', hyped.status,
  '| blockers include:', hyped.blockers.includes('disclosure-no-outcome-claim')
    ? 'disclosure-no-outcome-claim' : 'other');
