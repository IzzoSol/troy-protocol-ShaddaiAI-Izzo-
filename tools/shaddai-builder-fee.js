'use strict';
// Shaddai builder-fee readiness tool for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: no keys, no
// signing, no execution. Builder codes let a builder earn a small fee
// on fills a user routes through them, but only when strict rules
// hold: the builder account must carry real value, the user must have
// approved a maximum from their main wallet, and the per-order fee
// must stay under the venue caps. This tool checks those rules and
// quotes the fee a user would see before approving anything. Any
// missing or unproven input fails closed as UNKNOWN; eligibility is
// never assumed and a fee is never invented.

// Venue caps, in basis points of notional.
const PERP_CAP_BPS = 10; // 0.1% on perps, both sides
const SPOT_CAP_BPS = 100; // 1% on spot, sell side only
const MIN_BUILDER_VALUE_USD = 100; // builder account value floor
const MAX_ACTIVE_APPROVALS = 10; // per user

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

// Builder fee field is expressed in tenths of a basis point:
// 10 units = 1 bp. Convert a bps rate to that field value.
function feeFieldFromBps(bps) {
  return Math.round(bps * 10);
}

function assessBuilderFee(args) {
  const a = args || {};
  const builder = a.builder || {};
  const approval = a.approval || {};
  const order = a.order || {};
  const findings = [];

  const builderValueKnown = isFiniteNumber(builder.accountValueUsd);
  findings.push(finding('builder-value-known', builderValueKnown,
    builderValueKnown ? 'Builder account value $' + builder.accountValueUsd + '.'
      : 'Builder account value unknown; fail closed.'));
  findings.push(finding('builder-value-floor',
    builderValueKnown && builder.accountValueUsd >= MIN_BUILDER_VALUE_USD,
    builderValueKnown && builder.accountValueUsd >= MIN_BUILDER_VALUE_USD
      ? 'Builder account meets the $' + MIN_BUILDER_VALUE_USD + ' value floor.'
      : 'Builder account below the $' + MIN_BUILDER_VALUE_USD + ' value floor; builder fees are not available.'));
  findings.push(finding('builder-standard-mode', builder.accountMode === 'standard',
    builder.accountMode === 'standard' ? 'Builder uses standard account mode.'
      : 'Builder account mode is not proven standard; fail closed.'));

  findings.push(finding('approval-main-wallet', approval.signedByMainWallet === true,
    approval.signedByMainWallet === true ? 'Approval signed by the user main wallet.'
      : 'Builder-fee approval must come from the user main wallet, never an agent wallet; fail closed.'));
  findings.push(finding('approval-active', approval.active === true,
    approval.active === true ? 'Builder-fee approval is active.'
      : 'No active builder-fee approval; fail closed.'));
  const approvalCountKnown = isFiniteNumber(approval.activeApprovals);
  findings.push(finding('approval-count-within-limit',
    approvalCountKnown && approval.activeApprovals <= MAX_ACTIVE_APPROVALS,
    approvalCountKnown ? 'User holds ' + approval.activeApprovals + ' active approvals (limit ' + MAX_ACTIVE_APPROVALS + ').'
      : 'Active approval count unknown; fail closed.'));

  const market = order.market === 'perp' || order.market === 'spot' ? order.market : null;
  findings.push(finding('market-known', market !== null,
    market ? 'Market: ' + market + '.' : 'Market unknown (perp or spot required); fail closed.'));
  findings.push(finding('spot-sell-side-only',
    market !== 'spot' || order.side === 'sell',
    market !== 'spot' ? 'Perp market: builder fee applies to both sides.'
      : order.side === 'sell' ? 'Spot sell: builder fee may apply.'
        : 'Spot builder fees apply on the sell side only; fail closed.'));

  const feeBpsKnown = isFiniteNumber(order.feeBps) && order.feeBps >= 0;
  findings.push(finding('fee-rate-known', feeBpsKnown,
    feeBpsKnown ? 'Requested builder fee ' + order.feeBps + ' bps.' : 'Requested builder fee unknown; fail closed.'));
  const capBps = market === 'spot' ? SPOT_CAP_BPS : PERP_CAP_BPS;
  findings.push(finding('fee-within-venue-cap', feeBpsKnown && market !== null && order.feeBps <= capBps,
    feeBpsKnown && market !== null
      ? 'Venue cap for ' + market + ' is ' + capBps + ' bps.'
      : 'Cannot check the venue cap without a market and a fee rate; fail closed.'));
  const approvedMaxKnown = isFiniteNumber(approval.maxFeeBps);
  findings.push(finding('fee-within-user-approval',
    feeBpsKnown && approvedMaxKnown && order.feeBps <= approval.maxFeeBps,
    approvedMaxKnown ? 'User approved maximum is ' + approval.maxFeeBps + ' bps.'
      : 'User approved maximum unknown; fail closed.'));

  const notionalKnown = isFiniteNumber(order.notionalUsd) && order.notionalUsd > 0;
  findings.push(finding('notional-known', notionalKnown,
    notionalKnown ? 'Order notional $' + order.notionalUsd + '.' : 'Order notional unknown; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ready = blockers.length === 0;
  const feeUsd = ready ? order.notionalUsd * order.feeBps / 10000 : null;
  return {
    ok: ready,
    status: ready ? 'builder-fee-prepared' : 'unknown',
    label: 'SIM',
    execution: 'none — prepare-only; approval and signing stay with the user main wallet',
    feeUsd: feeUsd == null ? null : Math.round(feeUsd * 1e6) / 1e6,
    feeField: ready ? feeFieldFromBps(order.feeBps) : null,
    capBps: market === null ? null : capBps,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessBuilderFee, feeFieldFromBps, PERP_CAP_BPS, SPOT_CAP_BPS, MIN_BUILDER_VALUE_USD, MAX_ACTIVE_APPROVALS };
