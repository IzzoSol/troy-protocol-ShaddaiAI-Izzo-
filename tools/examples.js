'use strict';
// Runnable examples for the Shaddai read-only tools.
// Run: node tools/examples.js   (no dependencies, no keys, no network)

const { assessMandateHealth, assessPaperIntentReadiness } = require('./shaddai-mandate-health');
const { assessOracleFreshness } = require('./shaddai-oracle-freshness');

const now = new Date().toISOString();

// 1. Is this mandate healthy enough to prepare a paper intent?
const health = assessMandateHealth({
  mandate: {
    owner: 'owner-1',
    agent: 'agent-1',
    allowedPools: ['pool-a'],
    perTradeCapUsd: 100,
    perDayCapUsd: 250,
    maxSlippageBps: 50,
    drawdownHaltPct: 10,
    drawdownPct: 2,
    spentTodayUsd: 40,
    expiresAt: '2099-01-01T00:00:00.000Z',
    revoked: false,
  },
  oracle: { price: 69.135, asOf: now },
  now,
});
console.log('mandate health:', health.status, '| blockers:', health.blockers.join(', ') || 'none');

// 2. Is this paper intent inside the mandate's caps? (paper only — never an order)
const readiness = assessPaperIntentReadiness({
  mandate: {
    owner: 'owner-1', agent: 'agent-1', allowedPools: ['pool-a'],
    perTradeCapUsd: 100, perDayCapUsd: 250, maxSlippageBps: 50,
    drawdownHaltPct: 10, drawdownPct: 2, spentTodayUsd: 40,
    expiresAt: '2099-01-01T00:00:00.000Z', revoked: false,
  },
  oracle: { price: 69.135, asOf: now },
  intent: { kind: 'trade', pool: 'pool-a', amountUsd: 50, expectedPrice: 69.2 },
  now,
});
console.log('paper intent:', readiness.status);

// 3. Is this price bundle fresh and corroborated across sources?
const freshness = assessOracleFreshness({
  now,
  spot: { price: 69.135, asOf: now, block: 14794725 },
  twap: { price: 69.1, windowSeconds: 3600 },
  secondSource: { price: 69.14 },
});
console.log('oracle freshness:', freshness.status,
  '| spot vs TWAP:', freshness.spotVsTwapBps, 'bps',
  '| spot vs second:', freshness.spotVsSecondBps, 'bps');

// 4. Missing data fails closed — unknown is never dressed up as safe.
const unknown = assessOracleFreshness({ now, spot: {} });
console.log('missing data:', unknown.status, '| blockers:', unknown.blockers.join(', '));

// 5. Builder-fee readiness: eligible builder, capped fee, exact quote.
const { assessBuilderFee } = require('./shaddai-builder-fee');
const builderFee = assessBuilderFee({
  builder: { accountValueUsd: 250, accountMode: 'standard' },
  approval: { signedByMainWallet: true, active: true, activeApprovals: 2, maxFeeBps: 5 },
  order: { market: 'perp', side: 'buy', feeBps: 3, notionalUsd: 1000 },
});
console.log('builder fee:', builderFee.status, '| fee $' + builderFee.feeUsd);

// 6. Mandate risk: leverage, liquidation buffer, daily circuit breaker.
const { assessMandateRisk } = require('./shaddai-mandate-risk');
const risk = assessMandateRisk({
  position: { equityUsd: 1000, notionalUsd: 2000, markPx: 100, liquidationPx: 70, fundingRateBpsPerHour: 1 },
  mandate: { dailyCapUsd: 500, dailyUsedUsd: 100 },
});
console.log('mandate risk:', risk.grade, '| leverage', risk.leverage + 'x',
  '| liquidation buffer', risk.liquidationBufferBps, 'bps');

// 7. TWAP plan: slice a large order inside the impact ceiling.
const { planTwapSlices } = require('./shaddai-twap-planner');
const twap = planTwapSlices({
  intent: { totalUsd: 10000, slices: 10, durationSeconds: 3600, maxDeviationBps: 100 },
  market: { depthUsdAt1Pct: 500000, twapPx: 69.17, spotPx: 69.20 },
});
console.log('twap plan:', twap.status, '|', twap.schedule.length, 'slices of $' + twap.sliceUsd);

