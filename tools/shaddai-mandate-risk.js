'use strict';
// Shaddai mandate risk monitor for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only: no keys, no signing, no
// execution. Perpetuals dashboards live or die on three numbers — how
// much leverage is really on, how far the liquidation price sits from
// the mark, and whether the day's mandate budget is already spent.
// This monitor computes those from a position snapshot and grades the
// mandate against hard Laws: leverage never above 3x, a minimum
// liquidation buffer, and a daily-loss circuit breaker. Missing or
// inconsistent inputs fail closed as UNKNOWN; a healthy grade is
// never invented from partial data.

const MAX_LEVERAGE = 3; // Troy Laws ceiling
const MIN_LIQ_BUFFER_BPS = 500; // mark must sit at least 5% from liquidation
const WARN_LIQ_BUFFER_BPS = 1500; // under 15% buffer reads as tight

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function assessMandateRisk(args) {
  const a = args || {};
  const pos = a.position || {};
  const mandate = a.mandate || {};
  const findings = [];

  const equityKnown = isFiniteNumber(pos.equityUsd) && pos.equityUsd > 0;
  findings.push(finding('equity-known', equityKnown,
    equityKnown ? 'Account equity $' + pos.equityUsd + '.' : 'Account equity unknown; fail closed.'));
  const notionalKnown = isFiniteNumber(pos.notionalUsd) && pos.notionalUsd >= 0;
  findings.push(finding('notional-known', notionalKnown,
    notionalKnown ? 'Position notional $' + pos.notionalUsd + '.' : 'Position notional unknown; fail closed.'));

  const leverage = equityKnown && notionalKnown ? pos.notionalUsd / pos.equityUsd : null;
  findings.push(finding('leverage-within-laws', leverage !== null && leverage <= MAX_LEVERAGE,
    leverage === null ? 'Leverage cannot be computed; fail closed.'
      : 'Effective leverage ' + leverage.toFixed(2) + 'x (Laws ceiling ' + MAX_LEVERAGE + 'x).'));

  const markKnown = isFiniteNumber(pos.markPx) && pos.markPx > 0;
  const liqKnown = isFiniteNumber(pos.liquidationPx) && pos.liquidationPx > 0;
  findings.push(finding('prices-known', markKnown && liqKnown,
    markKnown && liqKnown ? 'Mark and liquidation prices present.'
      : 'Mark or liquidation price missing; fail closed.'));
  const liqBufferBps = markKnown && liqKnown
    ? Math.abs(pos.markPx - pos.liquidationPx) / pos.markPx * 10000 : null;
  findings.push(finding('liquidation-buffer', liqBufferBps !== null && liqBufferBps >= MIN_LIQ_BUFFER_BPS,
    liqBufferBps === null ? 'Liquidation buffer cannot be computed; fail closed.'
      : 'Liquidation buffer ' + Math.round(liqBufferBps) + ' bps (minimum ' + MIN_LIQ_BUFFER_BPS + ' bps).'));

  const dailyCapKnown = isFiniteNumber(mandate.dailyCapUsd) && mandate.dailyCapUsd > 0;
  const dailyUsedKnown = isFiniteNumber(mandate.dailyUsedUsd) && mandate.dailyUsedUsd >= 0;
  findings.push(finding('daily-budget-known', dailyCapKnown && dailyUsedKnown,
    dailyCapKnown && dailyUsedKnown
      ? 'Daily budget $' + mandate.dailyUsedUsd + ' used of $' + mandate.dailyCapUsd + '.'
      : 'Daily mandate budget unknown; fail closed.'));
  findings.push(finding('daily-circuit-breaker',
    dailyCapKnown && dailyUsedKnown && mandate.dailyUsedUsd < mandate.dailyCapUsd,
    dailyCapKnown && dailyUsedKnown
      ? (mandate.dailyUsedUsd < mandate.dailyCapUsd
        ? 'Daily budget not exhausted; circuit breaker clear.'
        : 'Daily budget exhausted; circuit breaker tripped.')
      : 'Circuit breaker state unknown; fail closed.'));

  const fundingKnown = isFiniteNumber(pos.fundingRateBpsPerHour);
  findings.push(finding('funding-known', fundingKnown,
    fundingKnown ? 'Funding rate ' + pos.fundingRateBpsPerHour + ' bps/hour.'
      : 'Funding rate unknown; carry cost cannot be graded.'));

  const blockers = findings.filter((f) => !f.pass);
  const graded = blockers.length === 0;
  let grade = 'unknown';
  if (graded) {
    grade = liqBufferBps >= WARN_LIQ_BUFFER_BPS ? 'healthy' : 'tight';
  }
  const fundingCostPerDayUsd = graded && notionalKnown
    ? Math.round(pos.notionalUsd * pos.fundingRateBpsPerHour / 10000 * 24 * 1e6) / 1e6 : null;
  return {
    ok: graded,
    status: graded ? 'risk-graded' : 'unknown',
    grade,
    label: 'SIM',
    execution: 'none — read-only risk grade; no keys, no signing, no execution',
    leverage: leverage === null ? null : Math.round(leverage * 100) / 100,
    liquidationBufferBps: liqBufferBps === null ? null : Math.round(liqBufferBps),
    dailyRemainingUsd: dailyCapKnown && dailyUsedKnown
      ? Math.round((mandate.dailyCapUsd - mandate.dailyUsedUsd) * 1e6) / 1e6 : null,
    fundingCostPerDayUsd,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessMandateRisk, MAX_LEVERAGE, MIN_LIQ_BUFFER_BPS, WARN_LIQ_BUFFER_BPS };
