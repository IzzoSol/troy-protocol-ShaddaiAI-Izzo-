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
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function finding(name, pass, detail, severity) {
  return { name, pass: !!pass, severity: severity || (pass ? 'ok' : 'block'), detail };
}

function deviationBps(a, b) {
  if (!isFiniteNumber(a) || !isFiniteNumber(b) || b <= 0) return null;
  return Math.abs(a - b) / b * 10000;
}

function assessOracleFreshness(args) {
  const a = args || {};
  const spot = a.spot || {};
  const twap = a.twap || {};
  const second = a.secondSource || {};
  const now = parseTime(a.now) || Date.now();
  const maxAgeMs = isFiniteNumber(a.maxAgeMs) ? a.maxAgeMs : 60_000;
  const maxDeviationBps = isFiniteNumber(a.maxDeviationBps) ? a.maxDeviationBps : 50;
  const findings = [];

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
  const spotVsTwap = deviationBps(spot.price, twap.price);
  findings.push(finding('spot-twap-agree', spotVsTwap != null && spotVsTwap <= maxDeviationBps,
    spotVsTwap == null ? 'Spot/TWAP deviation cannot be computed; fail closed.'
      : 'Spot vs TWAP deviation ' + Math.round(spotVsTwap) + ' bps (max ' + maxDeviationBps + ').'));

  findings.push(finding('second-source-known', isFiniteNumber(second.price) && second.price > 0,
    isFiniteNumber(second.price) ? 'Second source price ' + second.price + '.' : 'Second source unknown; single-source price is not corroborated.'));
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
