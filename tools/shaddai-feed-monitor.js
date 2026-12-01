'use strict';
// Shaddai oracle feed monitor for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only: no keys, no signing, no
// execution, and it never writes price updates. Production oracle
// networks keep feeds trustworthy with three paired triggers: a
// deviation threshold, a heartbeat (maximum silence), and a
// confidence band. This monitor grades a Poseidon-style feed against
// all three — staleness versus its maxAge, deviation versus a
// reference price in bps, and confidence width — and returns one
// alert state. Missing inputs fail closed as UNKNOWN; a feed is
// never called live on partial evidence.

const DEFAULT_MAX_AGE_SECONDS = 30; // Poseidon maxAge
const DEFAULT_DEVIATION_ALERT_BPS = 50;
const DEFAULT_MAX_CONFIDENCE_BPS = 100;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function assessFeedHealth(args) {
  const a = args || {};
  const feed = a.feed || {};
  const limits = a.limits || {};
  const maxAge = isFiniteNumber(limits.maxAgeSeconds) && limits.maxAgeSeconds > 0
    ? limits.maxAgeSeconds : DEFAULT_MAX_AGE_SECONDS;
  const deviationAlert = isFiniteNumber(limits.deviationAlertBps) && limits.deviationAlertBps > 0
    ? limits.deviationAlertBps : DEFAULT_DEVIATION_ALERT_BPS;
  const maxConfidence = isFiniteNumber(limits.maxConfidenceBps) && limits.maxConfidenceBps > 0
    ? limits.maxConfidenceBps : DEFAULT_MAX_CONFIDENCE_BPS;
  const findings = [];

  const priceKnown = isFiniteNumber(feed.price) && feed.price > 0;
  findings.push(finding('price-known', priceKnown,
    priceKnown ? 'Feed price ' + feed.price + '.' : 'Feed price unknown; fail closed.'));
  const ageKnown = isFiniteNumber(feed.ageSeconds) && feed.ageSeconds >= 0;
  findings.push(finding('age-known', ageKnown,
    ageKnown ? 'Feed age ' + feed.ageSeconds + 's.' : 'Feed age unknown; fail closed.'));
  findings.push(finding('heartbeat-live', ageKnown && feed.ageSeconds <= maxAge,
    ageKnown ? 'Heartbeat limit ' + maxAge + 's.' : 'Heartbeat cannot be graded without an age.'));

  const refKnown = isFiniteNumber(feed.referencePrice) && feed.referencePrice > 0;
  const deviationBps = priceKnown && refKnown
    ? Math.abs(feed.price - feed.referencePrice) / feed.referencePrice * 10000 : null;
  findings.push(finding('deviation-within-threshold',
    deviationBps !== null && deviationBps <= deviationAlert,
    deviationBps === null ? 'Deviation cannot be computed without a reference price; fail closed.'
      : 'Deviation ' + Math.round(deviationBps) + ' bps (alert above ' + deviationAlert + ' bps).'));

  const confKnown = isFiniteNumber(feed.confidenceBps) && feed.confidenceBps >= 0;
  findings.push(finding('confidence-tight', confKnown && feed.confidenceBps <= maxConfidence,
    confKnown ? 'Confidence band ' + feed.confidenceBps + ' bps (maximum ' + maxConfidence + ' bps).'
      : 'Confidence band unknown; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const live = blockers.length === 0;
  let alert = 'unknown';
  if (live) alert = 'none';
  else if (ageKnown && feed.ageSeconds > maxAge) alert = 'stale-feed';
  else if (deviationBps !== null && deviationBps > deviationAlert) alert = 'deviation-breach';
  else if (confKnown && feed.confidenceBps > maxConfidence) alert = 'wide-confidence';
  return {
    ok: live,
    status: live ? 'feed-live' : 'unknown',
    alert,
    label: 'SIM',
    execution: 'none — read-only monitor; it never writes price updates',
    deviationBps: deviationBps === null ? null : Math.round(deviationBps),
    maxAgeSeconds: maxAge,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessFeedHealth, DEFAULT_MAX_AGE_SECONDS, DEFAULT_DEVIATION_ALERT_BPS, DEFAULT_MAX_CONFIDENCE_BPS };
