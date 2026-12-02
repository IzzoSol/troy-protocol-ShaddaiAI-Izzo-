'use strict';
// Shaddai creator-rewards claim-and-route planner for Troy/Elysium
// integrations.
//
// Original Shaddai code. Read-only and prepare-only: no keys, no
// signing, no execution, no network calls. Creator fees on a
// bonding-curve launchpad accrue in the quote asset (SOL or USDC),
// never in the traded coin, at a 0.300% creator share of the 1.25%
// total fee (verified 2026-12-01). This planner takes a proven
// accrued balance and a routing split — Troy mandate paper desk,
// liquidity, buyback/burn, hold — and prepares the claim-and-route
// plan the creator would sign themselves. It is non-custodial by
// construction: Shaddai holds no keys and no funds, and any custody
// claim in the inputs fails closed. Unproven accrual, splits that
// do not sum to 10000 bps, a mandate leg without an active mandate
// and remaining daily budget, or an invalid claim path all fail
// closed as UNKNOWN; a route is never invented.

const CREATOR_FEE_BPS = 30; // 0.300% creator share (verified 2026-12-01)
const TOTAL_FEE_BPS = 125; // 1.25% total bonding-curve fee
const QUOTE_ASSETS = ['SOL', 'USDC'];
const CLAIM_METHODS = ['collect_creator_fee_v2', 'collect_coin_creator_fee'];
const SHARING_CONFIG_CLAIM_METHOD = 'pump-fees';
const MAX_LEVERAGE = 3; // Troy Laws: 3x maximum leverage
const MICRO = 1e6;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function round6(value) {
  return Math.round(value * MICRO) / MICRO;
}

// Creator fee, in quote units, earned on a quote-denominated volume
// at the 0.300% creator share.
function creatorFeeForVolumeQuote(volumeQuote) {
  if (!isFiniteNumber(volumeQuote) || volumeQuote < 0) return null;
  return volumeQuote * CREATOR_FEE_BPS / 10000;
}

