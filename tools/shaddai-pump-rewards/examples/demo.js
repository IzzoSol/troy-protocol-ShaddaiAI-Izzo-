'use strict';
// Paper demo — SIM only. No keys, no signing, no live trades.
const { planPumpRewardsRoute } = require('../src/pump-rewards-planner');
const now = Date.now();
const result = planPumpRewardsRoute({
  now,
  sources: [
    { type: 'creator_fee', received: true, amount: 2.5, asset: 'SOL', venue: 'bonding_curve', sharingConfigStatus: 'absent' },
    { type: 'callout', received: true, amount: 40, asset: 'USDC' },
  ],
  destinationSurface: 'Elysium',
  routeQuote: { inputAmount: 2.5, minimumReceived: 2.41, receivedAsset: 'HYPE', feeAsset: 'SOL', expiresAt: now + 120000, legs: [{ type: 'swap', from: 'SOL', to: 'USDC', fee: 0.01 }, { type: 'bridge', from: 'Solana', to: 'Elysium', fee: 0.02 }] },
  mandate: { perTradeCapUsd: 500, dailyCapUsd: 1000, spentTodayUsd: 100, leverageCap: 3, maxImpactPct: 5, maxSlippageBps: 100, allowedAssets: ['HYPE'], allowedPools: ['HYPE/USDC'], expiresAt: now + 86400000, revoked: false, killSwitchEngaged: false, userRestricted: false, eligibilityKnown: true },
  intent: { kind: 'trade', asset: 'HYPE', pool: 'HYPE/USDC', side: 'buy', amountUsd: 200, leverage: 2, priceImpactPct: 1.2, expectedPrice: 25.1, oraclePrice: 25, oracleAsOf: now - 5000, laneFeeBps: 30 },
  costAcknowledged: true,
});
console.log(JSON.stringify(result, null, 2));
