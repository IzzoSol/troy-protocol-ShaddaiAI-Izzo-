'use strict';
// Tests for shaddai-launch-liquidity.js — run: node tools/shaddai-launch-liquidity.test.js
const assert = require('assert');
const {
  planLaunchLiquidity,
  quoteToPoolFor,
  tokensForQuote,
  LIQUIDITY_SHARE_FLOOR_BPS,
  MIN_LOCK_SECONDS,
} = require('./shaddai-launch-liquidity');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    plan: {
      raiseQuote: 100000,
      priceQuotePerToken: 0.5,
      liquidityShareBps: 4000,
      lockDurationSeconds: 7776000,
      poolConfig: { proven: true },
    },
  };
}

check('clean plan prepares with exact pool amounts', () => {
  const r = planLaunchLiquidity(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'launch-liquidity-prepared');
  assert.strictEqual(r.quoteToPool, 40000);
  assert.strictEqual(r.tokensToPool, 80000);
  assert.strictEqual(r.initialPriceQuotePerToken, 0.5);
  assert.deepStrictEqual(r.blockers, []);
});

check('helpers compute quote share and token pairing', () => {
  assert.strictEqual(quoteToPoolFor(100000, 2500), 25000);
  assert.strictEqual(tokensForQuote(25000, 0.25), 100000);
});

check('lock attestation requirements are named when ready', () => {
  const r = planLaunchLiquidity(clean());
  assert.ok(r.lockAttestationRequirements.includes('lp-lock-transaction-receipt'));
  assert.ok(r.lockAttestationRequirements.includes('no-early-withdrawal-path'));
  assert.strictEqual(r.lockDurationSeconds, 7776000);
});

check('liquidity share at the floor passes', () => {
  const args = clean();
  args.plan.liquidityShareBps = LIQUIDITY_SHARE_FLOOR_BPS;
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.quoteToPool, 20000);
});

check('liquidity share under the floor fails closed', () => {
  const args = clean();
  args.plan.liquidityShareBps = LIQUIDITY_SHARE_FLOOR_BPS - 1;
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('liquidity-share-floor'));
  assert.strictEqual(r.quoteToPool, null);
  assert.deepStrictEqual(r.lockAttestationRequirements, []);
});

check('unproven pool config fails closed', () => {
  const args = clean();
  args.plan.poolConfig = { proven: false };
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pool-config-proven'));
  assert.strictEqual(r.tokensToPool, null);
});

check('missing lock terms fail closed', () => {
  const args = clean();
  delete args.plan.lockDurationSeconds;
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('lock-terms-known'));
});

check('lock duration under the floor fails closed', () => {
  const args = clean();
  args.plan.lockDurationSeconds = MIN_LOCK_SECONDS - 1;
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('lock-duration-floor'));
  assert.ok(!r.blockers.includes('lock-terms-known'));
});

check('unknown raise fails closed', () => {
  const args = clean();
  delete args.plan.raiseQuote;
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('raise-known'));
});

check('non-positive price fails closed', () => {
  const args = clean();
  args.plan.priceQuotePerToken = 0;
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('price-known'));
  assert.ok(r.blockers.includes('initial-price-consistent'));
});

check('share above 10000 bps fails closed', () => {
  const args = clean();
  args.plan.liquidityShareBps = 10001;
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('liquidity-share-known'));
});

check('pool token budget exceeded fails closed', () => {
  const args = clean();
  args.plan.poolTokenBudget = 50000;
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pool-token-budget'));
});

check('pool token budget respected passes', () => {
  const args = clean();
  args.plan.poolTokenBudget = 80000;
  const r = planLaunchLiquidity(args);
  assert.strictEqual(r.ok, true);
});

check('empty input fails closed with named blockers', () => {
  const r = planLaunchLiquidity();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.length >= 5);
  assert.strictEqual(r.label, 'SIM');
  assert.ok(/prepare-only/.test(r.execution));
});

console.log(passed + ' passed, 0 failed');
