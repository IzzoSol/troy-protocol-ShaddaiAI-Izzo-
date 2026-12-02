'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { simulateLbp, invariant } = require('../src/lbp');

function closeTo(actual, expected, relEps = 1e-9) {
  const tol = relEps * Math.max(1, Math.abs(expected));
  assert.ok(Math.abs(actual - expected) <= tol,
    `expected ${actual} to be within ${tol} of ${expected}`);
}

function baseConfig(overrides = {}) {
  return {
    tokenBalance: 1000,
    quoteBalance: 100,
    startTokenWeight: 0.9,
    endTokenWeight: 0.5,
    startTime: 0,
    endTime: 1000,
    feeBps: 0,
    swapsEnabled: true,
    numSamples: 11,
    ...overrides,
  };
}

test('no-trade path: price falls 0.9 to 0.1 with midpoint weight 0.7', () => {
  const r = simulateLbp({ config: baseConfig() });
  assert.equal(r.status, 'simulated');
  assert.equal(r.label, 'SIM');
  closeTo(r.startPrice, 0.9);
  closeTo(r.endPriceNoTrade, 0.1);
  closeTo(r.weightSchedule[5].tokenWeight, 0.7);
  closeTo(r.weightSchedule[5].spotPriceNoTrade, (100 / 0.3) / (1000 / 0.7));
  assert.equal(r.execution.executed, false);
});

test('swap math: 10 quote at start weight buys about 10.53 tokens', () => {
  const r = simulateLbp({
    config: baseConfig(),
    trades: [{ wallet: 'a', quoteIn: 10, t: 0 }],
  });
  assert.equal(r.executedTrades.length, 1);
  closeTo(r.executedTrades[0].spotPriceBefore, 0.9);
  assert.ok(Math.abs(r.executedTrades[0].tokensOut - 10.53) < 0.01,
    `tokensOut ${r.executedTrades[0].tokensOut} should be about 10.53`);
});

test('weighted invariant is preserved by a zero-fee swap', () => {
  const r = simulateLbp({
    config: baseConfig(),
    trades: [{ wallet: 'a', quoteIn: 10, t: 0 }],
  });
  const before = invariant(1000, 100, 0.9);
  const after = invariant(r.finalTokenBalance, r.finalQuoteBalance, 0.9);
  closeTo(after, before, 1e-9);
});

test('fee reduces the effective input and accrues separately', () => {
  const noFee = simulateLbp({
    config: baseConfig(),
    trades: [{ wallet: 'a', quoteIn: 10, t: 0 }],
  });
  const withFee = simulateLbp({
    config: baseConfig({ feeBps: 100 }),
    trades: [{ wallet: 'a', quoteIn: 10, t: 0 }],
  });
  closeTo(withFee.executedTrades[0].fee, 0.1);
  closeTo(withFee.totalFees, 0.1);
  assert.ok(withFee.executedTrades[0].tokensOut < noFee.executedTrades[0].tokensOut);
  closeTo(withFee.finalQuoteBalance, 109.9);
});

test('a trade before the sale start is refused', () => {
  const r = simulateLbp({
    config: baseConfig({ startTime: 100, endTime: 1100 }),
    trades: [{ wallet: 'a', quoteIn: 10, t: 50 }],
  });
  assert.equal(r.executedTrades.length, 0);
  assert.equal(r.refusalLog[0].code, 'TRADE_BEFORE_START');
});

test('a trade after the sale end is refused', () => {
  const r = simulateLbp({
    config: baseConfig(),
    trades: [{ wallet: 'a', quoteIn: 10, t: 1001 }],
  });
  assert.equal(r.executedTrades.length, 0);
  assert.equal(r.refusalLog[0].code, 'TRADE_AFTER_END');
});

test('paused swaps refuse trades but the price path still computes', () => {
  const r = simulateLbp({
    config: baseConfig({ swapsEnabled: false }),
    trades: [{ wallet: 'a', quoteIn: 10, t: 0 }],
  });
  assert.equal(r.status, 'simulated');
  assert.equal(r.executedTrades.length, 0);
  assert.equal(r.refusalLog[0].code, 'SWAPS_PAUSED');
  assert.equal(r.weightSchedule.length, 11);
});