// Split an integer micro total across bps shares exactly: floor each
// share, then hand the leftover micros to the largest fractional
// remainders so the parts sum to the total to the micro.
function splitMicro(totalMicro, bpsList) {
  const raw = bpsList.map((bps) => totalMicro * bps / 10000);
  const parts = raw.map((v) => Math.floor(v));
  let leftover = totalMicro - parts.reduce((s, v) => s + v, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((x, y) => y.frac - x.frac || x.i - y.i);
  for (let k = 0; leftover > 0 && k < order.length; k += 1) {
    parts[order[k].i] += 1;
    leftover -= 1;
  }
  return parts;
}

const LEGS = ['mandate', 'liquidity', 'buybackBurn', 'hold'];

function planCreatorRewardsRoute(args) {
  const a = args || {};
  const accrual = a.accrual || {};
  const coin = a.coin || {};
  const split = a.split || {};
  const mandate = a.mandate || {};
  const custody = a.custody || {};
  const findings = [];

  const amountKnown = isFiniteNumber(accrual.amountQuote) && accrual.amountQuote > 0;
  findings.push(finding('accrual-known', amountKnown,
    amountKnown ? 'Accrued creator fees ' + accrual.amountQuote + ' quote units.'
      : 'Accrued creator fees unknown; fail closed.'));
  findings.push(finding('accrual-proven', accrual.proven === true,
    accrual.proven === true ? 'Accrual proven by an onchain read.'
      : 'Accrual not proven by an onchain read; no route is planned against unproven fees.'));

  const quoteAssetKnown = QUOTE_ASSETS.includes(accrual.quoteAsset);
  findings.push(finding('quote-asset-known', quoteAssetKnown,
    quoteAssetKnown ? 'Creator fees accrue in ' + accrual.quoteAsset + ' (quote asset).'
      : 'Quote asset must be SOL or USDC; creator fees are never collected in the traded coin.'));

  // Claim path: coins with a sharing configuration must claim through
  // Pump Fees; other coins use a collect instruction. An unknown
  // sharing state fails closed because the path cannot be chosen.
  const sharingKnown = typeof coin.sharingConfig === 'boolean';
  const claimMethod = typeof coin.claimMethod === 'string' ? coin.claimMethod : null;
  const claimPathValid = sharingKnown && (coin.sharingConfig
    ? claimMethod === SHARING_CONFIG_CLAIM_METHOD
    : CLAIM_METHODS.includes(claimMethod));
  findings.push(finding('claim-path-valid', claimPathValid,
    !sharingKnown ? 'Coin sharing-configuration state unknown; claim path cannot be chosen, fail closed.'
      : coin.sharingConfig
        ? 'Sharing-config coin: claim must use Pump Fees' + (claimPathValid ? '.' : '; named method does not match, fail closed.')
        : 'Standard coin: claim uses a collect instruction' + (claimPathValid ? ' (' + claimMethod + ').' : '; named method is not a collect instruction, fail closed.')));

  const bpsList = LEGS.map((leg) => split[leg + 'Bps']);
  const splitsKnown = bpsList.every((bps) => Number.isInteger(bps) && bps >= 0 && bps <= 10000);
  findings.push(finding('splits-known', splitsKnown,
    splitsKnown ? 'All routing shares are whole bps in range.'
      : 'Routing shares unknown, fractional, or negative; fail closed.'));
  const splitsSum = splitsKnown ? bpsList.reduce((s, v) => s + v, 0) : null;
  findings.push(finding('splits-sum-10000', splitsSum === 10000,
    splitsSum === 10000 ? 'Routing shares sum to 10000 bps.'
      : 'Routing shares sum to ' + (splitsSum === null ? 'an unknown total' : splitsSum + ' bps') + ', not 10000; fail closed.'));

  const totalMicro = amountKnown ? Math.round(accrual.amountQuote * MICRO) : null;
  const partsMicro = totalMicro !== null && splitsSum === 10000 ? splitMicro(totalMicro, bpsList) : null;
  const mandateQuote = partsMicro !== null ? partsMicro[0] / MICRO : null;
  const mandateLegPlanned = splitsKnown && split.mandateBps > 0;

  // The mandate leg trades under Troy Laws: an active, unrevoked
  // mandate, kill switch clear, leverage at most 3x, and the leg
  // inside the remaining daily budget. The budget is denominated in
  // USD, so a quote price is required to check it.
  const priceKnown = isFiniteNumber(a.quotePriceUsd) && a.quotePriceUsd > 0;
  const mandateUsd = mandateQuote !== null && priceKnown ? mandateQuote * a.quotePriceUsd : null;
  findings.push(finding('mandate-active', !mandateLegPlanned || mandate.active === true,
    !mandateLegPlanned ? 'No mandate leg planned; no mandate required.'
      : mandate.active === true ? 'Mandate leg references an active mandate.'
        : 'Mandate leg planned without an active mandate; fail closed.'));
  findings.push(finding('mandate-not-revoked', !mandateLegPlanned || mandate.revoked === false,
    !mandateLegPlanned ? 'No mandate leg planned; revocation state not required.'
      : mandate.revoked === false ? 'Mandate is not revoked.'
        : 'Mandate revoked or revocation state unknown; fail closed.'));
  findings.push(finding('kill-switch-clear', !mandateLegPlanned || mandate.killSwitchEngaged === false,
    !mandateLegPlanned ? 'No mandate leg planned; kill-switch state not required.'
      : mandate.killSwitchEngaged === false ? 'Kill switch is clear.'
        : 'Kill switch engaged or state unknown; fail closed.'));
  const leverageKnown = isFiniteNumber(mandate.maxLeverage) && mandate.maxLeverage > 0;
  findings.push(finding('leverage-within-laws', !mandateLegPlanned || (leverageKnown && mandate.maxLeverage <= MAX_LEVERAGE),
    !mandateLegPlanned ? 'No mandate leg planned; leverage not required.'
      : leverageKnown ? 'Mandate max leverage ' + mandate.maxLeverage + 'x (Laws ceiling ' + MAX_LEVERAGE + 'x).'
        : 'Mandate leverage unknown; fail closed.'));
  const budgetKnown = isFiniteNumber(mandate.remainingDailyBudgetUsd) && mandate.remainingDailyBudgetUsd >= 0;
  findings.push(finding('mandate-budget-known', !mandateLegPlanned || budgetKnown,
    !mandateLegPlanned ? 'No mandate leg planned; daily budget not required.'
      : budgetKnown ? 'Remaining daily budget $' + mandate.remainingDailyBudgetUsd + '.'
        : 'Remaining daily budget unknown; fail closed.'));
  findings.push(finding('mandate-leg-within-budget',
    !mandateLegPlanned || (mandateUsd !== null && budgetKnown && mandateUsd <= mandate.remainingDailyBudgetUsd),
    !mandateLegPlanned ? 'No mandate leg planned; nothing to fit in the budget.'
      : mandateUsd === null ? 'Mandate leg cannot be valued in USD without a quote price; budget cannot be checked, fail closed.'
        : 'Mandate leg $' + round6(mandateUsd) + ' against remaining daily budget $' + mandate.remainingDailyBudgetUsd + '.'));

  // Custody: this planner never holds keys or funds. Any input that
  // claims custody — a custodial model, a custody flag, or key
  // holding — fails closed, and the plan is user-signed throughout.
  const custodyClaimed = custody.model === 'custodial' || custody.claimsCustody === true || custody.holdsKeys === true;
  findings.push(finding('non-custodial', !custodyClaimed && custody.model === 'non-custodial',
    custodyClaimed ? 'Input claims custody; this planner is non-custodial and fails closed on any custody claim.'
      : custody.model === 'non-custodial' ? 'Non-custodial: Shaddai holds no keys and no funds.'
        : 'Custody model not stated as non-custodial; fail closed.'));
  findings.push(finding('user-signed', custody.userSigned === true,
    custody.userSigned === true ? 'Claim and every transfer are signed by the creator.'
      : 'User-signed execution not confirmed; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ready = blockers.length === 0;
  const legsQuote = {};
  const legsUsd = {};
  LEGS.forEach((leg, i) => {
    legsQuote[leg] = ready ? partsMicro[i] / MICRO : null;
    legsUsd[leg] = ready && priceKnown ? round6(partsMicro[i] / MICRO * a.quotePriceUsd) : null;
  });
  return {
    ok: ready,
    status: ready ? 'creator-rewards-route-prepared' : 'unknown',
    label: 'SIM',
    execution: 'none — prepare-only claim-and-route plan; the claim and every transfer are user-signed, Shaddai holds no keys or funds',
    custody: 'non-custodial — creator claims and signs; Shaddai holds no keys, no funds, no withdrawal power',
    quoteAsset: quoteAssetKnown ? accrual.quoteAsset : null,
    totalQuote: ready ? totalMicro / MICRO : null,
    totalUsd: ready && priceKnown ? round6(totalMicro / MICRO * a.quotePriceUsd) : null,
    legsQuote,
    legsUsd,
    claimMethod: ready ? claimMethod : null,
    claimPlan: ready ? [
      'creator signs the ' + claimMethod + ' claim for ' + totalMicro / MICRO + ' ' + accrual.quoteAsset,
      'mandate leg ' + legsQuote.mandate + ' ' + accrual.quoteAsset + ' routes to the Troy mandate paper desk inside its remaining daily budget',
      'liquidity leg ' + legsQuote.liquidity + ' ' + accrual.quoteAsset + ' is prepared for pool liquidity by the creator',
      'buyback/burn leg ' + legsQuote.buybackBurn + ' ' + accrual.quoteAsset + ' is prepared for the buyback planner; no trade or burn is executed here',
      'hold leg ' + legsQuote.hold + ' ' + accrual.quoteAsset + ' stays in the creator wallet',
    ] : [],
    costBeforeCharge: ready
      ? 'mandate leg cost is shown before any charge: ' + legsQuote.mandate + ' ' + accrual.quoteAsset
        + (legsUsd.mandate !== null ? ' ($' + legsUsd.mandate + ')' : '')
      : null,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = {
  planCreatorRewardsRoute,
  creatorFeeForVolumeQuote,
  splitMicro,
  CREATOR_FEE_BPS,
  TOTAL_FEE_BPS,
  QUOTE_ASSETS,
  CLAIM_METHODS,
  SHARING_CONFIG_CLAIM_METHOD,
  MAX_LEVERAGE,
};
