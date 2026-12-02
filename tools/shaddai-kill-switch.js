'use strict';
// Shaddai mandate kill-switch and refusal-log auditor for
// Troy/Elysium integrations.
//
// Original Shaddai code. Read-only: it verifies whether a mandate
// kill switch should be tripped and whether the refusal log behind
// it is intact — it halts nothing itself, holds no keys, and signs
// nothing. Five rules trip the switch: a revoked mandate, an
// expired mandate, an exhausted daily cap, three consecutive
// refusals, and a stale oracle. The log must be well-formed with
// monotonic timestamps. Missing or malformed inputs fail closed as
// UNKNOWN: an unverifiable switch is never reported clear.

const MAX_CONSECUTIVE_REFUSALS = 3; // trailing refusals that trip the switch
const MAX_ORACLE_AGE_SECONDS = 30; // oracle older than this is stale

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

// Returns problem strings for the refusal log; empty means well-formed.
function logProblems(log, now) {
  const problems = [];
  if (!Array.isArray(log)) return ['refusal log is not an array'];
  let previous = null;
  log.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object') {
      problems.push('entry ' + i + ' is not an object');
      return;
    }
    if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
      problems.push('entry ' + i + ' has no reason');
    }
    if (!isFiniteNumber(entry.atSeconds) || entry.atSeconds < 0) {
      problems.push('entry ' + i + ' has no valid timestamp');
      return;
    }
    if (previous !== null && entry.atSeconds < previous) {
      problems.push('entry ' + i + ' timestamp goes backwards');
    }
    if (now !== null && entry.atSeconds > now) {
      problems.push('entry ' + i + ' timestamp is in the future');
    }
    previous = entry.atSeconds;
  });
  return problems;
}

function auditKillSwitch(args) {
  const a = args || {};
  const mandate = a.mandate || {};
  const oracle = a.oracle || {};
  const now = isFiniteNumber(a.nowSeconds) && a.nowSeconds >= 0 ? a.nowSeconds : null;
  const findings = [];
  const firedRules = [];

  findings.push(finding('clock-known', now !== null,
    now !== null ? 'Auditing at t=' + now + 's.' : 'Current time unknown; fail closed.'));

  const revokedKnown = typeof mandate.revoked === 'boolean';
  if (revokedKnown && mandate.revoked) firedRules.push('mandate-revoked');
  findings.push(finding('revocation-known', revokedKnown,
    !revokedKnown ? 'Revocation state unknown; fail closed.'
      : mandate.revoked ? 'Mandate revoked; rule fired.' : 'Mandate not revoked.'));

  const expiryKnown = isFiniteNumber(mandate.expiresAtSeconds) && mandate.expiresAtSeconds >= 0;
  const expired = expiryKnown && now !== null && now >= mandate.expiresAtSeconds;
  if (expired) firedRules.push('mandate-expired');
  findings.push(finding('expiry-known', expiryKnown && now !== null,
    !(expiryKnown && now !== null) ? 'Mandate expiry cannot be graded; fail closed.'
      : expired ? 'Mandate expired at t=' + mandate.expiresAtSeconds + 's; rule fired.'
        : 'Mandate expires at t=' + mandate.expiresAtSeconds + 's.'));

  const capKnown = isFiniteNumber(mandate.dailyCapUsd) && mandate.dailyCapUsd > 0;
  const usedKnown = isFiniteNumber(mandate.dailyUsedUsd) && mandate.dailyUsedUsd >= 0;
  const capExhausted = capKnown && usedKnown && mandate.dailyUsedUsd >= mandate.dailyCapUsd;
  if (capExhausted) firedRules.push('daily-cap-exhausted');
  findings.push(finding('daily-cap-known', capKnown && usedKnown,
    !(capKnown && usedKnown) ? 'Daily mandate budget unknown; fail closed.'
      : capExhausted ? 'Daily cap exhausted; rule fired.'
        : 'Daily budget $' + mandate.dailyUsedUsd + ' used of $' + mandate.dailyCapUsd + '.'));

  const problems = logProblems(a.refusalLog, now);
  const logIntact = problems.length === 0;
  const log = Array.isArray(a.refusalLog) ? a.refusalLog : [];
  // Every entry in a refusal log is a refusal, so the trailing run of
  // consecutive refusals is the whole log when the log is intact.
  const consecutiveRefusals = logIntact ? log.length : null;
  const refusalTrip = logIntact && consecutiveRefusals >= MAX_CONSECUTIVE_REFUSALS;
  if (refusalTrip) firedRules.push('consecutive-refusals');
  findings.push(finding('refusal-log-intact', logIntact,
    logIntact
      ? log.length + ' refusal(s) logged, timestamps monotonic.'
      : 'Refusal log malformed: ' + problems.join('; ') + '; fail closed.'));
  findings.push(finding('refusal-run-known', logIntact,
    !logIntact ? 'Consecutive-refusal run cannot be graded; fail closed.'
      : refusalTrip ? consecutiveRefusals + ' consecutive refusals; rule fired.'
        : consecutiveRefusals + ' consecutive refusal(s), under the trip threshold.'));

  const oracleKnown = isFiniteNumber(oracle.updatedAtSeconds) && oracle.updatedAtSeconds >= 0;
  const oracleAge = oracleKnown && now !== null ? now - oracle.updatedAtSeconds : null;
  const oracleSane = oracleAge !== null && oracleAge >= 0;
  const oracleStale = oracleSane && oracleAge > MAX_ORACLE_AGE_SECONDS;
  if (oracleStale) firedRules.push('stale-oracle');
  findings.push(finding('oracle-known', oracleSane,
    !oracleSane ? 'Oracle freshness cannot be graded; fail closed.'
      : oracleStale ? 'Oracle age ' + oracleAge + 's exceeds ' + MAX_ORACLE_AGE_SECONDS + 's; rule fired.'
        : 'Oracle age ' + oracleAge + 's.'));

  const blockers = findings.filter((f) => !f.pass);
  const verified = blockers.length === 0;
  const switchState = !verified ? 'unknown' : firedRules.length > 0 ? 'tripped' : 'clear';
  return {
    ok: verified,
    status: verified ? 'switch-' + switchState : 'unknown',
    switchState,
    tripped: verified ? firedRules.length > 0 : null,
    firedRules: verified ? firedRules : [],
    label: 'SIM',
    execution: 'none — read-only audit; the switch itself is operated elsewhere, nothing is halted here',
    failClosedAction: switchState === 'clear'
      ? 'no trip rule fired on verified data'
      : 'halt — ' + (switchState === 'tripped' ? 'a trip rule fired' : 'switch state unknown'),
    consecutiveRefusals,
    oracleAgeSeconds: oracleSane ? oracleAge : null,
    logIntegrity: {
      intact: logIntact,
      entries: Array.isArray(a.refusalLog) ? a.refusalLog.length : null,
      monotonic: logIntact,
      problems,
    },
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { auditKillSwitch, MAX_CONSECUTIVE_REFUSALS, MAX_ORACLE_AGE_SECONDS };
