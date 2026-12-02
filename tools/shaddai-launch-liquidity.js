'use strict';
// Shaddai launch-liquidity planner for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: no keys, no
// signing, no execution. Given a token launch plan — the raise
// amount, the launch price, the share of the raise earmarked for
// pool liquidity, the LP lock duration, and a proven pool fee
// configuration — it prepares the liquidity plan a launcher should
// see before seeding a pool: how much quote asset goes to the pool,
// how many tokens pair with it at the launch price, whether that
// pairing reproduces the launch price, and what lock attestation
// evidence must exist before launch. An unproven pool configuration,
// a liquidity share under the floor, or missing lock terms fail
// closed as UNKNOWN; a plan is never invented.

const LIQUIDITY_SHARE_FLOOR_BPS = 2000; // at least 20% of the raise to liquidity
const MIN_LOCK_SECONDS = 2592000; // 30 days
const PRICE_TOLERANCE_BPS = 1; // pool-implied price must match launch price

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

// Quote asset earmarked for the pool from a raise and a bps share.
function quoteToPoolFor(raiseQuote, liquidityShareBps) {
  return raiseQuote * liquidityShareBps / 10000;
}

// Tokens that pair with a quote amount at a given price.
function tokensForQuote(quoteAmount, priceQuotePerToken) {
  return quoteAmount / priceQuotePerToken;
}

function planLaunchLiquidity(args) {
  const a = args || {};
  const plan = a.plan || {};
  const poolConfig = plan.poolConfig || {};
  const findings = [];

  const raiseKnown = isFiniteNumber(plan.raiseQuote) && plan.raiseQuote > 0;
  findings.push(finding('raise-known', raiseKnown,
    raiseKnown ? 'Raise amount ' + plan.raiseQuote + ' quote units.'
      : 'Raise amount unknown; fail closed.'));

  const priceKnown = isFiniteNumber(plan.priceQuotePerToken) && plan.priceQuotePerToken > 0;
  findings.push(finding('price-known', priceKnown,
    priceKnown ? 'Launch price ' + plan.priceQuotePerToken + ' quote per token.'
      : 'Launch price unknown; fail closed.'));

  const shareKnown = isFiniteNumber(plan.liquidityShareBps)
    && plan.liquidityShareBps >= 0 && plan.liquidityShareBps <= 10000;
  findings.push(finding('liquidity-share-known', shareKnown,
    shareKnown ? 'Liquidity share ' + plan.liquidityShareBps + ' bps of the raise.'
      : 'Liquidity share unknown or out of range; fail closed.'));
  findings.push(finding('liquidity-share-floor',
    shareKnown && plan.liquidityShareBps >= LIQUIDITY_SHARE_FLOOR_BPS,
    shareKnown && plan.liquidityShareBps >= LIQUIDITY_SHARE_FLOOR_BPS
      ? 'Liquidity share meets the ' + LIQUIDITY_SHARE_FLOOR_BPS + ' bps floor.'
      : 'Liquidity share under the ' + LIQUIDITY_SHARE_FLOOR_BPS + ' bps floor; a thin pool invites manipulation, fail closed.'));

  findings.push(finding('pool-config-proven', poolConfig.proven === true,
    poolConfig.proven === true ? 'Pool fee configuration proven by an onchain read.'
      : 'Pool fee configuration not proven by an onchain read; plan stays unknown.'));

  const lockKnown = isFiniteNumber(plan.lockDurationSeconds) && plan.lockDurationSeconds > 0;
  findings.push(finding('lock-terms-known', lockKnown,
    lockKnown ? 'LP lock duration ' + plan.lockDurationSeconds + ' seconds.'
      : 'LP lock terms missing; fail closed.'));
  findings.push(finding('lock-duration-floor',
    lockKnown && plan.lockDurationSeconds >= MIN_LOCK_SECONDS,
    lockKnown && plan.lockDurationSeconds >= MIN_LOCK_SECONDS
      ? 'Lock duration meets the ' + MIN_LOCK_SECONDS + ' second floor.'
      : 'Lock duration under the ' + MIN_LOCK_SECONDS + ' second floor; fail closed.'));

  const computable = raiseKnown && priceKnown && shareKnown;
  const quoteToPool = computable ? quoteToPoolFor(plan.raiseQuote, plan.liquidityShareBps) : null;
  const tokensToPool = computable ? tokensForQuote(quoteToPool, plan.priceQuotePerToken) : null;

  const impliedPrice = computable && tokensToPool > 0 ? quoteToPool / tokensToPool : null;
  const priceConsistent = impliedPrice !== null
    && Math.abs(impliedPrice - plan.priceQuotePerToken) / plan.priceQuotePerToken * 10000 <= PRICE_TOLERANCE_BPS;
  findings.push(finding('initial-price-consistent', priceConsistent,
    priceConsistent ? 'Pool pairing reproduces the launch price within ' + PRICE_TOLERANCE_BPS + ' bp.'
      : 'Pool pairing does not reproduce the launch price; fail closed.'));

  const budgetDeclared = isFiniteNumber(plan.poolTokenBudget);
  const budgetOk = !budgetDeclared || (computable && tokensToPool <= plan.poolTokenBudget);
  findings.push(finding('pool-token-budget', budgetOk,
    !budgetDeclared ? 'No pool token budget declared; nothing to exceed.'
      : budgetOk ? 'Tokens to pool fit the declared pool token budget.'
        : 'Tokens to pool exceed the declared pool token budget; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ready = blockers.length === 0;
  return {
    ok: ready,
    status: ready ? 'launch-liquidity-prepared' : 'unknown',
    label: 'SIM',
    execution: 'none — prepare-only plan; pool seeding and locking stay with the launcher',
    quoteToPool: ready ? round6(quoteToPool) : null,
    tokensToPool: ready ? round6(tokensToPool) : null,
    initialPriceQuotePerToken: ready ? round6(impliedPrice) : null,
    lockDurationSeconds: ready ? plan.lockDurationSeconds : null,
    lockAttestationRequirements: ready ? [
      'lp-lock-transaction-receipt',
      'lock-expiry-timestamp-onchain',
      'lock-beneficiary-is-launcher',
      'no-early-withdrawal-path',
    ] : [],
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = {
  planLaunchLiquidity,
  quoteToPoolFor,
  tokensForQuote,
  LIQUIDITY_SHARE_FLOOR_BPS,
  MIN_LOCK_SECONDS,
  PRICE_TOLERANCE_BPS,
};
