'use strict';
// Pump.fun creator rewards -> Troy agent trading planner — SIM / PROPOSAL only.
// Original Shaddai code (2026-12-01). Paper planner: holds NO keys, signs
// NOTHING, custodies NOTHING, executes NO live trades. It takes only
// already-received creator-fee / callout amounts (never forecasts rewards),
// checks a route quote (minimum-received + expiry), a destination surface,
// and mandate caps/Laws, then outputs a paper route+intent plan or named
// blockers. The user signs every leg in their own wallet in any live design.
//
// Laws: leverage <=3x, price impact >5% blocked, kill switch halts,
// refusal log on every blocker, cost shown before charge (plan requires
// costAcknowledged to be ready). sharing_config unknown fails closed.
// Restricted OR unknown eligibility blocks leverage (and, for any trading
// intent, fails closed entirely). No routing around a geoblock, ever.

const crypto = require('crypto');

const LAWS = Object.freeze({
  MAX_LEVERAGE: 3,
  MAX_PRICE_IMPACT_PCT: 5,
  LABEL: 'SIM',
  EXECUTION: 'none — paper plan only; no keys, no signing, no custody, no live trades',
  NO_GUARANTEE: 'Paper plan only. No reward, return, or fill is guaranteed, promised, or forecast.',
  SIGNER: 'user_wallet_only — user signs every leg; Shaddai signs nothing',
});

const SURFACES = Object.freeze(['HyperEVM', 'Elysium', 'HyperCore']);

const BLOCKER = Object.freeze({
  NO_RECEIVED_FUNDS: 'NO_RECEIVED_FUNDS',
  FORECAST_REWARDS_BLOCKED: 'FORECAST_REWARDS_BLOCKED',
  SHARING_CONFIG_UNKNOWN: 'SHARING_CONFIG_UNKNOWN',
  INVALID_SOURCE: 'INVALID_SOURCE',
  INVALID_DESTINATION: 'INVALID_DESTINATION_SURFACE',
  QUOTE_UNAVAILABLE: 'QUOTE_UNAVAILABLE',
  MISSING_MINIMUM_RECEIVED: 'MISSING_MINIMUM_RECEIVED',
  STALE_QUOTE: 'STALE_QUOTE',
  ROUTE_EXCEEDS_RECEIVED: 'ROUTE_EXCEEDS_RECEIVED',
  RESTRICTED_OR_UNKNOWN: 'RESTRICTED_OR_UNKNOWN_ELIGIBILITY',
  LEVERAGE_ELIGIBILITY_UNKNOWN: 'LEVERAGE_BLOCKED_ELIGIBILITY_UNKNOWN',
  KILL_SWITCH: 'KILL_SWITCH',
  MANDATE_EXPIRED: 'MANDATE_EXPIRED',
  MANDATE_REVOKED: 'MANDATE_REVOKED',
  LEVERAGE_CAP: 'LEVERAGE_EXCEEDS_3X_LAW',
  IMPACT_CAP: 'PRICE_IMPACT_ABOVE_5PCT_BLOCKED',
  PER_TRADE_CAP: 'PER_TRADE_CAP',
  DAILY_CAP: 'DAILY_CAP',
  ASSET_NOT_ALLOWED: 'ASSET_NOT_ALLOWED',
  POOL_NOT_ALLOWED: 'POOL_NOT_ALLOWED',
  ORACLE_UNKNOWN: 'ORACLE_UNKNOWN',
  ORACLE_STALE: 'ORACLE_STALE',
  SLIPPAGE_EXCEEDED: 'SLIPPAGE_EXCEEDED',
  COST_NOT_ACKNOWLEDGED: 'COST_NOT_ACKNOWLEDGED',
  INVALID_INTENT: 'INVALID_INTENT',
});

function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }
function round(x, dp) { const f = Math.pow(10, dp == null ? 6 : dp); return Math.round(x * f) / f; }
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function parseTime(v) { if (v == null) return null; if (typeof v === 'number') return Number.isFinite(v) ? v : null; const t = Date.parse(v); return Number.isFinite(t) ? t : null; }

// Claim branch for one creator-fee source. sharing_config unknown fails closed.
function claimBranch(src) {
  if (src.type === 'callout') return { branch: 'callout_received_usdc', instruction: null, note: 'Callout USDC already received in user wallet; discretionary, no entitlement.' };
  if (src.sharingConfigStatus === 'present') return { branch: 'pump_fees', instruction: null, note: 'sharing_config present — Pump Fees program distribution path; direct collect fails. User signs.' };
  if (src.venue === 'amm') return { branch: 'amm_direct', instruction: 'collect_coin_creator_fee', note: 'AMM coin creator vault; payout in pool quote asset. User signs.' };
  return { branch: 'bonding_curve_direct', instruction: 'collect_creator_fee_v2', note: 'Bonding-curve creator vault; payout in pool quote asset. User signs.' };
}

