'use strict';
// Shaddai buyback/burn allocation planner for Troy/Elysium integrations.
//
// Original Shaddai code. Paper-first and prepare-only: no keys, no
// signing, no execution, and no claim about price, return, or support.
// This planner takes a stated budget and a stated portion of it, splits
// that portion across liquidity, buyback, and burn buckets, and checks
// the split against per-bucket caps, a period cap, a slippage/impact
// gate, oracle freshness, and a cooldown. If every gate clears it emits
// paper intents (analysis artifacts, never orders); if anything is
// missing, stale, inconsistent, or over a cap it fails closed as
// UNKNOWN with named blockers. A plan is never invented from partial
// inputs, and an over-cap bucket blocks the whole plan rather than
// being silently resized.

const MAX_IMPACT_BPS = 500; // hard ceiling: block above 5% estimated impact
const MIN_BUCKET_USD = 1; // a non-zero bucket below $1 is dust, not a plan
const DEFAULT_MAX_ORACLE_AGE_MS = 60_000;
const DEFAULT_MAX_DEVIATION_BPS = 50;
const ALLOWED_PURPOSES = [
  'liquidity-deepening',
  'treasury-management',
  'supply-reduction',
  'creator-reward-recycling',
];
const ALLOWED_BURN_MECHANISMS = ['contract-burn', 'dead-address'];
const ALLOWED_BURN_SOURCES = ['buyback-output', 'treasury-holdings'];

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseTime(value) {
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function planBuybackBurn(args) {
  const a = args || {};
  const budget = a.budget || {};
  const allocation = a.allocation || {};
  const caps = a.caps || {};
  const intent = a.intent || {};
  const market = a.market || {};
  const cooldown = a.cooldown || {};
  const findings = [];

  const now = parseTime(a.now) || Date.now();
  const maxOracleAgeMs = isFiniteNumber(a.maxOracleAgeMs) && a.maxOracleAgeMs > 0
    ? a.maxOracleAgeMs : DEFAULT_MAX_ORACLE_AGE_MS;
  const maxDeviationBps = isFiniteNumber(a.maxDeviationBps) && a.maxDeviationBps > 0
    ? a.maxDeviationBps : DEFAULT_MAX_DEVIATION_BPS;

  // --- Budget and portion -------------------------------------------------
  const budgetKnown = isFiniteNumber(budget.totalUsd) && budget.totalUsd > 0;
  findings.push(finding('budget-known', budgetKnown,
    budgetKnown ? 'Stated budget $' + budget.totalUsd + '.' : 'Budget total unknown; fail closed.'));

  const portionValid = Number.isInteger(budget.portionBps)
    && budget.portionBps >= 1 && budget.portionBps <= 10000;
  findings.push(finding('portion-valid', portionValid,
    portionValid ? 'Budget portion ' + budget.portionBps + ' bps.'
      : 'Budget portion must be an integer between 1 and 10000 bps; fail closed.'));

  findings.push(finding('budget-source-stated', isNonEmptyString(budget.source),
    isNonEmptyString(budget.source) ? 'Budget source: ' + budget.source + '.'
      : 'Budget source unstated; provenance unproven, fail closed.'));

  const allocatableUsd = budgetKnown && portionValid
    ? round6(budget.totalUsd * budget.portionBps / 10000) : null;

  // --- Allocation split ---------------------------------------------------
  const bpsValid = ['liquidityBps', 'buybackBps', 'burnBps'].every(
    (k) => Number.isInteger(allocation[k]) && allocation[k] >= 0 && allocation[k] <= 10000);
  const bpsSum = bpsValid
    ? allocation.liquidityBps + allocation.buybackBps + allocation.burnBps : null;
  findings.push(finding('allocation-sums-10000', bpsSum === 10000,
    bpsSum === null ? 'Allocation buckets must each be an integer between 0 and 10000 bps; fail closed.'
      : 'Allocation sums to ' + bpsSum + ' bps (must be exactly 10000).'));

  // Bucket amounts, with the rounding remainder assigned deterministically
  // to the largest bucket (ties break liquidity, then buyback, then burn)
  // so the buckets always sum back to the allocatable portion exactly.
  let buckets = null;
  if (allocatableUsd !== null && bpsSum === 10000) {
    buckets = {
      liquidityUsd: round6(allocatableUsd * allocation.liquidityBps / 10000),
      buybackUsd: round6(allocatableUsd * allocation.buybackBps / 10000),
      burnUsd: round6(allocatableUsd * allocation.burnBps / 10000),
    };
    const remainder = round6(allocatableUsd
      - buckets.liquidityUsd - buckets.buybackUsd - buckets.burnUsd);
    if (remainder !== 0) {
      const order = ['liquidityUsd', 'buybackUsd', 'burnUsd'];
      let largest = order[0];
      for (const k of order) if (buckets[k] > buckets[largest]) largest = k;
      buckets[largest] = round6(buckets[largest] + remainder);
    }
  }

  // --- Purpose: price support is not an allowed purpose -------------------
  const purposeAllowed = ALLOWED_PURPOSES.includes(intent.purpose);
  findings.push(finding('purpose-allowed', purposeAllowed,
    purposeAllowed ? 'Stated purpose: ' + intent.purpose + '.'
      : 'Purpose must be one of ' + ALLOWED_PURPOSES.join(', ')
        + '; price-support purposes are rejected outright.'));

  findings.push(finding('mandate-ref-stated', isNonEmptyString(intent.mandateRef),
    isNonEmptyString(intent.mandateRef) ? 'Mandate reference: ' + intent.mandateRef + '.'
      : 'Mandate reference unstated; plan is unanchored, fail closed.'));

  // --- Caps ---------------------------------------------------------------
  const capsStated = isFiniteNumber(caps.maxTotalUsd) && caps.maxTotalUsd > 0
    && isFiniteNumber(caps.liquidityMaxUsd) && caps.liquidityMaxUsd >= 0
    && isFiniteNumber(caps.buybackMaxUsd) && caps.buybackMaxUsd >= 0
    && isFiniteNumber(caps.burnMaxUsd) && caps.burnMaxUsd >= 0;
  findings.push(finding('caps-stated', capsStated,
    capsStated ? 'Period cap $' + caps.maxTotalUsd + '; bucket caps liquidity $'
      + caps.liquidityMaxUsd + ', buyback $' + caps.buybackMaxUsd + ', burn $' + caps.burnMaxUsd + '.'
      : 'Period and per-bucket caps must all be stated numbers; fail closed.'));

  findings.push(finding('cap-period-stated', isNonEmptyString(caps.periodLabel),
    isNonEmptyString(caps.periodLabel) ? 'Cap period: ' + caps.periodLabel + '.'
      : 'Cap period unstated; cap meaning unproven, fail closed.'));

  findings.push(finding('allocatable-within-total-cap',
    allocatableUsd !== null && capsStated && allocatableUsd <= caps.maxTotalUsd,
    allocatableUsd === null ? 'Allocatable portion cannot be computed; fail closed.'
      : 'Allocatable $' + allocatableUsd + ' against period cap $' + caps.maxTotalUsd + '.'));

  const bucketCapChecks = [
    ['liquidity-within-cap', 'liquidityUsd', 'liquidityMaxUsd'],
    ['buyback-within-cap', 'buybackUsd', 'buybackMaxUsd'],
    ['burn-within-cap', 'burnUsd', 'burnMaxUsd'],
  ];
  for (const [name, bucketKey, capKey] of bucketCapChecks) {
    const pass = buckets !== null && capsStated && buckets[bucketKey] <= caps[capKey];
    findings.push(finding(name, pass,
      buckets === null ? 'Bucket amounts cannot be computed; fail closed.'
        : bucketKey + ' $' + buckets[bucketKey] + ' against cap $' + caps[capKey] + '.'));
  }

  const dustFree = buckets !== null && Object.values(buckets)
    .every((v) => v === 0 || v >= MIN_BUCKET_USD);
  findings.push(finding('dust-free', dustFree,
    buckets === null ? 'Bucket amounts cannot be computed; fail closed.'
      : 'Every non-zero bucket is at least $' + MIN_BUCKET_USD + ' (dust buckets block the plan).'));

  // --- Oracle freshness ---------------------------------------------------
  const spotKnown = isFiniteNumber(market.spotPx) && market.spotPx > 0;
  findings.push(finding('spot-known', spotKnown,
    spotKnown ? 'Spot oracle price ' + market.spotPx + '.' : 'Spot oracle price unknown; fail closed.'));

  const spotAsOf = parseTime(market.oracleAsOf);
  const oracleAgeMs = spotAsOf === null ? null : now - spotAsOf;
  findings.push(finding('oracle-fresh',
    oracleAgeMs !== null && oracleAgeMs >= 0 && oracleAgeMs <= maxOracleAgeMs,
    oracleAgeMs === null ? 'Oracle timestamp missing; freshness unproven.'
      : 'Oracle age ' + oracleAgeMs + ' ms (max ' + maxOracleAgeMs + ').'));

  findings.push(finding('spot-block-known',
    Number.isInteger(market.oracleBlock) && market.oracleBlock >= 0,
    Number.isInteger(market.oracleBlock) ? 'Oracle read at block ' + market.oracleBlock + '.'
      : 'Oracle block missing; read is unanchored.'));

  const twapKnown = isFiniteNumber(market.twapPx) && market.twapPx > 0;
  const deviationBps = spotKnown && twapKnown
    ? Math.abs(market.spotPx - market.twapPx) / market.twapPx * 10000 : null;
  findings.push(finding('spot-twap-agree',
    deviationBps !== null && deviationBps <= maxDeviationBps,
    deviationBps === null ? 'Spot/TWAP deviation cannot be computed; fail closed.'
      : 'Spot vs TWAP deviation ' + Math.round(deviationBps) + ' bps (max ' + maxDeviationBps + ').'));

  // --- Slippage / impact gate ---------------------------------------------
  const depthKnown = isFiniteNumber(market.depthUsdAt1Pct) && market.depthUsdAt1Pct > 0;
  const slippageGateKnown = isFiniteNumber(intent.maxSlippageBps)
    && intent.maxSlippageBps > 0 && intent.maxSlippageBps <= MAX_IMPACT_BPS;
  const estimatedImpactBps = buckets !== null && depthKnown
    ? buckets.buybackUsd / market.depthUsdAt1Pct * 10000 : null;
  findings.push(finding('impact-within-gate',
    estimatedImpactBps !== null && slippageGateKnown
      && estimatedImpactBps <= intent.maxSlippageBps,
    estimatedImpactBps === null
      ? 'Buyback impact cannot be computed (bucket or depth unknown); fail closed.'
      : 'Estimated buyback impact ' + Math.round(estimatedImpactBps)
        + ' bps of the 1% depth band'
        + (slippageGateKnown ? ' (gate ' + intent.maxSlippageBps + ' bps, hard ceiling '
          + MAX_IMPACT_BPS + ').' : '; slippage gate unset or above the hard ceiling, fail closed.')));

  // --- Cooldown -------------------------------------------------------------
  const cooldownStated = isFiniteNumber(cooldown.cooldownSeconds) && cooldown.cooldownSeconds >= 0;
  const lastRunKnown = cooldown.lastRunAt === null || parseTime(cooldown.lastRunAt) !== null;
  const lastRunMs = cooldown.lastRunAt === null ? null : parseTime(cooldown.lastRunAt);
  const cooldownRemainingSeconds = cooldownStated && lastRunKnown
    ? (lastRunMs === null ? 0
      : Math.max(0, Math.ceil((lastRunMs + cooldown.cooldownSeconds * 1000 - now) / 1000)))
    : null;
  findings.push(finding('cooldown-clear',
    cooldownRemainingSeconds === 0,
    !cooldownStated ? 'Cooldown seconds unstated; fail closed.'
      : !lastRunKnown ? 'Last run time unknown; cooldown state unproven, fail closed.'
        : cooldownRemainingSeconds === 0
          ? (lastRunMs === null ? 'First run; no cooldown applies.' : 'Cooldown elapsed.')
          : 'Cooldown active: ' + cooldownRemainingSeconds + 's remaining.'));
  const nextEligibleAt = cooldownStated && lastRunKnown
    ? new Date(lastRunMs === null ? now : Math.max(now, lastRunMs + cooldown.cooldownSeconds * 1000)).toISOString()
    : null;

  // --- Conditional bucket gates ---------------------------------------------
  if (buckets !== null && buckets.liquidityUsd > 0) {
    findings.push(finding('pool-stated', isNonEmptyString(market.poolId),
      isNonEmptyString(market.poolId) ? 'Liquidity pool: ' + market.poolId + '.'
        : 'Liquidity bucket is non-zero but no pool is stated; fail closed.'));
  }
  if (buckets !== null && buckets.burnUsd > 0) {
    const mechanismKnown = ALLOWED_BURN_MECHANISMS.includes(intent.burnMechanism);
    findings.push(finding('burn-mechanism-known', mechanismKnown,
      mechanismKnown ? 'Burn mechanism: ' + intent.burnMechanism + '.'
        : 'Burn mechanism must be one of ' + ALLOWED_BURN_MECHANISMS.join(', ') + '; fail closed.'));
    const sourceKnown = ALLOWED_BURN_SOURCES.includes(intent.burnSource);
    const sourceConsistent = sourceKnown
      && (intent.burnSource !== 'buyback-output' || buckets.burnUsd <= buckets.buybackUsd);
    findings.push(finding('burn-source-consistent', sourceConsistent,
      !sourceKnown ? 'Burn source must be one of ' + ALLOWED_BURN_SOURCES.join(', ') + '; fail closed.'
        : intent.burnSource === 'buyback-output'
          ? 'Burn $' + buckets.burnUsd + ' against buyback output $' + buckets.buybackUsd
            + ' (a plan cannot burn more than it buys).'
          : 'Burn sourced from stated treasury holdings.'));
  }

  // --- Paper intents ----------------------------------------------------------
  const blockers = findings.filter((f) => !f.pass);
  const planned = blockers.length === 0;
  const paperIntents = planned ? [] : null;
  if (planned) {
    if (buckets.liquidityUsd > 0) {
      paperIntents.push({
        bucket: 'liquidity', action: 'add-liquidity-paper', usd: buckets.liquidityUsd,
        poolId: market.poolId, status: 'paper-only',
      });
    }
    if (buckets.buybackUsd > 0) {
      paperIntents.push({
        bucket: 'buyback', action: 'buyback-paper', usd: buckets.buybackUsd,
        maxSlippageBps: intent.maxSlippageBps,
        estimatedImpactBps: Math.round(estimatedImpactBps),
        oracle: { spotPx: market.spotPx, block: market.oracleBlock, asOf: market.oracleAsOf },
        status: 'paper-only',
      });
    }
    if (buckets.burnUsd > 0) {
      paperIntents.push({
        bucket: 'burn', action: 'burn-paper', usd: buckets.burnUsd,
        mechanism: intent.burnMechanism, source: intent.burnSource, status: 'paper-only',
      });
    }
  }

  return {
    ok: planned,
    status: planned ? 'buyback-burn-plan-prepared' : 'unknown',
    label: 'SIM',
    execution: 'none — paper allocation plan only; signing and execution stay with the user',
    claims: 'none — this plan makes no claim about price, return, or price support',
    allocatableUsd,
    buckets,
    estimatedImpactBps: estimatedImpactBps === null ? null : Math.round(estimatedImpactBps),
    spotTwapDeviationBps: deviationBps === null ? null : Math.round(deviationBps),
    oracleAgeMs,
    cooldownRemainingSeconds,
    nextEligibleAt,
    paperIntents,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = {
  planBuybackBurn,
  MAX_IMPACT_BPS,
  MIN_BUCKET_USD,
  ALLOWED_PURPOSES,
  ALLOWED_BURN_MECHANISMS,
  ALLOWED_BURN_SOURCES,
};
