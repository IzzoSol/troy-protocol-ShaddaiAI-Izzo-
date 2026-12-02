'use strict';
// Shaddai oracle-freshness evaluator for Troy/Elysium price reads.
//
// Original Shaddai code. Read-only and prepare-only: this module never
// holds keys, signs, or executes. It grades a bundle of price reads
// (oracle spot, TWAP, second source) and fails closed as UNKNOWN when
// any required read is missing, stale, or out of tolerance — a stale or
// disagreeing price is never presented as usable.

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseTime(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function finding(name, pass, detail, severity) {
  return { name, pass: !!pass, severity: severity || (pass ? 'ok' : 'block'), detail };
}

function deviationBps(a, b) {
  if (!isFiniteNumber(a) || !isFiniteNumber(b) || a <= 0 || b <= 0) return null;
  return Math.abs(a - b) / b * 10000;
}

function assessOracleFreshness(args) {
  const a = args || {};
  const spot = a.spot || {};
  const twap = a.twap || {};
  const second = a.secondSource || {};
  const nowParsed = parseTime(a.now);
  const now = nowParsed != null ? nowParsed : Date.now();
  const limitsKnown = (a.maxAgeMs === undefined || (isFiniteNumber(a.maxAgeMs) && a.maxAgeMs >= 0))
    && (a.maxDeviationBps === undefined || (isFiniteNumber(a.maxDeviationBps) && a.maxDeviationBps >= 0));
  const maxAgeMs = isFiniteNumber(a.maxAgeMs) && a.maxAgeMs >= 0 ? a.maxAgeMs : 60_000;
  const maxDeviationBps = isFiniteNumber(a.maxDeviationBps) && a.maxDeviationBps >= 0 ? a.maxDeviationBps : 50;
  const findings = [];

  findings.push(finding('now-known', a.now === undefined || nowParsed != null,
    a.now === undefined || nowParsed != null ? 'Evaluation time known.' : 'Evaluation time unparseable; fail closed.'));
  findings.push(finding('limits-known', limitsKnown,
    limitsKnown ? 'Age and deviation limits known.' : 'A limit is present but invalid; fail closed instead of defaulting.'));

  findings.push(finding('spot-price-known', isFiniteNumber(spot.price) && spot.price > 0,
    isFiniteNumber(spot.price) ? 'Spot oracle price ' + spot.price + '.' : 'Spot oracle price unknown; fail closed.'));
  const spotAsOf = parseTime(spot.asOf);
  findings.push(finding('spot-fresh', spotAsOf != null && spotAsOf <= now && now - spotAsOf <= maxAgeMs,
    spotAsOf == null ? 'Spot timestamp missing; freshness unproven.' : 'Spot age ' + Math.max(0, now - spotAsOf) + ' ms (max ' + maxAgeMs + ').'));
  findings.push(finding('spot-block-known', Number.isInteger(spot.block) && spot.block >= 0,
    Number.isInteger(spot.block) ? 'Spot read at block ' + spot.block + '.' : 'Spot block missing; read is unanchored.'));

  findings.push(finding('twap-price-known', isFiniteNumber(twap.price) && twap.price > 0,
    isFiniteNumber(twap.price) ? 'TWAP price ' + twap.price + '.' : 'TWAP price unknown; fail closed.'));
  findings.push(finding('twap-window-known', isFiniteNumber(twap.windowSeconds) && twap.windowSeconds > 0,
    isFiniteNumber(twap.windowSeconds) ? 'TWAP window ' + twap.windowSeconds + 's.' : 'TWAP window missing; TWAP meaning unproven.'));
  // A TWAP/second-source timestamp, when supplied, is graded: a stale
  // corroborating read must not corroborate by coincidence.
  if (twap.asOf !== undefined) {
    const twapAsOf = parseTime(twap.asOf);
    findings.push(finding('twap-fresh', twapAsOf != null && twapAsOf <= now && now - twapAsOf <= maxAgeMs,
      twapAsOf == null ? 'TWAP timestamp unparseable; freshness unproven.' : 'TWAP age ' + Math.max(0, now - twapAsOf) + ' ms (max ' + maxAgeMs + ').'));
  }
  const spotVsTwap = deviationBps(spot.price, twap.price);
  findings.push(finding('spot-twap-agree', spotVsTwap != null && spotVsTwap <= maxDeviationBps,
    spotVsTwap == null ? 'Spot/TWAP deviation cannot be computed; fail closed.'
      : 'Spot vs TWAP deviation ' + Math.round(spotVsTwap) + ' bps (max ' + maxDeviationBps + ').'));

  findings.push(finding('second-source-known', isFiniteNumber(second.price) && second.price > 0,
    isFiniteNumber(second.price) ? 'Second source price ' + second.price + '.' : 'Second source unknown; single-source price is not corroborated.'));
  if (second.asOf !== undefined) {
    const secondAsOf = parseTime(second.asOf);
    findings.push(finding('second-source-fresh', secondAsOf != null && secondAsOf <= now && now - secondAsOf <= maxAgeMs,
      secondAsOf == null ? 'Second-source timestamp unparseable; freshness unproven.' : 'Second-source age ' + Math.max(0, now - secondAsOf) + ' ms (max ' + maxAgeMs + ').'));
  }
  const spotVsSecond = deviationBps(spot.price, second.price);
  findings.push(finding('spot-second-agree', spotVsSecond != null && spotVsSecond <= maxDeviationBps,
    spotVsSecond == null ? 'Spot/second deviation cannot be computed; fail closed.'
      : 'Spot vs second deviation ' + Math.round(spotVsSecond) + ' bps (max ' + maxDeviationBps + ').'));

  const blockers = findings.filter((f) => !f.pass);
  return {
    ok: blockers.length === 0,
    status: blockers.length === 0 ? 'fresh-and-corroborated' : 'unknown',
    label: 'SIM',
    execution: 'none — read-only freshness grading; no keys, no signing, no execution',
    spotVsTwapBps: spotVsTwap == null ? null : Math.round(spotVsTwap * 100) / 100,
    spotVsSecondBps: spotVsSecond == null ? null : Math.round(spotVsSecond * 100) / 100,
    findings,
    blockers: blockers.map((f) => f.name),
    checkedAt: new Date(now).toISOString(),
  };
}

module.exports = { assessOracleFreshness, deviationBps };
