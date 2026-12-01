'use strict';
// Shaddai TWAP slice planner for Troy/Elysium integrations.
//
// Original Shaddai code. Prepare-only: no keys, no signing, no
// execution. Large orders move thin markets; the standard remedy is
// to slice them over time against a time-weighted average price.
// This planner turns a mandate intent into a deterministic slice
// schedule — equal slices, a hard per-slice impact ceiling, a total
// duration cap, and a deviation guard that pauses the plan when the
// live price drifts too far from the TWAP reference. Anything
// missing or implausible fails closed as UNKNOWN; a schedule is
// never invented from partial inputs.

const MAX_SLICES = 200;
const MAX_DURATION_SECONDS = 86400; // 24h
const MAX_SLICE_IMPACT_BPS = 500; // Laws: block above 5% impact

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function planTwapSlices(args) {
  const a = args || {};
  const intent = a.intent || {};
  const market = a.market || {};
  const findings = [];

  const totalKnown = isFiniteNumber(intent.totalUsd) && intent.totalUsd > 0;
  findings.push(finding('total-known', totalKnown,
    totalKnown ? 'Total order $' + intent.totalUsd + '.' : 'Total order size unknown; fail closed.'));

  const slicesKnown = Number.isInteger(intent.slices) && intent.slices >= 2 && intent.slices <= MAX_SLICES;
  findings.push(finding('slices-valid', slicesKnown,
    slicesKnown ? intent.slices + ' slices requested.'
      : 'Slice count must be an integer between 2 and ' + MAX_SLICES + '; fail closed.'));

  const durationKnown = isFiniteNumber(intent.durationSeconds) && intent.durationSeconds > 0
    && intent.durationSeconds <= MAX_DURATION_SECONDS;
  findings.push(finding('duration-valid', durationKnown,
    durationKnown ? 'Duration ' + intent.durationSeconds + 's.'
      : 'Duration must be within 1s and ' + MAX_DURATION_SECONDS + 's; fail closed.'));

  const intervalSeconds = slicesKnown && durationKnown ? intent.durationSeconds / intent.slices : null;
  findings.push(finding('interval-sane', intervalSeconds !== null && intervalSeconds >= 5,
    intervalSeconds === null ? 'Slice interval cannot be computed; fail closed.'
      : 'Slice interval ' + Math.round(intervalSeconds * 100) / 100 + 's (minimum 5s).'));

  const depthKnown = isFiniteNumber(market.depthUsdAt1Pct) && market.depthUsdAt1Pct > 0;
  findings.push(finding('depth-known', depthKnown,
    depthKnown ? 'Depth within 1% of mid: $' + market.depthUsdAt1Pct + '.'
      : 'Market depth unknown; impact cannot be graded.'));
  const sliceUsd = totalKnown && slicesKnown ? intent.totalUsd / intent.slices : null;
  const sliceImpactBps = sliceUsd !== null && depthKnown
    ? sliceUsd / market.depthUsdAt1Pct * 10000 : null; // share of the 1% depth band, in bps of that band
  findings.push(finding('slice-impact-within-laws',
    sliceImpactBps !== null && sliceImpactBps <= MAX_SLICE_IMPACT_BPS,
    sliceImpactBps === null ? 'Slice impact cannot be computed; fail closed.'
      : 'Estimated slice impact ' + Math.round(sliceImpactBps) + ' bps of the 1% depth band (Laws ceiling ' + MAX_SLICE_IMPACT_BPS + ').'));

  const twapKnown = isFiniteNumber(market.twapPx) && market.twapPx > 0;
  const spotKnown = isFiniteNumber(market.spotPx) && market.spotPx > 0;
  const guardKnown = isFiniteNumber(intent.maxDeviationBps) && intent.maxDeviationBps > 0;
  const deviationBps = twapKnown && spotKnown
    ? Math.abs(market.spotPx - market.twapPx) / market.twapPx * 10000 : null;
  findings.push(finding('deviation-guard-clear',
    deviationBps !== null && guardKnown && deviationBps <= intent.maxDeviationBps,
    deviationBps === null ? 'Spot/TWAP deviation cannot be computed; fail closed.'
      : 'Spot deviates ' + Math.round(deviationBps) + ' bps from TWAP'
        + (guardKnown ? ' (guard ' + intent.maxDeviationBps + ' bps).' : '; deviation guard unset, fail closed.')));

  const blockers = findings.filter((f) => !f.pass);
  const planned = blockers.length === 0;
  const schedule = planned
    ? Array.from({ length: intent.slices }, (_, i) => ({
      slice: i + 1,
      atSecond: Math.round(intervalSeconds * i * 100) / 100,
      usd: Math.round(sliceUsd * 1e6) / 1e6,
    })) : null;
  return {
    ok: planned,
    status: planned ? 'twap-plan-prepared' : 'unknown',
    label: 'SIM',
    execution: 'none — prepare-only schedule; signing and execution stay with the user',
    sliceUsd: sliceUsd === null ? null : Math.round(sliceUsd * 1e6) / 1e6,
    intervalSeconds: intervalSeconds === null ? null : Math.round(intervalSeconds * 100) / 100,
    estimatedSliceImpactBps: sliceImpactBps === null ? null : Math.round(sliceImpactBps),
    spotTwapDeviationBps: deviationBps === null ? null : Math.round(deviationBps),
    schedule,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { planTwapSlices, MAX_SLICES, MAX_DURATION_SECONDS, MAX_SLICE_IMPACT_BPS };
