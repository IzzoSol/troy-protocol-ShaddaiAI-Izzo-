'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { simulateBondingCurve } = require('../src/bonding-curve');

function closeTo(actual, expected, relEps = 1e-9) {
  const tol = relEps * Math.max(1, Math.abs(expected));
  assert.ok(Math.abs(actual - expected) <= tol,
    `expected ${actual} to be within ${tol} of ${expected}`);
}

function baseConfig(overrides = {}) {
  return {
    virtualQuoteReserve: 10,
    virtualTokenReserve: 1000,
    totalSupply: 1000,
    curveSupply: 800,
    graduationQuoteTarget: 25,
    lpTreatment: 'lock',
    baseFeeBps: 0,
    earlyFeeBps: 0,
    earlyWindowSeconds: 0,
    creatorFeeShareBps: 5000,
    perWalletCapQuote: 1000,
    cooldownSeconds: 0,
    ...overrides,
  };
}

test('valid config with no trades simulates at the initial price', () => {
  const r = simulateBondingCurve({ config: baseConfig() });
  assert.equal(r.status, 'simulated');
  assert.equal(r.label, 'SIM');
  closeTo(r.initialPrice, 0.01);
  assert.equal(r.graduated, false);
  assert.equal(r.pricePath.length, 1);
  assert.equal(r.execution.executed, false);
});

test('buy math: 10 quote into a 10/1000 curve buys exactly 500 tokens', () => {
  const r = simulateBondingCurve({
    config: baseConfig(),
    trades: [{ wallet: 'a', side: 'buy', amount: 10, t: 0 }],
  });
  assert.equal(r.status, 'simulated');
  closeTo(r.executedTrades[0].tokensOut, 500);
  closeTo(r.executedTrades[0].priceAfter, 0.04);
  closeTo(r.realQuoteReserve, 10);
  closeTo(r.tokensSold, 500);
});

test('sell math: selling 100 of 500 tokens returns 3.3333 quote', () => {
  const r = simulateBondingCurve({
    config: baseConfig(),
    trades: [
      { wallet: 'a', side: 'buy', amount: 10, t: 0 },
      { wallet: 'a', side: 'sell', amount: 100, t: 1 },
    ],
  });
  closeTo(r.executedTrades[1].quoteOut, 10 / 3);
  closeTo(r.finalPrice, (10000 / 600) / 600);
  closeTo(r.tokensSold, 400);
});

test('fee is taken before the curve and split to the creator share', () => {
  const r = simulateBondingCurve({
    config: baseConfig({ baseFeeBps: 100, earlyFeeBps: 100 }),
    trades: [{ wallet: 'a', side: 'buy', amount: 10, t: 0 }],
  });
  closeTo(r.executedTrades[0].fee, 0.1);
  closeTo(r.executedTrades[0].tokensOut, 1000 - 10000 / 19.9);
  closeTo(r.creatorFeesAccrued, 0.05);
  closeTo(r.otherFeesAccrued, 0.05);
});

test('anti-snipe early fee decays linearly to the base fee', () => {
  const r = simulateBondingCurve({
    config: baseConfig({ baseFeeBps: 100, earlyFeeBps: 500, earlyWindowSeconds: 100 }),
    trades: [
      { wallet: 'a', side: 'buy', amount: 1, t: 0 },
      { wallet: 'b', side: 'buy', amount: 1, t: 50 },
      { wallet: 'c', side: 'buy', amount: 1, t: 100 },
    ],
  });
  closeTo(r.executedTrades[0].feeBpsApplied, 500);
  closeTo(r.executedTrades[1].feeBpsApplied, 300);
  closeTo(r.executedTrades[2].feeBpsApplied, 100);
});

test('graduation fires at the target and produces a paper migration plan', () => {
  const r = simulateBondingCurve({
    config: baseConfig(),
    trades: [
      { wallet: 'a', side: 'buy', amount: 10, t: 0 },
      { wallet: 'b', side: 'buy', amount: 20, t: 1 },
    ],
  });
  assert.equal(r.graduated, true);
  assert.equal(r.graduation.tradeIndex, 1);
  closeTo(r.graduation.priceAtGraduation, 0.16);
  closeTo(r.graduation.marketCapAtGraduation, 160);
  closeTo(r.graduation.migrationPlan.quoteToPool, 30);
  closeTo(r.graduation.migrationPlan.tokensToPool, 50);
  assert.equal(r.graduation.migrationPlan.lpTreatment, 'lock');
});

test('trades after graduation are refused and state does not move', () => {
  const r = simulateBondingCurve({
    config: baseConfig(),
    trades: [
      { wallet: 'a', side: 'buy', amount: 10, t: 0 },
      { wallet: 'b', side: 'buy', amount: 20, t: 1 },
      { wallet: 'c', side: 'buy', amount: 5, t: 2 },
    ],
  });
  assert.equal(r.executedTrades.length, 2);
  assert.equal(r.refusalLog.length, 1);
  assert.equal(r.refusalLog[0].code, 'CURVE_GRADUATED');
  closeTo(r.finalPrice, 0.16);
});

