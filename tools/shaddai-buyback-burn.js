'use strict';
// Shaddai buyback-and-burn planner for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: no keys, no
// signing, no execution, no network calls. Given a proven treasury
// revenue amount and a fresh token price, it splits the revenue
// between buyback-burn, liquidity-add, and hold, and refuses any plan
// whose buyback would move the market too far: the buyback may not
// exceed 5% of the dollar depth available within a 1% price move. A
// burn also needs its attestation settled before it is planned — a
// proven burn destination and a named way to evidence the supply
// reduction afterwards. Stale prices, unproven revenue, and impact
// breaches fail closed as UNKNOWN; a burn is never invented.

const MAX_PRICE_AGE_SECONDS = 300; // a price older than this is stale
const IMPACT_CEILING_FRACTION = 0.05; // buyback <= 5% of 1%-depth

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

// Largest buyback, in USD, the impact ceiling allows for a given
// 1%-depth figure.
function maxBuybackUsd(onePercentDepthUsd) {
  if (!isFiniteNumber(onePercentDepthUsd) || onePercentDepthUsd <= 0) return null;
  return onePercentDepthUsd * IMPACT_CEILING_FRACTION;
}

function assessBuybackBurn(args) {
  const a = args || {};
  const revenue = a.revenue || {};
  const price = a.price || {};
  const split = a.split || {};
  const depth = a.depth || {};
  const attestation = a.attestation || {};
  const findings = [];

  const revenueKnown = isFiniteNumber(revenue.amountUsd) && revenue.amountUsd > 0;
  findings.push(finding('revenue-known', revenueKnown,
    revenueKnown ? 'Treasury revenue $' + revenue.amountUsd + '.'
      : 'Treasury revenue unknown; fail closed.'));
  findings.push(finding('revenue-proven', revenue.proven === true,
    revenue.proven === true ? 'Revenue proven by a treasury read.'
      : 'Revenue not proven by a treasury read; no buyback is planned against unproven money.'));

  const priceKnown = isFiniteNumber(price.priceUsd) && price.priceUsd > 0;
  findings.push(finding('price-known', priceKnown,
    priceKnown ? 'Token price $' + price.priceUsd + '.'
      : 'Token price unknown; fail closed.'));
  const maxAge = isFiniteNumber(price.maxAgeSeconds) && price.maxAgeSeconds > 0
    ? price.maxAgeSeconds : MAX_PRICE_AGE_SECONDS;
  const priceFresh = priceKnown && isFiniteNumber(price.ageSeconds)
    && price.ageSeconds >= 0 && price.ageSeconds <= maxAge;
  findings.push(finding('price-fresh', priceFresh,
    priceFresh ? 'Price age ' + price.ageSeconds + 's within the ' + maxAge + 's freshness limit.'
      : 'Price age unknown or beyond the ' + maxAge + 's freshness limit; a stale price fails closed.'));

  const splitKnown = isFiniteNumber(split.buybackBps) && split.buybackBps >= 0
    && isFiniteNumber(split.liquidityBps) && split.liquidityBps >= 0
    && isFiniteNumber(split.holdBps) && split.holdBps >= 0;
  const splitSum = splitKnown ? split.buybackBps + split.liquidityBps + split.holdBps : null;
  findings.push(finding('split-sums-to-full', splitKnown && splitSum === 10000,
    splitKnown
      ? 'Split buyback ' + split.buybackBps + ' / liquidity ' + split.liquidityBps + ' / hold ' + split.holdBps + ' bps (sum ' + splitSum + ').'
      : 'Revenue split unknown; fail closed.'));

  const depthKnown = isFiniteNumber(depth.onePercentDepthUsd) && depth.onePercentDepthUsd > 0;
  findings.push(finding('depth-known', depthKnown,
    depthKnown ? '1%-depth $' + depth.onePercentDepthUsd + '.'
      : 'Market depth unknown; impact cannot be checked, so fail closed.'));

  const buybackUsd = revenueKnown && splitKnown ? revenue.amountUsd * split.buybackBps / 10000 : null;
  const ceilingUsd = depthKnown ? maxBuybackUsd(depth.onePercentDepthUsd) : null;
  const impactOk = buybackUsd !== null && ceilingUsd !== null && buybackUsd <= ceilingUsd;
  findings.push(finding('impact-within-ceiling', impactOk,
    buybackUsd !== null && ceilingUsd !== null
      ? 'Buyback $' + round6(buybackUsd) + ' against an impact ceiling of $' + round6(ceilingUsd) + ' (5% of 1%-depth).'
      : 'Impact cannot be checked without a buyback size and a depth figure; fail closed.'));

  const burnPlanned = buybackUsd !== null && buybackUsd > 0;
  const burnAddressKnown = typeof attestation.burnAddress === 'string' && attestation.burnAddress.length > 0;
  findings.push(finding('burn-address-known', !burnPlanned || burnAddressKnown,
    !burnPlanned ? 'No buyback planned; no burn destination required.'
      : burnAddressKnown ? 'Burn destination named.'
        : 'Burn destination unknown; a burn with nowhere proven to send tokens fails closed.'));
  findings.push(finding('burn-address-proven', !burnPlanned || attestation.burnAddressProven === true,
    !burnPlanned ? 'No buyback planned; burn-destination proof not required.'
      : attestation.burnAddressProven === true ? 'Burn destination proven unspendable or supply-reducing.'
        : 'Burn destination not proven unspendable or supply-reducing; fail closed.'));
  const attestationNamed = typeof attestation.method === 'string' && attestation.method.length > 0;
  findings.push(finding('attestation-method-named', !burnPlanned || attestationNamed,
    !burnPlanned ? 'No buyback planned; attestation method not required.'
      : attestationNamed ? 'Attestation method: ' + attestation.method + '.'
        : 'No attestation method named for evidencing the burn; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ready = blockers.length === 0;
  return {
    ok: ready,
    status: ready ? 'buyback-burn-prepared' : 'unknown',
    label: 'SIM',
    execution: 'none — prepare-only plan; no keys, no signing, no trade, no burn',
    buybackUsd: ready ? round6(buybackUsd) : null,
    liquidityUsd: ready ? round6(revenue.amountUsd * split.liquidityBps / 10000) : null,
    holdUsd: ready ? round6(revenue.amountUsd * split.holdBps / 10000) : null,
    estimatedTokensBought: ready ? round6(buybackUsd / price.priceUsd) : null,
    impactBpsOfDepth: ready ? Math.round(buybackUsd / depth.onePercentDepthUsd * 10000) : null,
    impactCeilingUsd: ceilingUsd == null ? null : round6(ceilingUsd),
    attestationRequired: burnPlanned
      ? 'burn transaction receipt plus a before/after total-supply read via ' + (attestationNamed ? attestation.method : 'an unnamed method')
      : null,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessBuybackBurn, maxBuybackUsd, MAX_PRICE_AGE_SECONDS, IMPACT_CEILING_FRACTION };