// 8. Dynamic fee: calm resting spread, directional widening on volatility.
const { assessDynamicFee } = require('./shaddai-dynamic-fee');
const dynFee = assessDynamicFee({
  poolConfig: { restingFeePips: 3000, proven: true },
  recentMoves: { upMoveBps: 110, downMoveBps: 8, windowSeconds: 300 },
});
console.log('dynamic fee:', dynFee.regime, '| up', dynFee.upFeePips, 'pips | down', dynFee.downFeePips, 'pips');

// 9. Feed monitor: heartbeat, deviation, and confidence in one grade.
const { assessFeedHealth } = require('./shaddai-feed-monitor');
const feed = assessFeedHealth({ feed: { price: 69.135, ageSeconds: 4, referencePrice: 69.17, confidenceBps: 12 } });
console.log('feed health:', feed.status, '| alert:', feed.alert);

// 10. Lane eligibility: may this mandate use the agent lane right now?
const { assessLaneEligibility } = require('./shaddai-lane-eligibility');
const lane = assessLaneEligibility({
  nowSeconds: 1000,
  account: {
    address: '0x6f043507729D617c78235dE20Bd4812b44be5E46', existsOnchain: true,
    laneAuthorized: true, revoked: false, expiresAtSeconds: 2000,
    dailyCapUsd: 500, dailyUsedUsd: 100,
  },
  action: { kind: 'swap', amountUsd: 250 },
});
console.log('lane eligibility:', lane.status, '| remaining budget $' + lane.remainingBudgetUsd);

// 11. Lane fee comparison: how the saving scales, and which pool is cheapest.
const { assessLaneFeeCompare, rankLanePools } = require('./shaddai-lane-fee-compare');
const compare = assessLaneFeeCompare({
  amountsUsd: [100, 1000, 10000],
  poolConfig: { baseFeePips: 3000, agentFeePips: 1500, proven: true },
});
console.log('lane fee compare:', compare.status, '| total saving $' + compare.totals.savingUsd, 'across', compare.rows.length, 'sizes');
const ranking = rankLanePools({
  amountUsd: 10000,
  pools: [
    { id: 'pool-b', baseFeePips: 3000, agentFeePips: 2000, proven: true },
    { id: 'pool-a', baseFeePips: 3000, agentFeePips: 1500, proven: true },
  ],
});
console.log('lane pool ranking:', ranking.status, '| cheapest:', ranking.cheapestPoolId);

// 12. TWAP window: the average is quoted only when the window is covered.
const { assessTwapWindow } = require('./shaddai-twap-window');
const windowRead = assessTwapWindow({
  nowSeconds: 10000,
  windowSeconds: 3600,
  observations: [
    { price: 100, timestampSeconds: 6400 }, { price: 102, timestampSeconds: 7000 },
    { price: 104, timestampSeconds: 7600 }, { price: 106, timestampSeconds: 8200 },
    { price: 108, timestampSeconds: 8800 }, { price: 110, timestampSeconds: 9400 },
    { price: 110, timestampSeconds: 10000 },
  ],
});
console.log('twap window:', windowRead.status, '| TWAP', windowRead.twapPrice, '| coverage', windowRead.coverageBps, 'bps');

// 13. Code presence: LIVE is earned with a block anchor and a fresh timestamp.
const { assessCodePresence } = require('./shaddai-code-presence');
const presence = assessCodePresence({
  chainId: 99901, block: 14794725, source: 'live-rpc',
  checkedAt: now, now,
  contracts: [
    { name: 'AgentLaneHook', address: '0x6f043507729D617c78235dE20Bd4812b44be5E46', codeHex: '0x60016002', expectedBytes: 4 },
  ],
});
console.log('code presence:', presence.status, '| label:', presence.label);

// 14. Freshness grade: the worst required read sets the bundle grade.
const { assessFreshnessGrade } = require('./shaddai-freshness-grade');
const grade = assessFreshnessGrade({
  now,
  reads: [
    { name: 'oracle', asOf: now, block: 14794725 },
    { name: 'twap', asOf: now, block: 14794720 },
  ],
});
console.log('freshness grade:', grade.status, '| grade:', grade.overallGrade, '| score:', grade.score);