test('a graduation target above the collectable maximum is blocked', () => {
  const r = simulateBondingCurve({ config: baseConfig({ graduationQuoteTarget: 41 }) });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'GRADUATION_TARGET_UNREACHABLE'));
});

test('an unset graduation target is blocked, never defaulted', () => {
  const cfg = baseConfig();
  delete cfg.graduationQuoteTarget;
  const r = simulateBondingCurve({ config: cfg });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'GRADUATION_TARGET_UNSET'));
});

test('undecided LP treatment is blocked', () => {
  const r = simulateBondingCurve({ config: baseConfig({ lpTreatment: 'unknown' }) });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'LP_TREATMENT_UNDECIDED'));
});

test('per-wallet cap refuses the buy that would exceed it', () => {
  const r = simulateBondingCurve({
    config: baseConfig({ perWalletCapQuote: 15 }),
    trades: [
      { wallet: 'a', side: 'buy', amount: 10, t: 0 },
      { wallet: 'a', side: 'buy', amount: 10, t: 1 },
    ],
  });
  assert.equal(r.executedTrades.length, 1);
  assert.equal(r.refusalLog[0].code, 'WALLET_CAP_EXCEEDED');
  closeTo(r.finalPrice, 0.04);
});

test('cooldown refuses early re-trades and allows the boundary', () => {
  const r = simulateBondingCurve({
    config: baseConfig({ cooldownSeconds: 60 }),
    trades: [
      { wallet: 'a', side: 'buy', amount: 1, t: 0 },
      { wallet: 'a', side: 'buy', amount: 1, t: 30 },
      { wallet: 'a', side: 'buy', amount: 1, t: 60 },
    ],
  });
  assert.equal(r.executedTrades.length, 2);
  assert.equal(r.refusalLog.length, 1);
  assert.equal(r.refusalLog[0].code, 'COOLDOWN_ACTIVE');
});

test('selling more than the wallet holds is refused', () => {
  const r = simulateBondingCurve({
    config: baseConfig(),
    trades: [
      { wallet: 'a', side: 'buy', amount: 10, t: 0 },
      { wallet: 'a', side: 'sell', amount: 501, t: 1 },
    ],
  });
  assert.equal(r.executedTrades.length, 1);
  assert.equal(r.refusalLog[0].code, 'INSUFFICIENT_TOKEN_BALANCE');
});

test('a buy beyond the remaining curve supply is refused', () => {
  const r = simulateBondingCurve({
    config: baseConfig({ perWalletCapQuote: 2000 }),
    trades: [{ wallet: 'a', side: 'buy', amount: 1000, t: 0 }],
  });
  assert.equal(r.executedTrades.length, 0);
  assert.equal(r.refusalLog[0].code, 'CURVE_SUPPLY_EXHAUSTED');
});

test('out-of-order trades block the whole simulation', () => {
  const r = simulateBondingCurve({
    config: baseConfig(),
    trades: [
      { wallet: 'a', side: 'buy', amount: 1, t: 10 },
      { wallet: 'a', side: 'buy', amount: 1, t: 5 },
    ],
  });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'TRADES_OUT_OF_ORDER'));
});

test('a request to execute a launch is refused', () => {
  const r = simulateBondingCurve({ config: baseConfig(), executeLaunch: true });
  assert.equal(r.status, 'blocked');
  assert.ok(r.blockers.some((b) => b.code === 'LAUNCH_EXECUTION_REFUSED'));
});

test('an empty config collects every blocker at once', () => {
  const r = simulateBondingCurve({ config: {} });
  assert.equal(r.status, 'blocked');
  const codes = r.blockers.map((b) => b.code);
  assert.ok(codes.length >= 5);
  for (const expected of [
    'VIRTUAL_QUOTE_RESERVE_INVALID', 'GRADUATION_TARGET_UNSET',
    'LP_TREATMENT_UNDECIDED', 'WALLET_CAP_UNSET',
  ]) {
    assert.ok(codes.includes(expected), `missing blocker ${expected}`);
  }
});

test('invariant k is preserved and buy prices rise monotonically', () => {
  const r = simulateBondingCurve({
    config: baseConfig(),
    trades: [
      { wallet: 'a', side: 'buy', amount: 5, t: 0 },
      { wallet: 'b', side: 'buy', amount: 5, t: 1 },
      { wallet: 'c', side: 'buy', amount: 5, t: 2 },
    ],
  });
  closeTo(r.invariantK, 10000, 1e-9);
  const prices = r.pricePath.map((p) => p.price);
  for (let i = 1; i < prices.length; i++) {
    assert.ok(prices[i] > prices[i - 1], 'price must rise on each buy');
  }
});
