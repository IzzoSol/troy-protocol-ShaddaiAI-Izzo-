'use strict';
// Shaddai mandate-lane fee comparison for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: no keys, no
// signing, no execution. The single-quote tool answers "what does
// this trade cost on each lane?"; this comparison answers the next
// questions a dashboard or agent actually asks: how does the saving
// scale across trade sizes, and which proven pool is cheapest for a
// given size? Every pool in a comparison must carry a proven fee
// configuration — one unproven pool fails the whole comparison
// closed as UNKNOWN, because ranking an unproven fee next to proven
// ones would dress a guess up as a quote. A saving is never
// invented, and a pool with no mandate discount is never ranked as
// if it had one.

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

// 1 pip = 0.0001% = 1e-6 of notional. 3000 pips = 0.30%.
function feeFor(amountUsd, pips) {
  return amountUsd * pips * 1e-6;
}

function round6(v) { return Math.round(v * 1e6) / 1e6; }

// Same plausibility rules as shaddai-lane-quote: pips are onchain
// integers and 1,000,000 pips = 100% of notional.
function baseFeeValid(pips) { return Number.isInteger(pips) && pips > 0 && pips <= 1_000_000; }
function agentFeeValid(pips) { return Number.isInteger(pips) && pips >= 0 && pips <= 1_000_000; }
function feeFinite(amountUsd, pips) {
  const fee = feeFor(amountUsd, pips);
  return isFiniteNumber(fee) && isFiniteNumber(fee * 1e6);
}

const MAX_AMOUNTS = 20;
const MAX_POOLS = 20;

