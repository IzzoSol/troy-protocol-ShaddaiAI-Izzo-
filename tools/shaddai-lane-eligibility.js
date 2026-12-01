'use strict';
// Shaddai mandate-lane eligibility checker for Troy/Elysium.
//
// Original Shaddai code. Prepare-only: no keys, no signing, no
// execution. Permissioned pools restrict swaps and liquidity to
// allowlisted addresses; Troy's mandate lane works the same way —
// only a real mandate account, inside its caps, may use the cheaper
// agent lane. This checker verifies lane eligibility before any
// intent is prepared: the account must exist onchain, be authorized
// for the lane, be unexpired and unrevoked, and the action must fit
// its remaining daily budget. Anything unproven fails closed as
// UNKNOWN; eligibility is never assumed.

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function assessLaneEligibility(args) {
  const a = args || {};
  const account = a.account || {};
  const action = a.action || {};
  const findings = [];

  const addressOk = typeof account.address === 'string' && ADDRESS_RE.test(account.address);
  findings.push(finding('account-address', addressOk,
    addressOk ? 'Mandate account address well-formed.' : 'Mandate account address missing or malformed; fail closed.'));
  findings.push(finding('account-exists-onchain', account.existsOnchain === true,
    account.existsOnchain === true ? 'Mandate account proven onchain.'
      : 'Mandate account existence not proven onchain; fail closed.'));
  findings.push(finding('lane-authorized', account.laneAuthorized === true,
    account.laneAuthorized === true ? 'Account is authorized for the mandate lane.'
      : 'Account is not proven lane-authorized; fail closed.'));
  findings.push(finding('not-revoked', account.revoked === false,
    account.revoked === false ? 'Mandate is not revoked.'
      : 'Mandate revocation state is revoked or unknown; fail closed.'));

  const nowKnown = isFiniteNumber(a.nowSeconds);
  const expiryKnown = isFiniteNumber(account.expiresAtSeconds);
  findings.push(finding('not-expired', nowKnown && expiryKnown && a.nowSeconds < account.expiresAtSeconds,
    nowKnown && expiryKnown ? 'Mandate expiry checked against the current time.'
      : 'Current time or mandate expiry unknown; fail closed.'));

  const capKnown = isFiniteNumber(account.dailyCapUsd) && account.dailyCapUsd > 0;
  const usedKnown = isFiniteNumber(account.dailyUsedUsd) && account.dailyUsedUsd >= 0;
  const amountKnown = isFiniteNumber(action.amountUsd) && action.amountUsd > 0;
  findings.push(finding('budget-known', capKnown && usedKnown && amountKnown,
    capKnown && usedKnown && amountKnown ? 'Daily budget and action size known.'
      : 'Daily budget or action size unknown; fail closed.'));
  findings.push(finding('within-remaining-budget',
    capKnown && usedKnown && amountKnown && account.dailyUsedUsd + action.amountUsd <= account.dailyCapUsd,
    capKnown && usedKnown && amountKnown
      ? 'Action fits the remaining daily budget.'
      : 'Remaining budget cannot be proven; fail closed.'));

  const kindOk = action.kind === 'swap' || action.kind === 'liquidity';
  findings.push(finding('action-kind-known', kindOk,
    kindOk ? 'Action kind: ' + action.kind + '.' : 'Action kind must be swap or liquidity; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const eligible = blockers.length === 0;
  return {
    ok: eligible,
    status: eligible ? 'lane-eligible' : 'unknown',
    label: 'SIM',
    execution: 'none — prepare-only eligibility check; signing stays with the user',
    remainingBudgetUsd: capKnown && usedKnown
      ? Math.round((account.dailyCapUsd - account.dailyUsedUsd) * 1e6) / 1e6 : null,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessLaneEligibility };
