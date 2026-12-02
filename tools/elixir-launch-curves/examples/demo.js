'use strict';

/**
 * Elixir launch-curve demo (SIM / PROPOSAL, paper only).
 * Runs one bonding-curve graduation simulation and one LBP weight-decay
 * simulation with illustrative PROPOSAL numbers. Nothing launches.
 */

const { simulateBondingCurve, simulateLbp } = require('../src/index');

const curve = simulateBondingCurve({
  config: {
    virtualQuoteReserve: 10,
    virtualTokenReserve: 1000,
    totalSupply: 1000,
    curveSupply: 800,
    graduationQuoteTarget: 25, // PROPOSAL — Israel decision, not a default
    lpTreatment: 'lock', // PROPOSAL
    baseFeeBps: 100,
    earlyFeeBps: 500,
    earlyWindowSeconds: 300,
    creatorFeeShareBps: 5000,
    perWalletCapQuote: 15,
    cooldownSeconds: 60,
  },
  trades: [
    { wallet: 'alice', side: 'buy', amount: 10, t: 0 },
    { wallet: 'alice', side: 'buy', amount: 10, t: 30 }, // cooldown + cap refusal
    { wallet: 'bob', side: 'buy', amount: 14, t: 120 },
    { wallet: 'carol', side: 'buy', amount: 5, t: 400 },
  ],
});

console.log('=== Elixir bonding curve (SIM) ===');
console.log(JSON.stringify({
  status: curve.status,
  initialPrice: curve.initialPrice,
  finalPrice: curve.finalPrice,
  graduated: curve.graduated,
  graduation: curve.graduation,
  creatorFeesAccrued: curve.creatorFeesAccrued,
  executedTrades: curve.executedTrades,
  refusalLog: curve.refusalLog,
}, null, 2));

const lbp = simulateLbp({
  config: {
    tokenBalance: 1000,
    quoteBalance: 100,
    startTokenWeight: 0.9, // PROPOSAL
    endTokenWeight: 0.5, // PROPOSAL
    startTime: 0,
    endTime: 1000,
    feeBps: 50,
    swapsEnabled: true,
    perWalletCapQuote: 25,
    numSamples: 6,
  },
  trades: [
    { wallet: 'alice', quoteIn: 10, t: 0 },
    { wallet: 'bob', quoteIn: 10, t: 500 },
    { wallet: 'alice', quoteIn: 20, t: 900 }, // wallet-cap refusal
  ],
});

console.log('=== Elixir LBP (SIM) ===');
console.log(JSON.stringify({
  status: lbp.status,
  startPrice: lbp.startPrice,
  endPriceNoTrade: lbp.endPriceNoTrade,
  endPriceWithTrades: lbp.endPriceWithTrades,
  weightSchedule: lbp.weightSchedule,
  totalQuoteRaised: lbp.totalQuoteRaised,
  totalTokensSold: lbp.totalTokensSold,
  executedTrades: lbp.executedTrades,
  refusalLog: lbp.refusalLog,
}, null, 2));