// Compare mandate-lane vs public-lane cost across several trade
// sizes for one proven pool configuration.
function assessLaneFeeCompare(args) {
  const a = args || {};
  const cfg = a.poolConfig || {};
  const amounts = a.amountsUsd;
  const findings = [];

  const amountsValid = Array.isArray(amounts) && amounts.length >= 1 && amounts.length <= MAX_AMOUNTS
    && amounts.every((v) => isFiniteNumber(v) && v > 0);
  findings.push(finding('amounts-known', amountsValid,
    amountsValid ? amounts.length + ' trade size(s) to compare.'
      : 'Trade sizes must be 1-' + MAX_AMOUNTS + ' positive numbers; fail closed.'));

  findings.push(finding('base-fee-known', baseFeeValid(cfg.baseFeePips),
    isFiniteNumber(cfg.baseFeePips) ? 'Base fee ' + cfg.baseFeePips + ' pips.' : 'Base fee unknown; fail closed.'));
  findings.push(finding('agent-fee-known', agentFeeValid(cfg.agentFeePips),
    isFiniteNumber(cfg.agentFeePips) ? 'Agent fee ' + cfg.agentFeePips + ' pips.' : 'Agent fee unknown; fail closed.'));
  const discounted = isFiniteNumber(cfg.baseFeePips) && isFiniteNumber(cfg.agentFeePips)
    && cfg.agentFeePips < cfg.baseFeePips;
  findings.push(finding('agent-lane-discounted', discounted,
    discounted ? 'Mandate lane is cheaper than the public lane.'
      : 'No mandate discount in this configuration; do not claim a saving.'));
  findings.push(finding('config-proven', cfg.proven === true,
    cfg.proven === true ? 'Fee configuration proven by an onchain read.'
      : 'Fee configuration not proven by an onchain read; comparison stays unknown.'));
  const feesFinite = amountsValid && amounts.every((v) => feeFinite(v, cfg.agentFeePips) && feeFinite(v, cfg.baseFeePips));
  findings.push(finding('fees-finite', feesFinite,
    feesFinite ? 'Compared fees are finite.' : 'Fee arithmetic overflows at these sizes; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const compared = blockers.length === 0;
  const rows = compared ? amounts.map((amountUsd) => {
    const mandateFeeUsd = feeFor(amountUsd, cfg.agentFeePips);
    const publicFeeUsd = feeFor(amountUsd, cfg.baseFeePips);
    return {
      amountUsd,
      mandateFeeUsd: round6(mandateFeeUsd),
      publicFeeUsd: round6(publicFeeUsd),
      savingUsd: round6(publicFeeUsd - mandateFeeUsd),
      mandateEffectiveBps: Math.round(cfg.agentFeePips / 100),
      publicEffectiveBps: Math.round(cfg.baseFeePips / 100),
      cheapestLane: 'mandate',
    };
  }) : null;
  const totals = compared ? {
    amountUsd: round6(rows.reduce((s, r) => s + r.amountUsd, 0)),
    mandateFeeUsd: round6(rows.reduce((s, r) => s + r.mandateFeeUsd, 0)),
    publicFeeUsd: round6(rows.reduce((s, r) => s + r.publicFeeUsd, 0)),
    savingUsd: round6(rows.reduce((s, r) => s + r.savingUsd, 0)),
  } : null;
  return {
    ok: compared,
    status: compared ? 'lane-fee-comparison-ready' : 'unknown',
    label: 'SIM',
    execution: 'none — read-only comparison; no keys, no signing, no execution',
    savingBps: compared ? Math.round((cfg.baseFeePips - cfg.agentFeePips) / cfg.baseFeePips * 10000) : null,
    rows,
    totals,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

// Rank several proven pools by mandate-lane cost for one trade size.
// Any unproven, undiscounted, or malformed pool fails the ranking
// closed: a partial ranking would hide the excluded pool.
function rankLanePools(args) {
  const a = args || {};
  const pools = a.pools;
  const amountUsd = a.amountUsd;
  const findings = [];

  findings.push(finding('amount-known', isFiniteNumber(amountUsd) && amountUsd > 0,
    isFiniteNumber(amountUsd) ? 'Trade size $' + amountUsd + '.' : 'Trade size unknown; fail closed.'));

  const poolsValid = Array.isArray(pools) && pools.length >= 2 && pools.length <= MAX_POOLS
    && pools.every((p) => p && typeof p.id === 'string' && p.id.length > 0);
  findings.push(finding('pools-known', poolsValid,
    poolsValid ? pools.length + ' pools to rank.' : 'Ranking needs 2-' + MAX_POOLS + ' pools with ids; fail closed.'));

  const ids = poolsValid ? pools.map((p) => p.id) : [];
  const uniqueIds = poolsValid && new Set(ids).size === ids.length;
  findings.push(finding('pool-ids-unique', uniqueIds,
    uniqueIds ? 'Pool ids are unique.' : 'Duplicate pool ids would make the ranking ambiguous; fail closed.'));

  const allProven = poolsValid && pools.every((p) => p.proven === true
    && baseFeeValid(p.baseFeePips)
    && agentFeeValid(p.agentFeePips)
    && p.agentFeePips < p.baseFeePips);
  findings.push(finding('all-pools-proven-and-discounted', allProven,
    allProven ? 'Every pool carries a proven, discounted mandate lane.'
      : 'At least one pool is unproven, malformed, or undiscounted; ranking stays unknown.'));
  const feesFinite = poolsValid && isFiniteNumber(amountUsd)
    && pools.every((p) => feeFinite(amountUsd, p.agentFeePips) && feeFinite(amountUsd, p.baseFeePips));
  findings.push(finding('fees-finite', feesFinite,
    feesFinite ? 'Ranked fees are finite.' : 'Fee arithmetic overflows at this size; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ranked = blockers.length === 0;
  const ranking = ranked ? pools.map((p) => ({
    poolId: p.id,
    mandateFeeUsd: round6(feeFor(amountUsd, p.agentFeePips)),
    publicFeeUsd: round6(feeFor(amountUsd, p.baseFeePips)),
    savingUsd: round6(feeFor(amountUsd, p.baseFeePips) - feeFor(amountUsd, p.agentFeePips)),
    agentFeePips: p.agentFeePips,
    baseFeePips: p.baseFeePips,
  // Rank on exact pips, not rounded fees: rounding can tie two pools
  // whose true costs differ and hand the win to the pricier one.
  })).sort((x, y) => x.agentFeePips - y.agentFeePips || x.poolId.localeCompare(y.poolId)) : null;
  return {
    ok: ranked,
    status: ranked ? 'lane-pool-ranking-ready' : 'unknown',
    label: 'SIM',
    execution: 'none — read-only ranking; no keys, no signing, no execution',
    cheapestPoolId: ranked ? ranking[0].poolId : null,
    ranking,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessLaneFeeCompare, rankLanePools, feeFor, MAX_AMOUNTS, MAX_POOLS };
