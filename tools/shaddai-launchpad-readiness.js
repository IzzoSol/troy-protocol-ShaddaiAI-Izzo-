'use strict';
// Shaddai launchpad-integration readiness checker for Troy/Elysium.
//
// Original Shaddai code. Read-only grading: no keys, no signing, no
// execution, no deployment. This checker grades whether a launcher
// integration is ready for mandate-aware paper integration with Troy on
// Elysium: pool configuration, fee lane, mandate hooks, oracle/TWAP
// wiring, disclosure, and license/attribution preservation. Readiness
// is fail-closed — every checklist item must pass, so a single missing,
// unstated, or inconsistent item grades the whole integration
// not-ready. Checklist completion is reported for visibility only; it
// never substitutes for readiness. A public-only launcher with no
// mandate hooks grades not-ready here on purpose: this grades
// mandate-aware readiness, not generic launch readiness.

const MAX_FEE_TIER_BPS = 1000;
const MAX_BUILDER_FEE_BPS = 500;
const MAX_ORACLE_AGE_MS = 300_000; // a freshness policy laxer than 5 minutes blocks
const MIN_TWAP_WINDOW_SECONDS = 60;
const MAX_DEVIATION_BPS = 500;
const MIN_RISK_TEXT_CHARS = 40;
const RANGE_MODELS = ['full-range', 'concentrated'];
const FEE_LANES = ['public', 'mandate'];
// Disclosure copy that promises an outcome blocks readiness outright.
const BANNED_DISCLOSURE_PHRASES = [
  'guaranteed',
  'risk-free',
  'risk free',
  'will moon',
  'price will',
  'assured return',
  'cannot lose',
  "can't lose",
];

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function item(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function section(name, items) {
  const passed = items.filter((i) => i.pass).length;
  return { name, pass: passed === items.length, passed, total: items.length, items };
}

function assessLaunchpadReadiness(args) {
  const a = args || {};
  const launcher = a.launcher || {};
  const pool = a.pool || {};
  const fees = a.fees || {};
  const hooks = a.mandateHooks || {};
  const oracle = a.oracle || {};
  const disclosure = a.disclosure || {};
  const license = a.license || {};

  const identity = section('identity', [
    item('launcher-name-stated', isNonEmptyString(launcher.name),
      isNonEmptyString(launcher.name) ? 'Launcher: ' + launcher.name + '.'
        : 'Launcher name unstated; fail closed.'),
    item('launcher-version-stated', isNonEmptyString(launcher.version),
      isNonEmptyString(launcher.version) ? 'Launcher version: ' + launcher.version + '.'
        : 'Launcher version unstated; the graded artifact is unidentified.'),
  ]);

  const pairStated = isNonEmptyString(pool.baseAsset) && isNonEmptyString(pool.quoteAsset)
    && pool.baseAsset !== pool.quoteAsset;
  const rangeStated = RANGE_MODELS.includes(pool.rangeModel)
    && (pool.rangeModel !== 'concentrated'
      || (Number.isInteger(pool.tickSpacing) && pool.tickSpacing > 0));
  const poolConfig = section('pool-config', [
    item('pool-pair-stated', pairStated,
      pairStated ? 'Pair: ' + pool.baseAsset + ' / ' + pool.quoteAsset + '.'
        : 'Pool pair must state two distinct assets; fail closed.'),
    item('pool-fee-tier-stated',
      Number.isInteger(pool.feeTierBps) && pool.feeTierBps >= 1 && pool.feeTierBps <= MAX_FEE_TIER_BPS,
      Number.isInteger(pool.feeTierBps)
        ? 'Fee tier ' + pool.feeTierBps + ' bps (allowed 1..' + MAX_FEE_TIER_BPS + ').'
        : 'Pool fee tier unstated; fail closed.'),
    item('pool-range-model-stated', rangeStated,
      rangeStated ? 'Range model: ' + pool.rangeModel
        + (pool.rangeModel === 'concentrated' ? ' (tick spacing ' + pool.tickSpacing + ').' : '.')
        : 'Range model must be one of ' + RANGE_MODELS.join(', ')
          + ', with a positive tick spacing when concentrated.'),
    item('pool-initial-liquidity-plan-stated',
      isFiniteNumber(pool.initialLiquidityUsd) && pool.initialLiquidityUsd > 0,
      isFiniteNumber(pool.initialLiquidityUsd)
        ? 'Stated initial-liquidity plan $' + pool.initialLiquidityUsd + ' (paper plan, not live liquidity).'
        : 'Initial-liquidity plan unstated; fail closed.'),
    item('pool-creator-stated', isNonEmptyString(pool.creatorRef),
      isNonEmptyString(pool.creatorRef) ? 'Pool creator reference stated.'
        : 'Pool creator unstated; accountability unproven.'),
  ]);

  const split = fees.feeSplit || {};
  const splitValid = ['creatorBps', 'protocolBps', 'lpBps'].every(
    (k) => Number.isInteger(split[k]) && split[k] >= 0 && split[k] <= 10000)
    && split.creatorBps + split.protocolBps + split.lpBps === 10000;
  const feeLane = section('fee-lane', [
    item('fee-lane-known', FEE_LANES.includes(fees.feeLane),
      FEE_LANES.includes(fees.feeLane) ? 'Fee lane: ' + fees.feeLane + '.'
        : 'Fee lane must be one of ' + FEE_LANES.join(', ') + '; fail closed.'),
    item('builder-fee-capped',
      Number.isInteger(fees.builderFeeBps) && fees.builderFeeBps >= 0
        && fees.builderFeeBps <= MAX_BUILDER_FEE_BPS,
      Number.isInteger(fees.builderFeeBps)
        ? 'Builder fee ' + fees.builderFeeBps + ' bps (cap ' + MAX_BUILDER_FEE_BPS + ').'
        : 'Builder fee unstated; an unstated fee is an uncapped fee, fail closed.'),
    item('fee-recipient-stated', isNonEmptyString(fees.feeRecipientRef),
      isNonEmptyString(fees.feeRecipientRef) ? 'Fee recipient reference stated.'
        : 'Fee recipient unstated; fail closed.'),
    item('fee-split-sums-10000', splitValid,
      splitValid ? 'Fee split creator ' + split.creatorBps + ' / protocol ' + split.protocolBps
        + ' / LP ' + split.lpBps + ' bps.'
        : 'Fee split must state creator, protocol, and LP shares summing to exactly 10000 bps.'),
  ]);

  const mandateHooks = section('mandate-hooks', [
    item('mandate-required', hooks.mandateRequired === true,
      hooks.mandateRequired === true ? 'Mandate required for agent-lane actions.'
        : 'Mandate requirement not affirmed; mandate-aware readiness unproven.'),
    item('cap-hook-present', hooks.capCheckHook === true,
      hooks.capCheckHook === true ? 'Cap-check hook wired.'
        : 'Cap-check hook missing or unstated; fail closed.'),
    item('expiry-hook-present', hooks.expiryCheckHook === true,
      hooks.expiryCheckHook === true ? 'Expiry-check hook wired.'
        : 'Expiry-check hook missing or unstated; fail closed.'),
    item('revocation-hook-present', hooks.revocationCheckHook === true,
      hooks.revocationCheckHook === true ? 'Revocation-check hook wired.'
        : 'Revocation-check hook missing or unstated; fail closed.'),
  ]);

  const oracleTwap = section('oracle-twap', [
    item('oracle-source-stated', isNonEmptyString(oracle.source),
      isNonEmptyString(oracle.source) ? 'Oracle source: ' + oracle.source + '.'
        : 'Oracle source unstated; fail closed.'),
    item('oracle-freshness-policy-stated',
      isFiniteNumber(oracle.maxAgeMs) && oracle.maxAgeMs > 0 && oracle.maxAgeMs <= MAX_ORACLE_AGE_MS,
      isFiniteNumber(oracle.maxAgeMs)
        ? 'Freshness policy max age ' + oracle.maxAgeMs + ' ms (allowed up to ' + MAX_ORACLE_AGE_MS + ').'
        : 'Oracle freshness policy unstated; fail closed.'),
    item('twap-window-stated',
      isFiniteNumber(oracle.twapWindowSeconds) && oracle.twapWindowSeconds >= MIN_TWAP_WINDOW_SECONDS,
      isFiniteNumber(oracle.twapWindowSeconds)
        ? 'TWAP window ' + oracle.twapWindowSeconds + 's (minimum ' + MIN_TWAP_WINDOW_SECONDS + 's).'
        : 'TWAP window unstated; fail closed.'),
    item('deviation-guard-stated',
      isFiniteNumber(oracle.maxDeviationBps) && oracle.maxDeviationBps > 0
        && oracle.maxDeviationBps <= MAX_DEVIATION_BPS,
      isFiniteNumber(oracle.maxDeviationBps)
        ? 'Spot/TWAP deviation guard ' + oracle.maxDeviationBps + ' bps (cap ' + MAX_DEVIATION_BPS + ').'
        : 'Deviation guard unstated; fail closed.'),
    item('second-source-stated', isNonEmptyString(oracle.secondSource),
      isNonEmptyString(oracle.secondSource) ? 'Second price source: ' + oracle.secondSource + '.'
        : 'No second source; a single-source price is not corroborated.'),
  ]);

  const riskText = isNonEmptyString(disclosure.riskText) ? disclosure.riskText : '';
  const disclosureCopy = (riskText + ' '
    + (isNonEmptyString(disclosure.marketingText) ? disclosure.marketingText : '')).toLowerCase();
  const bannedFound = BANNED_DISCLOSURE_PHRASES.filter((p) => disclosureCopy.includes(p));
  const disclosureSection = section('disclosure', [
    item('disclosure-risk-stated', riskText.trim().length >= MIN_RISK_TEXT_CHARS,
      riskText.trim().length >= MIN_RISK_TEXT_CHARS
        ? 'Risk disclosure stated (' + riskText.trim().length + ' chars).'
        : 'Risk disclosure missing or under ' + MIN_RISK_TEXT_CHARS + ' chars; fail closed.'),
    item('disclosure-no-outcome-claim', bannedFound.length === 0 && riskText.length > 0,
      bannedFound.length === 0
        ? 'Disclosure copy carries no outcome promise.'
        : 'Disclosure copy contains outcome-promise language: ' + bannedFound.join(', ') + '.'),
    item('disclosure-unaudited-stated', disclosure.unauditedStated === true,
      disclosure.unauditedStated === true ? 'Unaudited status disclosed.'
        : 'Unaudited status not disclosed; fail closed.'),
    item('disclosure-sim-label-acknowledged', disclosure.simLabelAcknowledged === true,
      disclosure.simLabelAcknowledged === true
        ? 'Integration labelled SIM/paper until live proof exists.'
        : 'SIM/paper labelling not acknowledged; fail closed.'),
  ]);

  const upstreamStated = isNonEmptyString(license.upstreamLicense);
  const isBsl = upstreamStated && license.upstreamLicense.toUpperCase().includes('BSL');
  const changeDateKnown = !isBsl
    || (isNonEmptyString(license.changeDate) && Number.isFinite(Date.parse(license.changeDate)));
  const licenseSection = section('license-attribution', [
    item('upstream-license-stated', upstreamStated,
      upstreamStated ? 'Upstream license: ' + license.upstreamLicense + '.'
        : 'Upstream license unstated; fail closed.'),
    item('attribution-preserved', license.attributionPreserved === true,
      license.attributionPreserved === true ? 'Upstream attribution and license notices preserved.'
        : 'Attribution preservation not affirmed; fail closed.'),
    item('bsl-change-date-stated', upstreamStated && changeDateKnown,
      !upstreamStated ? 'Upstream license unstated; change-date duty unproven.'
        : isBsl ? 'BSL change date stated: ' + license.changeDate + '.'
          : 'Upstream license is not BSL; no change date required.'),
    item('original-code-attested', license.originalCodeOnly === true,
      license.originalCodeOnly === true
        ? 'Integration code attested as original work for this fork context.'
        : 'Original-code attestation missing; fail closed.'),
    item('bsl-production-boundary', license.productionUseClaimed === false,
      license.productionUseClaimed === false
        ? 'No production use claimed under the upstream license boundary.'
        : 'Production-use boundary not explicitly respected; fail closed.'),
  ]);

  const sections = [identity, poolConfig, feeLane, mandateHooks, oracleTwap, disclosureSection, licenseSection];
  const allItems = sections.flatMap((s) => s.items);
  const blockers = allItems.filter((i) => !i.pass).map((i) => i.name);
  const ready = blockers.length === 0;
  const passedCount = allItems.length - blockers.length;

  return {
    ok: ready,
    status: ready ? 'launchpad-ready-paper' : 'not-ready',
    label: 'SIM',
    execution: 'none — readiness grading only; no deployment, no keys, no signing, no execution',
    readiness: ready ? 'ready' : 'not-ready',
    checklist: { passed: passedCount, total: allItems.length },
    checklistCompletionPct: Math.round(passedCount / allItems.length * 10000) / 100,
    completionNote: 'completion is informational only; readiness requires every item to pass',
    sections,
    blockers,
  };
}

module.exports = {
  assessLaunchpadReadiness,
  MAX_FEE_TIER_BPS,
  MAX_BUILDER_FEE_BPS,
  MAX_ORACLE_AGE_MS,
  MIN_TWAP_WINDOW_SECONDS,
  BANNED_DISCLOSURE_PHRASES,
};
