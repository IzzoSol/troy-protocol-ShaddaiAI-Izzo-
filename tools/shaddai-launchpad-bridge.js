'use strict';
// Shaddai launchpad bridge planner for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: no keys, no
// signing, no execution, no network calls. A token launching on a
// bonding-curve launchpad and the same token listed in a Troy
// agent-lane pool face different economics: the fee load on each
// trade, the liquidity depth behind the price, and whether mandate
// agents can trade the pool under Troy Laws at all. This planner
// compares the two venues on exactly those three axes and prepares
// a migration or dual-list plan the launcher would sign themselves.
// Missing or unproven venue data fails closed as UNKNOWN. A venue
// path that has not been verified is labelled PROPOSAL, and no live
// integration is ever claimed by this tool.

const VENUE_KEYS = ['bondingCurve', 'agentLanePool'];
const MODES = ['migrate', 'dual-list'];

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

// Fee load, in USD, on a trade of a given size at a venue fee in bps.
function feeLoadUsd(tradeSizeUsd, feeBps) {
  if (!isFiniteNumber(tradeSizeUsd) || !isFiniteNumber(feeBps)) return null;
  return tradeSizeUsd * feeBps / 10000;
}

function planLaunchpadBridge(args) {
  const a = args || {};
  const token = a.token || {};
  const venues = a.venues || {};
  const intent = a.intent || {};
  const findings = [];

  const currentKnown = VENUE_KEYS.includes(token.currentVenue);
  findings.push(finding('current-venue-known', currentKnown,
    currentKnown ? 'Token currently lists on ' + token.currentVenue + '.'
      : 'Current venue unknown; fail closed.'));
  const targetKey = currentKnown
    ? VENUE_KEYS.find((k) => k !== token.currentVenue) : null;

  const modeKnown = MODES.includes(intent.mode);
  findings.push(finding('mode-known', modeKnown,
    modeKnown ? 'Plan mode: ' + intent.mode + '.'
      : 'Plan mode must be migrate or dual-list; fail closed.'));

  // Venue data: fee load, depth, and mandate-lane utility must all
  // be known and proven for both venues before any comparison is
  // drawn. A comparison built on one venue's data is not a
  // comparison.
  const venueData = {};
  let allVenueDataKnown = true;
  let allVenueDataProven = true;
  for (const key of VENUE_KEYS) {
    const v = venues[key] || {};
    const feeKnown = isFiniteNumber(v.feeBps) && v.feeBps >= 0;
    const depthKnown = isFiniteNumber(v.depthUsdAt1Pct) && v.depthUsdAt1Pct > 0;
    const utilityKnown = typeof v.mandateLane === 'boolean';
    const known = feeKnown && depthKnown && utilityKnown;
    venueData[key] = { feeKnown, depthKnown, utilityKnown, known, proven: v.proven === true };
    if (!known) allVenueDataKnown = false;
    if (v.proven !== true) allVenueDataProven = false;
    findings.push(finding(key + '-data-known', known,
      known ? key + ': fee ' + v.feeBps + ' bps, depth within 1% $' + v.depthUsdAt1Pct
          + ', mandate lane ' + (v.mandateLane ? 'supported' : 'not supported') + '.'
        : key + ' venue data incomplete (fee, depth, and mandate-lane utility are all required); fail closed.'));
    findings.push(finding(key + '-data-proven', v.proven === true,
      v.proven === true ? key + ' venue data proven by a venue read.'
        : key + ' venue data not proven by a venue read; comparison stays unknown.'));
  }

  const tradeKnown = isFiniteNumber(intent.tradeSizeUsd) && intent.tradeSizeUsd > 0;
  findings.push(finding('trade-size-known', tradeKnown,
    tradeKnown ? 'Comparison trade size $' + intent.tradeSizeUsd + '.'
      : 'Comparison trade size unknown; fee load cannot be graded, fail closed.'));

  const floorKnown = isFiniteNumber(intent.minDepthUsdAt1Pct) && intent.minDepthUsdAt1Pct > 0;
  findings.push(finding('depth-floor-known', floorKnown,
    floorKnown ? 'Minimum acceptable depth within 1%: $' + intent.minDepthUsdAt1Pct + '.'
      : 'Minimum acceptable depth not declared; fail closed.'));
  const targetDepthOk = targetKey !== null && floorKnown
    && venueData[targetKey].depthKnown
    && venues[targetKey].depthUsdAt1Pct >= intent.minDepthUsdAt1Pct;
  findings.push(finding('target-depth-meets-floor', targetDepthOk,
    targetKey === null ? 'Target venue cannot be determined; fail closed.'
      : targetDepthOk ? 'Target venue depth meets the declared floor.'
        : 'Target venue depth under the declared floor or unknown; a migration into a thinner book fails closed.'));

  const seedKnown = isFiniteNumber(intent.seedLiquidityUsd) && intent.seedLiquidityUsd > 0;
  findings.push(finding('seed-liquidity-known', seedKnown,
    seedKnown ? 'Planned target seed liquidity $' + intent.seedLiquidityUsd + '.'
      : 'Planned target seed liquidity unknown; fail closed.'));

  const mandateRequired = intent.requiresMandateLane === true;
  const mandateUtilityOk = !mandateRequired
    || (targetKey !== null && venues[targetKey] && venues[targetKey].mandateLane === true);
  findings.push(finding('mandate-lane-utility', mandateUtilityOk,
    !mandateRequired ? 'Mandate-lane utility not required by this intent.'
      : mandateUtilityOk ? 'Target venue supports the mandate lane the intent requires.'
        : 'Intent requires mandate-lane utility the target venue does not support; fail closed.'));

  // Path verification governs the label, never the arithmetic: an
  // unverified venue path makes the whole plan a PROPOSAL. This
  // tool claims no live integration in either case.
  const targetPathVerified = targetKey !== null && venues[targetKey]
    && venues[targetKey].pathVerified === true;
  const currentPathVerified = currentKnown && venues[token.currentVenue]
    && venues[token.currentVenue].pathVerified === true;
  const pathsVerified = targetPathVerified && currentPathVerified;

  const blockers = findings.filter((f) => !f.pass);
  const ready = blockers.length === 0 && allVenueDataKnown && allVenueDataProven;

  let comparison = null;
  let recommendation = null;
  if (ready) {
    const cur = venues[token.currentVenue];
    const tgt = venues[targetKey];
    const curFee = feeLoadUsd(intent.tradeSizeUsd, cur.feeBps);
    const tgtFee = feeLoadUsd(intent.tradeSizeUsd, tgt.feeBps);
    comparison = {
      currentVenue: token.currentVenue,
      targetVenue: targetKey,
      feeLoadUsd: {
        current: round6(curFee),
        target: round6(tgtFee),
        savingUsd: round6(curFee - tgtFee),
      },
      depthUsdAt1Pct: {
        current: cur.depthUsdAt1Pct,
        target: tgt.depthUsdAt1Pct,
        ratioTargetToCurrent: round6(tgt.depthUsdAt1Pct / cur.depthUsdAt1Pct),
      },
      mandateLaneUtility: {
        current: cur.mandateLane,
        target: tgt.mandateLane,
      },
    };
    // Transparent scoring: one point each for the cheaper fee load,
    // the deeper book, and mandate-lane utility. A tie recommends
    // keeping both listings rather than forcing a move.
    let targetScore = 0;
    let currentScore = 0;
    if (tgtFee < curFee) targetScore += 1; else if (curFee < tgtFee) currentScore += 1;
    if (tgt.depthUsdAt1Pct > cur.depthUsdAt1Pct) targetScore += 1;
    else if (cur.depthUsdAt1Pct > tgt.depthUsdAt1Pct) currentScore += 1;
    if (tgt.mandateLane && !cur.mandateLane) targetScore += 1;
    else if (cur.mandateLane && !tgt.mandateLane) currentScore += 1;
    recommendation = targetScore > currentScore
      ? (intent.mode === 'migrate' ? 'migrate-to-target' : 'dual-list-with-target-primary')
      : currentScore > targetScore ? 'stay-on-current'
        : 'dual-list-even';
    comparison.score = { current: currentScore, target: targetScore };
  }

  return {
    ok: ready,
    status: ready ? 'launchpad-bridge-prepared' : 'unknown',
    label: ready && !pathsVerified ? 'PROPOSAL' : 'SIM',
    execution: 'none — prepare-only comparison and plan; listing, seeding, and migration stay with the launcher',
    liveIntegrationClaimed: false,
    integrationClaim: ready
      ? (pathsVerified
        ? 'none — venue paths verified by reads, but this tool prepares plans only and claims no live integration'
        : 'none — venue path unverified; this plan is a PROPOSAL and no live integration exists or is claimed')
      : 'none — no comparison prepared; no live integration is claimed',
    comparison,
    recommendation,
    plan: ready ? [
      're-verify both venue reads immediately before signing; stale venue data voids this plan',
      'launcher seeds the ' + targetKey + ' pool with $' + intent.seedLiquidityUsd + ' and signs the listing themselves',
      intent.mode === 'migrate'
        ? 'route new listings to ' + targetKey + ' and wind down the ' + token.currentVenue + ' listing on the launcher schedule'
        : 'keep both listings live and route mandate-lane flow to the venue that supports it',
      'monitor depth within 1% on both venues against the $' + intent.minDepthUsdAt1Pct + ' floor after listing',
    ] : [],
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { planLaunchpadBridge, feeLoadUsd, VENUE_KEYS, MODES };
