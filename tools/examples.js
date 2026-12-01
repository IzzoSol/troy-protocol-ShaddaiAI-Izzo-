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
