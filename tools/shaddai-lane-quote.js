'use strict';
// Shaddai agent-lane quote tool for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: no keys, no
// signing, no execution. Given a proven pool fee configuration (base
// fee and mandate agent fee, in pips) and a trade size, it quotes the
// mandate-lane cost versus the public cost and the saving — the number
// a user should see before approving anything. Missing or implausible
// configuration fails closed as UNKNOWN; a saving is never invented.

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

function assessLaneQuote(args) {
  const a = args || {};
  const cfg = a.poolConfig || {};
  const amountUsd = a.amountUsd;
  const findings = [];

  findings.push(finding('amount-known', isFiniteNumber(amountUsd) && amountUsd > 0,
    isFiniteNumber(amountUsd) ? 'Trade size $' + amountUsd + '.' : 'Trade size unknown; fail closed.'));
  // Pips are onchain integers; 1,000,000 pips = 100% of notional, so a
  // larger or fractional fee is an implausible configuration, not a quote.
  findings.push(finding('base-fee-known', Number.isInteger(cfg.baseFeePips) && cfg.baseFeePips > 0 && cfg.baseFeePips <= 1_000_000,
    isFiniteNumber(cfg.baseFeePips) ? 'Base fee ' + cfg.baseFeePips + ' pips.' : 'Base fee unknown; fail closed.'));
  findings.push(finding('agent-fee-known', Number.isInteger(cfg.agentFeePips) && cfg.agentFeePips >= 0 && cfg.agentFeePips <= 1_000_000,
    isFiniteNumber(cfg.agentFeePips) ? 'Agent fee ' + cfg.agentFeePips + ' pips.' : 'Agent fee unknown; fail closed.'));
  const laneDiscount = isFiniteNumber(cfg.baseFeePips) && isFiniteNumber(cfg.agentFeePips)
    && cfg.agentFeePips < cfg.baseFeePips;
  findings.push(finding('agent-lane-discounted', laneDiscount,
    laneDiscount ? 'Mandate lane is cheaper than the public lane.'
      : 'No mandate discount in this configuration; do not claim a saving.'));
  findings.push(finding('config-proven', cfg.proven === true,
    cfg.proven === true ? 'Fee configuration proven by an onchain read.'
      : 'Fee configuration not proven by an onchain read; quote stays unknown.'));
  // Extreme sizes overflow fee arithmetic to Infinity (which JSON
  // would render as null beside ok:true); such a quote is not a quote.
  const rawMandate = feeFor(amountUsd, cfg.agentFeePips);
  const rawPublic = feeFor(amountUsd, cfg.baseFeePips);
  const feesFinite = isFiniteNumber(rawMandate) && isFiniteNumber(rawPublic)
    && isFiniteNumber(rawMandate * 1e6) && isFiniteNumber(rawPublic * 1e6);
  findings.push(finding('fees-finite', feesFinite,
    feesFinite ? 'Quoted fees are finite.' : 'Fee arithmetic overflows at this size; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const quoted = blockers.length === 0;
  const mandateFeeUsd = quoted ? feeFor(amountUsd, cfg.agentFeePips) : null;
  const publicFeeUsd = quoted ? feeFor(amountUsd, cfg.baseFeePips) : null;
  return {
    ok: quoted,
    status: quoted ? 'lane-quote-ready' : 'unknown',
    label: 'SIM',
    execution: 'none — read-only quote; no keys, no signing, no execution',
    mandateFeeUsd: mandateFeeUsd == null ? null : Math.round(mandateFeeUsd * 1e6) / 1e6,
    publicFeeUsd: publicFeeUsd == null ? null : Math.round(publicFeeUsd * 1e6) / 1e6,
    savingUsd: quoted ? Math.round((publicFeeUsd - mandateFeeUsd) * 1e6) / 1e6 : null,
    savingBps: quoted ? Math.round((cfg.baseFeePips - cfg.agentFeePips) / cfg.baseFeePips * 10000) : null,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessLaneQuote, feeFor };