/**
 * Plan a paper route+intent. Returns { ok, status, plan|null, blockers, refusalLog }.
 * Collects ALL named blockers (not just the first) so the user sees the full list.
 */
function planPumpRewardsRoute(input) {
  const inp = input || {};
  const now = parseTime(inp.now) != null ? parseTime(inp.now) : Date.now();
  const blockers = [];
  const block = (code, message) => blockers.push({ code, message, at: new Date(now).toISOString(), label: LAWS.LABEL });

  // --- 1. Sources: already-received only; never forecast ---
  const sources = Array.isArray(inp.sources) ? inp.sources : [];
  let totalReceived = 0;
  const claimSteps = [];
  if (sources.length === 0) block(BLOCKER.NO_RECEIVED_FUNDS, 'No funding sources supplied; nothing received to plan with.');
  for (const s of sources) {
    if (!s || (s.type !== 'creator_fee' && s.type !== 'callout')) { block(BLOCKER.INVALID_SOURCE, 'Source type must be creator_fee or callout.'); continue; }
    if (s.expected === true || s.forecast === true || s.received !== true) {
      block(BLOCKER.FORECAST_REWARDS_BLOCKED, 'Only already-received amounts are plannable; expected/forecast rewards are never promised or auto-spent.');
      continue;
    }
    const amt = num(s.amount);
    if (amt == null || amt <= 0) { block(BLOCKER.INVALID_SOURCE, 'Received source needs a positive amount.'); continue; }
    if (s.type === 'creator_fee') {
      if (s.sharingConfigStatus !== 'absent' && s.sharingConfigStatus !== 'present') {
        block(BLOCKER.SHARING_CONFIG_UNKNOWN, 'sharing_config status unknown — fail closed. Read coin state first; direct claim may fail.');
        continue;
      }
      if (s.venue !== 'bonding_curve' && s.venue !== 'amm') { block(BLOCKER.INVALID_SOURCE, 'Creator-fee source needs venue bonding_curve or amm.'); continue; }
    }
    totalReceived = round(totalReceived + amt, 6);
    claimSteps.push({ type: s.type, amount: amt, asset: s.asset || 'SOL', ...claimBranch(s), signer: 'user_wallet_only', shaddaiSigns: false });
  }
  if (sources.length > 0 && totalReceived <= 0 && !blockers.some(b => b.code === BLOCKER.FORECAST_REWARDS_BLOCKED)) {
    block(BLOCKER.NO_RECEIVED_FUNDS, 'No countable received funds after fail-closed checks.');
  }

  // --- 2. Destination surface ---
  if (!SURFACES.includes(inp.destinationSurface)) {
    block(BLOCKER.INVALID_DESTINATION, 'Destination must be one of ' + SURFACES.join(', ') + '.');
  }

  // --- 3. Route quote: minimum-received + expiry, never invented ---
  const q = inp.routeQuote || null;
  let route = null;
  if (q == null) {
    block(BLOCKER.QUOTE_UNAVAILABLE, 'Route quote unavailable — fail closed. Do not invent a route or price.');
  } else {
    const expiresAt = parseTime(q.expiresAt);
    const minimumReceived = num(q.minimumReceived);
    const legs = Array.isArray(q.legs) ? q.legs : [];
    if (legs.length === 0) block(BLOCKER.QUOTE_UNAVAILABLE, 'Quote has no legs — fail closed.');
    if (minimumReceived == null || minimumReceived < 0) block(BLOCKER.MISSING_MINIMUM_RECEIVED, 'Quote missing minimumReceived — fail closed; user must see the floor before signing.');
    if (expiresAt == null) block(BLOCKER.QUOTE_UNAVAILABLE, 'Quote missing expiry — fail closed.');
    else if (now > expiresAt) block(BLOCKER.STALE_QUOTE, 'Quote expired — fail closed. Re-quote before user signs.');
    const routeAmount = num(q.inputAmount);
    if (routeAmount != null && totalReceived > 0 && routeAmount > totalReceived) {
      block(BLOCKER.ROUTE_EXCEEDS_RECEIVED, 'Route input ' + routeAmount + ' exceeds received funds ' + totalReceived + '; never plan on money not received.');
    }
    if (legs.length && minimumReceived != null && expiresAt != null && now <= expiresAt) {
      route = {
        label: LAWS.LABEL, live: false, source: q.source || 'fixture_mock',
        destinationSurface: inp.destinationSurface,
        legs: legs.map(l => ({ type: l.type || 'bridge', from: l.from || null, to: l.to || null, provider: l.provider || 'mock', fee: num(l.fee) || 0, feeAsset: l.feeAsset || q.feeAsset || null, signer: 'user_wallet_only', shaddaiSigns: false })),
        totalFees: round(legs.reduce((s, l) => s + (num(l.fee) || 0), 0), 6),
        minimumReceived, receivedAsset: q.receivedAsset || null,
        expiresAtIso: new Date(expiresAt).toISOString(),
        note: 'Re-check live quote at signing time. Elysium canonical exit ~5.5 days — do not route funds needed back quickly.',
      };
    }
  }

  // --- 4. Mandate + Laws ---
  const m = inp.mandate || {};
  const intent = inp.intent || {};
  const leverage = intent.leverage == null ? 1 : num(intent.leverage);
  // Eligibility: must be explicitly clear (userRestricted === false AND eligibilityKnown === true).
  const eligibilityClear = m.userRestricted === false && m.eligibilityKnown === true;
  if (m.killSwitchEngaged === true) block(BLOCKER.KILL_SWITCH, 'Kill switch engaged; all planning halted until owner releases it.');
  if (m.revoked === true) block(BLOCKER.MANDATE_REVOKED, 'Mandate revoked; fail closed.');
  const mExp = parseTime(m.expiresAt);
  if (mExp == null || mExp <= now) block(BLOCKER.MANDATE_EXPIRED, 'Mandate expiry missing or past; fail closed.');
  if (!eligibilityClear) {
    block(BLOCKER.RESTRICTED_OR_UNKNOWN, 'User restricted or eligibility unknown — fail closed. Never route around a geoblock (no VPN/proxy/straw-man).');
    if (leverage != null && leverage > 1) block(BLOCKER.LEVERAGE_ELIGIBILITY_UNKNOWN, 'Leverage blocked: eligibility is restricted or unknown. Leverage requires proven eligibility.');
  }
  if (intent.kind != null && intent.kind !== 'trade') block(BLOCKER.INVALID_INTENT, 'Only trade intents are plannable; withdrawals are never prepared (agent has no withdrawal power).');
  if (intent.side !== 'buy' && intent.side !== 'sell') block(BLOCKER.INVALID_INTENT, 'Trade side must be buy or sell.');
  if (Array.isArray(m.allowedAssets) && m.allowedAssets.length && !m.allowedAssets.includes(intent.asset)) block(BLOCKER.ASSET_NOT_ALLOWED, 'Asset not in mandate allowlist.');
  if (Array.isArray(m.allowedPools) && m.allowedPools.length && !m.allowedPools.includes(intent.pool)) block(BLOCKER.POOL_NOT_ALLOWED, 'Pool not in mandate allowlist.');
  const amountUsd = num(intent.amountUsd);
  if (amountUsd == null || amountUsd <= 0) block(BLOCKER.INVALID_INTENT, 'Intent amountUsd must be positive.');
  else {
    if (num(m.perTradeCapUsd) != null && amountUsd > m.perTradeCapUsd) block(BLOCKER.PER_TRADE_CAP, 'Amount $' + amountUsd + ' exceeds per-trade cap $' + m.perTradeCapUsd + '.');
    const spent = num(m.spentTodayUsd) || 0;
    if (num(m.dailyCapUsd) != null && spent + amountUsd > m.dailyCapUsd) block(BLOCKER.DAILY_CAP, 'Spent today $' + spent + ' + $' + amountUsd + ' exceeds daily cap $' + m.dailyCapUsd + '.');
  }
  if (leverage == null || leverage < 1) block(BLOCKER.INVALID_INTENT, 'Leverage must be a finite number >= 1x.');
  else {
    if (leverage > LAWS.MAX_LEVERAGE) block(BLOCKER.LEVERAGE_CAP, 'Leverage ' + leverage + 'x exceeds the 3x hard law; refused, never clamped.');
    else if (num(m.leverageCap) != null && leverage > m.leverageCap) block(BLOCKER.LEVERAGE_CAP, 'Leverage ' + leverage + 'x exceeds mandate cap ' + m.leverageCap + 'x.');
  }
  const impact = num(intent.priceImpactPct);
  if (impact == null || impact < 0) block(BLOCKER.IMPACT_CAP, 'Price impact missing; cannot prove within limits. Fail closed.');
  else if (impact > LAWS.MAX_PRICE_IMPACT_PCT) block(BLOCKER.IMPACT_CAP, 'Price impact ' + impact + '% exceeds the 5% hard law; blocked.');
  else if (num(m.maxImpactPct) != null && impact > m.maxImpactPct) block(BLOCKER.IMPACT_CAP, 'Price impact ' + impact + '% exceeds mandate max ' + m.maxImpactPct + '%.');

  // Oracle / slippage / cost-before-charge
  const oraclePrice = num(intent.oraclePrice);
  const oracleAsOf = parseTime(intent.oracleAsOf);
  const maxOracleAgeMs = num(m.maxOracleAgeMs) != null ? m.maxOracleAgeMs : 30000;
  let slippageBps = null;
  if (oraclePrice == null || oraclePrice <= 0) block(BLOCKER.ORACLE_UNKNOWN, 'Oracle price unknown; slippage cannot be proven. No read, no plan.');
  else if (oracleAsOf == null || oracleAsOf > now || now - oracleAsOf > maxOracleAgeMs) block(BLOCKER.ORACLE_STALE, 'Oracle stale or untimestamped (max age ' + maxOracleAgeMs + ' ms); fail closed.');
  else if (num(intent.expectedPrice) == null || intent.expectedPrice <= 0) block(BLOCKER.SLIPPAGE_EXCEEDED, 'Expected price missing; slippage vs oracle cannot be computed. Fail closed.');
  else {
    slippageBps = round(Math.abs(intent.expectedPrice - oraclePrice) / oraclePrice * 10000, 4);
    if (num(m.maxSlippageBps) != null && slippageBps > m.maxSlippageBps) block(BLOCKER.SLIPPAGE_EXCEEDED, 'Slippage ' + slippageBps + ' bps exceeds mandate max ' + m.maxSlippageBps + ' bps.');
  }
  const laneFeeBps = num(intent.laneFeeBps);
  let costEstimate = null;
  if (amountUsd != null && amountUsd > 0 && laneFeeBps != null && laneFeeBps >= 0 && slippageBps != null) {
    const laneFeeUsd = round(amountUsd * laneFeeBps / 10000, 6);
    const slippageCostUsd = round(amountUsd * slippageBps / 10000, 6);
    costEstimate = { laneFeeBps, laneFeeUsd, slippageBps, slippageCostUsd, routeFees: route ? route.totalFees : null, totalEstimatedCostUsd: round(laneFeeUsd + slippageCostUsd, 6), shownBeforeCharge: true, note: 'Cost shown before any charge. Plan is ready only after explicit cost acknowledgement.' };
  }
  if (inp.costAcknowledged !== true) block(BLOCKER.COST_NOT_ACKNOWLEDGED, 'Cost must be shown and explicitly acknowledged before this plan is ready; no charge without acknowledgement.');

  const ok = blockers.length === 0;
  let plan = null;
  if (ok) {
    plan = {
      kind: 'pump-rewards-paper-plan', label: LAWS.LABEL, live: false,
      execution: LAWS.EXECUTION, signer: LAWS.SIGNER, shaddaiSigns: false, custody: 'none', keysStored: false,
      totalReceived, claimSteps, route,
      unsignedIntent: {
        kind: 'mandate-paper-intent', unsigned: true, signing: 'none — planner holds no keys and cannot sign',
        asset: intent.asset, pool: intent.pool, side: intent.side, amountUsd, leverage,
        priceImpactPct: impact, oraclePrice, expectedPrice: intent.expectedPrice,
        checksPassed: ['received-funds-only', 'sharing-config-known', 'quote-fresh-with-minimum-received', 'destination-named', 'eligibility-clear', 'kill-switch-clear', 'mandate-live', 'caps-ok', 'leverage-within-3x', 'impact-within-5pct', 'oracle-fresh', 'slippage-ok', 'cost-acknowledged'],
        costEstimate,
      },
      costEstimate,
      preparedAt: new Date(now).toISOString(),
      disclaimer: LAWS.NO_GUARANTEE,
    };
    plan.planId = sha256(JSON.stringify(plan));
  }
  return {
    ok, status: ok ? 'paper_plan_ready' : 'blocked', label: LAWS.LABEL, live: false,
    execution: LAWS.EXECUTION, signer: LAWS.SIGNER, shaddaiSigns: false, custody: 'none',
    totalReceived, costEstimate, plan,
    blockers, refusalLog: blockers.map((b, i) => ({ seq: i + 1, ...b })),
    disclaimer: LAWS.NO_GUARANTEE,
  };
}

module.exports = { LAWS, SURFACES, BLOCKER, planPumpRewardsRoute };