test('an unset swaps state is blocked, never assumed on', () => {
  const cfg = baseConfig();
  delete cfg.swapsEnabled;
  const r = simulateLbp({ config: cfg });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'SWAPS_STATE_UNSET'));
});

test('a weight path that does not fall in price is blocked', () => {
  const r = simulateLbp({ config: baseConfig({ endTokenWeight: 0.95 }) });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'WEIGHT_PATH_NOT_FALLING_PRICE'));
});

test('weights outside the 1%-99% bounds are blocked', () => {
  const r = simulateLbp({ config: baseConfig({ startTokenWeight: 0.995 }) });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'WEIGHT_OUT_OF_BOUNDS'));
});

test('a non-positive sale duration is blocked', () => {
  const r = simulateLbp({ config: baseConfig({ endTime: 0 }) });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'DURATION_INVALID'));
});

test('the price-impact gate refuses an oversized trade', () => {
  const r = simulateLbp({
    config: baseConfig({ maxPriceImpactBps: 100 }),
    trades: [{ wallet: 'a', quoteIn: 10, t: 0 }],
  });
  assert.equal(r.executedTrades.length, 0);
  assert.equal(r.refusalLog[0].code, 'PRICE_IMPACT_EXCEEDED');
});

test('the per-wallet cap refuses the buy that would exceed it', () => {
  const r = simulateLbp({
    config: baseConfig({ perWalletCapQuote: 15 }),
    trades: [
      { wallet: 'a', quoteIn: 10, t: 0 },
      { wallet: 'a', quoteIn: 10, t: 10 },
    ],
  });
  assert.equal(r.executedTrades.length, 1);
  assert.equal(r.refusalLog[0].code, 'WALLET_CAP_EXCEEDED');
});

test('mid-sale liquidity events are refused, not silently ignored', () => {
  const r = simulateLbp({
    config: baseConfig(),
    liquidityEvents: [{ t: 100, action: 'add', amount: 50 }],
  });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'LIQUIDITY_EVENTS_UNSUPPORTED'));
});

test('a request to execute a launch is refused', () => {
  const r = simulateLbp({ config: baseConfig(), executeLaunch: true });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'LAUNCH_EXECUTION_REFUSED'));
});

test('an empty config collects every blocker at once', () => {
  const r = simulateLbp({ config: {} });
  assert.equal(r.status, 'blocked');
  const codes = r.blockers.map((b) => b.code);
  assert.ok(codes.length >= 5);
  for (const expected of [
    'TOKEN_BALANCE_INVALID', 'START_WEIGHT_UNSET',
    'SALE_WINDOW_UNSET', 'SWAPS_STATE_UNSET',
  ]) {
    assert.ok(codes.includes(expected), `missing blocker ${expected}`);
  }
});

test('no-trade sampled prices fall monotonically', () => {
  const r = simulateLbp({ config: baseConfig() });
  const prices = r.weightSchedule.map((s) => s.spotPriceNoTrade);
  for (let i = 1; i < prices.length; i++) {
    assert.ok(prices[i] < prices[i - 1], 'sampled price must fall as weight decays');
  }
});

test('totals reconcile across two trades at different weights', () => {
  const r = simulateLbp({
    config: baseConfig(),
    trades: [
      { wallet: 'a', quoteIn: 10, t: 0 },
      { wallet: 'b', quoteIn: 10, t: 500 },
    ],
  });
  assert.equal(r.executedTrades.length, 2);
  closeTo(r.totalQuoteRaised, 20);
  closeTo(r.finalQuoteBalance, 120);
  closeTo(
    r.totalTokensSold,
    r.executedTrades[0].tokensOut + r.executedTrades[1].tokensOut,
    1e-9,
  );
  closeTo(r.finalTokenBalance, 1000 - r.totalTokensSold, 1e-9);
  closeTo(r.executedTrades[1].tokenWeight, 0.7);
});
