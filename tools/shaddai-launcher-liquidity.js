'use strict';
// Shaddai launcher liquidity planner for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: this module does
// not hold keys, sign, custody funds, add or remove liquidity, or
// execute anything. It evaluates a proposed launcher pool/depth
// mandate on paper — capital, price range, impermanent-loss budget,
// mandate expiry and caps, fee assumptions, and oracle freshness —
// and answers "paper-ready" only when every gate is proven. Missing,
// stale, or inconsistent inputs fail closed as blocked, with named
// refusal reasons; a plan is never invented from partial inputs.
//
// Simulation math (SIM, simplified and conservative):
// - LP-vs-hold is computed for a constant-product position. Full-range
//   uses the closed form LP = V0*sqrt(m), hold = V0*(m+1)/2 for price
//   multiplier m. Concentrated ranges use the standard sqrt-price
//   liquidity relation, including out-of-range states where the
//   position sits entirely in one asset.
// - Fee income = daily volume * fee rate * capital share of pool TVL
//   * horizon days * in-range fraction. No concentration uplift is
//   credited: a narrow range earns no invented bonus in this planner,
//   only the explicit in-range haircut the caller supplies.
// - Exit cost = fixed gas + (exit slippage + unwind fee) applied to
//   the LP value being withdrawn. Fees are approximated as quote USD
//   at the horizon; that approximation is part of the SIM label.

const MAX_HORIZON_DAYS = 365;
const MAX_FEE_BPS = 1000; // 10% sanity ceiling on assumed pool fee
const MAX_SCENARIOS = 25;
const MIN_RANGE_WIDTH_BPS = 200; // concentrated range at least 2% wide in total
const MIN_RANGE_BUFFER_BPS = 100; // entry at least 1% from either bound
const DEFAULT_MAX_ORACLE_AGE_MS = 60_000;
const DAY_MS = 86_400_000;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseTime(value) {
  if (isFiniteNumber(value)) return value;
  if (!value) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function round(value, places) {
  if (!isFiniteNumber(value)) return null;
  const f = 10 ** places;
  return Math.round(value * f) / f;
}

function finding(name, pass, detail, severity) {
  return { name, pass: !!pass, severity: severity || (pass ? 'ok' : 'block'), detail };
}

// Pure LP-vs-hold simulation for one price multiplier.
// Price is quote units per one base unit. Returns null when the
// position cannot be described from the inputs (fail closed).
function simulateLpVsHold(args) {
  const a = args || {};
  const capital = a.capitalUsd;
  const entry = a.entryPrice;
  const m = a.priceMultiplier;
  if (!isFiniteNumber(capital) || capital <= 0) return null;
  if (!isFiniteNumber(entry) || entry <= 0) return null;
  if (!isFiniteNumber(m) || m <= 0) return null;

  const price = entry * m;
  let initialBase;
  let initialQuote;
  let lpValue;
  let inRange;

  if (a.rangeMode === 'full') {
    initialBase = capital / (2 * entry);
    initialQuote = capital / 2;
    lpValue = capital * Math.sqrt(m);
    inRange = true;
  } else if (a.rangeMode === 'concentrated') {
    const lower = a.rangeLowerPrice;
    const upper = a.rangeUpperPrice;
    if (!isFiniteNumber(lower) || !isFiniteNumber(upper)) return null;
    if (!(lower > 0 && lower < entry && entry < upper)) return null;
    const s0 = Math.sqrt(entry);
    const sa = Math.sqrt(lower);
    const sb = Math.sqrt(upper);
    const s = Math.sqrt(price);
    // Liquidity implied by the capital at the entry price:
    // V0 = L * (2*s0 - sa - s0^2/sb).
    const liquidity = capital / (2 * s0 - sa - (s0 * s0) / sb);
    initialBase = liquidity * (1 / s0 - 1 / sb);
    initialQuote = liquidity * (s0 - sa);
    if (price <= lower) {
      lpValue = liquidity * (1 / sa - 1 / sb) * price;
      inRange = price === lower;
    } else if (price >= upper) {
      lpValue = liquidity * (sb - sa);
      inRange = price === upper;
    } else {
      lpValue = liquidity * (1 / s - 1 / sb) * price + liquidity * (s - sa);
      inRange = true;
    }
  } else {
    return null;
  }

  const holdValue = initialBase * price + initialQuote;
  if (!isFiniteNumber(lpValue) || !isFiniteNumber(holdValue) || holdValue <= 0) return null;
  const ilLossUsd = holdValue - lpValue;
  return {
    priceMultiplier: m,
    scenarioPrice: price,
    initialBaseAmount: initialBase,
    initialQuoteAmount: initialQuote,
    lpValueUsd: lpValue,
    holdValueUsd: holdValue,
    ilLossUsd,
    ilLossPct: (ilLossUsd / holdValue) * 100,
    inRange,
  };
}

// Exit-cost estimate for withdrawing a position worth lpValueUsd.
function estimateExitCost(args) {
  const a = args || {};
  if (!isFiniteNumber(a.lpValueUsd) || a.lpValueUsd < 0) return null;
  if (!isFiniteNumber(a.gasUsd) || a.gasUsd < 0) return null;
  if (!isFiniteNumber(a.slippageBps) || a.slippageBps < 0) return null;
  if (!isFiniteNumber(a.unwindFeeBps) || a.unwindFeeBps < 0) return null;
  return a.gasUsd + (a.lpValueUsd * (a.slippageBps + a.unwindFeeBps)) / 10000;
}

function planLauncherLiquidity(args) {
  const a = args || {};
  const proposal = a.proposal || {};
  const mandate = a.mandate || {};
  const oracle = a.oracle || {};
  const fees = proposal.feeAssumptions || {};
  const exit = proposal.exitAssumptions || {};
  const now = parseTime(a.now) != null ? parseTime(a.now) : Date.now();
  const maxOracleAgeMs = isFiniteNumber(a.maxOracleAgeMs) && a.maxOracleAgeMs > 0
    ? a.maxOracleAgeMs : DEFAULT_MAX_ORACLE_AGE_MS;
  const findings = [];

  // --- Mandate identity and scope ---
  findings.push(finding('owner-present', !!mandate.owner,
    mandate.owner ? 'Mandate owner reference present.' : 'Mandate owner reference missing; fail closed.'));
  findings.push(finding('agent-present', !!mandate.agent,
    mandate.agent ? 'Mandate agent reference present.' : 'Mandate agent reference missing; fail closed.'));
  const poolId = typeof proposal.poolId === 'string' && proposal.poolId.length > 0 ? proposal.poolId : null;
  findings.push(finding('pool-id-present', poolId !== null,
    poolId !== null ? 'Proposed pool: ' + poolId + '.' : 'Proposed pool id missing; fail closed.'));
  findings.push(finding('pool-allowed',
    poolId !== null && Array.isArray(mandate.allowedPools) && mandate.allowedPools.includes(poolId),
    'Proposed pool must be in the mandate allowlist.'));
  findings.push(finding('not-revoked', mandate.revoked === false,
    mandate.revoked === false ? 'Mandate is not revoked.' : 'Mandate revoked or revocation state unknown; fail closed.'));

  // --- Expiry and horizon ---
  const expiresAt = parseTime(mandate.expiresAt);
  findings.push(finding('mandate-expiry-known-and-future', expiresAt != null && expiresAt > now,
    expiresAt == null ? 'Mandate expiry missing or invalid; fail closed.' : 'Mandate expires ' + new Date(expiresAt).toISOString() + '.'));
  const horizonValid = isFiniteNumber(proposal.horizonDays) && proposal.horizonDays > 0
    && proposal.horizonDays <= MAX_HORIZON_DAYS;
  findings.push(finding('horizon-valid', horizonValid,
    horizonValid ? 'Liquidity horizon ' + proposal.horizonDays + ' days.'
      : 'Horizon must be within 1 and ' + MAX_HORIZON_DAYS + ' days; fail closed.'));
  const horizonEnd = horizonValid ? now + proposal.horizonDays * DAY_MS : null;
  findings.push(finding('mandate-covers-horizon',
    expiresAt != null && horizonEnd != null && expiresAt >= horizonEnd,
    horizonEnd == null ? 'Horizon end cannot be computed; fail closed.'
      : 'Mandate must remain live through the horizon end ' + new Date(horizonEnd).toISOString() + '.'));

  // --- Capital and mandate caps ---
  const capitalValid = isFiniteNumber(proposal.capitalUsd) && proposal.capitalUsd > 0;
  findings.push(finding('capital-known', capitalValid,
    capitalValid ? 'Proposed LP capital $' + proposal.capitalUsd + '.' : 'LP capital unknown; fail closed.'));
  findings.push(finding('capital-cap-set', isFiniteNumber(mandate.capitalCapUsd) && mandate.capitalCapUsd > 0,
    isFiniteNumber(mandate.capitalCapUsd) ? 'Per-pool capital cap $' + mandate.capitalCapUsd + '.' : 'Per-pool capital cap missing; fail closed.'));
  findings.push(finding('capital-within-cap',
    capitalValid && isFiniteNumber(mandate.capitalCapUsd) && proposal.capitalUsd <= mandate.capitalCapUsd,
    'Proposed capital must not exceed the per-pool capital cap.'));
  findings.push(finding('per-day-cap-set', isFiniteNumber(mandate.perDayCapUsd) && mandate.perDayCapUsd > 0,
    isFiniteNumber(mandate.perDayCapUsd) ? 'Per-day cap $' + mandate.perDayCapUsd + '.' : 'Per-day cap missing; fail closed.'));
  findings.push(finding('spent-today-known', isFiniteNumber(mandate.spentTodayUsd) && mandate.spentTodayUsd >= 0,
    isFiniteNumber(mandate.spentTodayUsd) ? 'Spent today $' + mandate.spentTodayUsd + '.' : 'Spent-today amount unknown; daily-cap proof is incomplete.'));
  findings.push(finding('capital-within-day-cap',
    capitalValid && isFiniteNumber(mandate.perDayCapUsd) && isFiniteNumber(mandate.spentTodayUsd)
      && mandate.spentTodayUsd + proposal.capitalUsd <= mandate.perDayCapUsd,
    'Spent today plus proposed capital must not exceed the per-day cap.'));

  const tvlKnown = isFiniteNumber(fees.existingPoolTvlUsd) && fees.existingPoolTvlUsd >= 0;
  const poolSharePct = capitalValid && tvlKnown
    ? (proposal.capitalUsd / (fees.existingPoolTvlUsd + proposal.capitalUsd)) * 100 : null;
  findings.push(finding('max-pool-share-set',
    isFiniteNumber(mandate.maxPoolSharePct) && mandate.maxPoolSharePct > 0 && mandate.maxPoolSharePct <= 100,
    isFiniteNumber(mandate.maxPoolSharePct) ? 'Max pool share ' + mandate.maxPoolSharePct + '%.' : 'Max pool-share cap missing; fail closed.'));
  findings.push(finding('pool-share-within-cap',
    poolSharePct != null && isFiniteNumber(mandate.maxPoolSharePct) && poolSharePct <= mandate.maxPoolSharePct,
    poolSharePct == null ? 'Pool share cannot be computed; fail closed.'
      : 'Position would be ' + round(poolSharePct, 2) + '% of pool TVL after deposit.'));

  findings.push(finding('drawdown-halt-set', isFiniteNumber(mandate.drawdownHaltPct) && mandate.drawdownHaltPct > 0,
    isFiniteNumber(mandate.drawdownHaltPct) ? 'Drawdown halt at ' + mandate.drawdownHaltPct + '%.' : 'Drawdown halt missing; fail closed.'));
  findings.push(finding('drawdown-below-halt',
    isFiniteNumber(mandate.drawdownPct) && isFiniteNumber(mandate.drawdownHaltPct)
      && mandate.drawdownPct < mandate.drawdownHaltPct,
    isFiniteNumber(mandate.drawdownPct)
      ? 'Current drawdown ' + mandate.drawdownPct + '% vs halt ' + mandate.drawdownHaltPct + '%.'
      : 'Current drawdown unknown; fail closed.'));
  findings.push(finding('slippage-limit-set', isFiniteNumber(mandate.maxSlippageBps) && mandate.maxSlippageBps >= 0,
    isFiniteNumber(mandate.maxSlippageBps) ? 'Max slippage ' + mandate.maxSlippageBps + ' bps.' : 'Slippage limit missing; fail closed.'));

  // --- Oracle freshness and entry price ---
  const oraclePriceKnown = isFiniteNumber(oracle.price) && oracle.price > 0;
  findings.push(finding('oracle-price-known', oraclePriceKnown,
    oraclePriceKnown ? 'Oracle reference price ' + oracle.price + '.' : 'Oracle price unknown; entry cannot be proven.'));
  const oracleAsOf = parseTime(oracle.asOf);
  findings.push(finding('oracle-fresh',
    oracleAsOf != null && oracleAsOf <= now && now - oracleAsOf <= maxOracleAgeMs,
    oracleAsOf == null ? 'Oracle timestamp missing; freshness unproven.'
      : 'Oracle age ' + Math.max(0, now - oracleAsOf) + ' ms (max ' + maxOracleAgeMs + ').'));
  const entryKnown = isFiniteNumber(proposal.entryPrice) && proposal.entryPrice > 0;
  findings.push(finding('entry-price-known', entryKnown,
    entryKnown ? 'Entry price ' + proposal.entryPrice + '.' : 'Entry price unknown; fail closed.'));
  const entryDeviationBps = oraclePriceKnown && entryKnown
    ? (Math.abs(proposal.entryPrice - oracle.price) / oracle.price) * 10000 : null;
  findings.push(finding('entry-vs-oracle-within-slippage',
    entryDeviationBps != null && isFiniteNumber(mandate.maxSlippageBps)
      && entryDeviationBps <= mandate.maxSlippageBps,
    entryDeviationBps == null ? 'Entry/oracle deviation cannot be computed; fail closed.'
      : 'Entry deviates ' + round(entryDeviationBps, 2) + ' bps from oracle (max ' + mandate.maxSlippageBps + ').'));

  // --- Range ---
  const rangeModeKnown = proposal.rangeMode === 'concentrated' || proposal.rangeMode === 'full';
  findings.push(finding('range-mode-known', rangeModeKnown,
    rangeModeKnown ? 'Range mode: ' + proposal.rangeMode + '.' : 'Range mode must be "concentrated" or "full"; fail closed.'));
  const lower = proposal.rangeLowerPrice;
  const upper = proposal.rangeUpperPrice;
  const rangeStructurallyValid = rangeModeKnown && (proposal.rangeMode === 'full'
    || (entryKnown && isFiniteNumber(lower) && isFiniteNumber(upper) && lower > 0 && lower < proposal.entryPrice && proposal.entryPrice < upper));
  findings.push(finding('range-valid', rangeStructurallyValid,
    proposal.rangeMode === 'full' ? 'Full-range position; no bounds apply.'
      : 'Concentrated range must satisfy 0 < lower < entry < upper.'));
  let rangeWidthBps = null;
  let rangeBufferBps = null;
  if (proposal.rangeMode === 'concentrated' && rangeStructurallyValid) {
    rangeWidthBps = ((upper - lower) / proposal.entryPrice) * 10000;
    rangeBufferBps = (Math.min(proposal.entryPrice - lower, upper - proposal.entryPrice) / proposal.entryPrice) * 10000;
  }
  findings.push(finding('range-width-sane',
    proposal.rangeMode === 'full'
      ? rangeModeKnown
      : rangeWidthBps != null && rangeWidthBps >= MIN_RANGE_WIDTH_BPS && rangeBufferBps >= MIN_RANGE_BUFFER_BPS,
    proposal.rangeMode === 'full' ? 'Full-range position; width guard does not apply.'
      : rangeWidthBps == null ? 'Range width cannot be computed; fail closed.'
        : 'Range width ' + round(rangeWidthBps, 2) + ' bps, nearest-bound buffer ' + round(rangeBufferBps, 2)
          + ' bps (minimums ' + MIN_RANGE_WIDTH_BPS + ' / ' + MIN_RANGE_BUFFER_BPS + ').'));
  findings.push(finding('oracle-in-range',
    proposal.rangeMode === 'full'
      ? rangeModeKnown
      : oraclePriceKnown && rangeStructurallyValid && oracle.price >= lower && oracle.price <= upper,
    proposal.rangeMode === 'full' ? 'Full-range position; oracle is always in range.'
      : 'Oracle price must sit inside the proposed range at planning time.'));

  // --- Depth mandate ---
  const depthKnown = isFiniteNumber(proposal.targetDepthUsd) && proposal.targetDepthUsd > 0
    && isFiniteNumber(proposal.existingDepthUsd) && proposal.existingDepthUsd >= 0;
  findings.push(finding('depth-target-known', depthKnown,
    depthKnown ? 'Depth target $' + proposal.targetDepthUsd + ', existing $' + proposal.existingDepthUsd + '.'
      : 'Depth target or existing depth unknown; fail closed.'));
  const depthAfterUsd = depthKnown && capitalValid ? proposal.existingDepthUsd + proposal.capitalUsd : null;
  findings.push(finding('depth-target-met',
    depthAfterUsd != null && depthAfterUsd >= proposal.targetDepthUsd,
    depthAfterUsd == null ? 'Post-deposit depth cannot be computed; fail closed.'
      : 'Depth after deposit $' + depthAfterUsd + ' vs target $' + proposal.targetDepthUsd + '.'));

  // --- Fee assumptions ---
  const inRangeFractionValid = proposal.rangeMode === 'full'
    ? fees.inRangeFraction === undefined || fees.inRangeFraction === 1
    : isFiniteNumber(fees.inRangeFraction) && fees.inRangeFraction > 0 && fees.inRangeFraction <= 1;
  const feeAssumptionsKnown = isFiniteNumber(fees.feeBps) && fees.feeBps > 0 && fees.feeBps <= MAX_FEE_BPS
    && isFiniteNumber(fees.dailyVolumeUsd) && fees.dailyVolumeUsd >= 0
    && tvlKnown && inRangeFractionValid;
  findings.push(finding('fee-assumptions-known', feeAssumptionsKnown,
    feeAssumptionsKnown
      ? 'Fee ' + fees.feeBps + ' bps, assumed volume $' + fees.dailyVolumeUsd + '/day, existing TVL $' + fees.existingPoolTvlUsd + '.'
      : 'Fee rate, volume, existing TVL, or in-range fraction missing or implausible; fail closed.'));
  const inRangeFraction = proposal.rangeMode === 'full' ? 1 : fees.inRangeFraction;

  // --- Scenarios ---
  const scenarios = proposal.scenarioPriceMultipliers;
  const scenariosValid = Array.isArray(scenarios) && scenarios.length >= 2 && scenarios.length <= MAX_SCENARIOS
    && scenarios.every((m) => isFiniteNumber(m) && m > 0)
    && scenarios.some((m) => m < 1) && scenarios.some((m) => m > 1);
  findings.push(finding('scenarios-valid', scenariosValid,
    scenariosValid ? scenarios.length + ' price scenarios, spanning downside and upside.'
      : 'Scenarios must list 2-' + MAX_SCENARIOS + ' positive multipliers including one below and one above 1; fail closed.'));

  // --- Exit assumptions ---
  const exitMathKnown = isFiniteNumber(exit.gasUsd) && exit.gasUsd >= 0
    && isFiniteNumber(exit.slippageBps) && exit.slippageBps >= 0
    && isFiniteNumber(exit.unwindFeeBps) && exit.unwindFeeBps >= 0;
  const exitAssumptionsKnown = exitMathKnown
    && isFiniteNumber(exit.exitBudgetPct) && exit.exitBudgetPct > 0 && exit.exitBudgetPct <= 100;
  findings.push(finding('exit-assumptions-known', exitAssumptionsKnown,
    exitAssumptionsKnown
      ? 'Exit gas $' + exit.gasUsd + ', slippage ' + exit.slippageBps + ' bps, unwind fee ' + exit.unwindFeeBps + ' bps, budget ' + exit.exitBudgetPct + '%.'
      : 'Exit gas, slippage, unwind fee, or exit budget missing; fail closed.'));
  findings.push(finding('exit-slippage-within-mandate',
    exitMathKnown && isFiniteNumber(mandate.maxSlippageBps) && exit.slippageBps <= mandate.maxSlippageBps,
    'Assumed exit slippage must not exceed the mandate slippage limit.'));

  // --- Simulation (only from structurally valid math inputs) ---
  const mathReady = capitalValid && entryKnown && rangeStructurallyValid && scenariosValid
    && feeAssumptionsKnown && exitMathKnown && horizonValid;
  let simulation = null;
  let worst = null;
  let feeIncomeUsd = null;
  let exitCostAtEntryUsd = null;
  if (mathReady) {
    feeIncomeUsd = fees.dailyVolumeUsd * (fees.feeBps / 10000) * (poolSharePct / 100)
      * proposal.horizonDays * inRangeFraction;
    exitCostAtEntryUsd = estimateExitCost({
      lpValueUsd: proposal.capitalUsd, gasUsd: exit.gasUsd,
      slippageBps: exit.slippageBps, unwindFeeBps: exit.unwindFeeBps,
    });
    const rows = scenarios.map((m) => {
      const sim = simulateLpVsHold({
        capitalUsd: proposal.capitalUsd, entryPrice: proposal.entryPrice,
        rangeMode: proposal.rangeMode, rangeLowerPrice: lower, rangeUpperPrice: upper,
        priceMultiplier: m,
      });
      const exitCost = estimateExitCost({
        lpValueUsd: sim.lpValueUsd, gasUsd: exit.gasUsd,
        slippageBps: exit.slippageBps, unwindFeeBps: exit.unwindFeeBps,
      });
      const netLp = sim.lpValueUsd + feeIncomeUsd - exitCost;
      return {
        priceMultiplier: m,
        scenarioPrice: round(sim.scenarioPrice, 6),
        lpValueUsd: round(sim.lpValueUsd, 6),
        holdValueUsd: round(sim.holdValueUsd, 6),
        ilLossUsd: round(sim.ilLossUsd, 6),
        ilLossPct: round(sim.ilLossPct, 4),
        feeIncomeUsd: round(feeIncomeUsd, 6),
        exitCostUsd: round(exitCost, 6),
        netLpValueUsd: round(netLp, 6),
        netVsHoldPct: round(((netLp / sim.holdValueUsd) - 1) * 100, 4),
        inRange: sim.inRange,
        _ilLossPctRaw: sim.ilLossPct,
        _ilLossUsdRaw: sim.ilLossUsd,
        _exitCostRaw: exitCost,
        _netVsHoldPctRaw: ((netLp / sim.holdValueUsd) - 1) * 100,
      };
    });
    worst = rows.reduce((w, r) => (w == null || r._ilLossPctRaw > w._ilLossPctRaw ? r : w), null);
    const first = simulateLpVsHold({
      capitalUsd: proposal.capitalUsd, entryPrice: proposal.entryPrice,
      rangeMode: proposal.rangeMode, rangeLowerPrice: lower, rangeUpperPrice: upper,
      priceMultiplier: 1,
    });
    simulation = {
      entryPrice: proposal.entryPrice,
      rangeMode: proposal.rangeMode,
      rangeLowerPrice: proposal.rangeMode === 'full' ? null : lower,
      rangeUpperPrice: proposal.rangeMode === 'full' ? null : upper,
      initialBaseAmount: round(first.initialBaseAmount, 6),
      initialQuoteAmount: round(first.initialQuoteAmount, 6),
      poolSharePct: round(poolSharePct, 4),
      depthAfterUsd: depthAfterUsd == null ? null : round(depthAfterUsd, 6),
      feeIncomeUsd: round(feeIncomeUsd, 6),
      exitCostAtEntryUsd: round(exitCostAtEntryUsd, 6),
      exitCostPctAtEntry: round((exitCostAtEntryUsd / proposal.capitalUsd) * 100, 4),
      worstIlLossPct: round(worst._ilLossPctRaw, 4),
      worstScenarioMultiplier: worst.priceMultiplier,
      breakEvenFeeUsdAtWorst: round(worst._ilLossUsdRaw + worst._exitCostRaw, 6),
      scenarios: rows.map((r) => {
        const copy = { ...r };
        delete copy._ilLossPctRaw;
        delete copy._ilLossUsdRaw;
        delete copy._exitCostRaw;
        delete copy._netVsHoldPctRaw;
        return copy;
      }),
    };
  }

  // --- IL budget and exit budget gates ---
  const ilBudgetSet = isFiniteNumber(proposal.ilBudgetPct) && proposal.ilBudgetPct > 0 && proposal.ilBudgetPct <= 100;
  findings.push(finding('il-budget-set', ilBudgetSet,
    ilBudgetSet ? 'IL budget ' + proposal.ilBudgetPct + '% of hold value at the worst scenario.' : 'IL budget missing; fail closed.'));
  findings.push(finding('il-within-budget',
    worst != null && ilBudgetSet && worst._ilLossPctRaw <= proposal.ilBudgetPct,
    worst == null ? 'Worst-scenario IL cannot be computed; fail closed.'
      : 'Worst-scenario IL loss ' + round(worst._ilLossPctRaw, 4) + '% at multiplier ' + worst.priceMultiplier
        + (ilBudgetSet ? ' (budget ' + proposal.ilBudgetPct + '%).' : '; IL budget unset, fail closed.')));
  findings.push(finding('exit-cost-within-budget',
    exitCostAtEntryUsd != null && exitAssumptionsKnown
      && (exitCostAtEntryUsd / proposal.capitalUsd) * 100 <= exit.exitBudgetPct,
    exitCostAtEntryUsd == null ? 'Exit cost cannot be computed; fail closed.'
      : 'Exit cost at entry $' + round(exitCostAtEntryUsd, 6) + ' (' + round((exitCostAtEntryUsd / proposal.capitalUsd) * 100, 4)
        + '% of capital; budget ' + exit.exitBudgetPct + '%).'));

  // --- Warnings (named, never silently blocking) ---
  findings.push(finding('net-vs-hold-at-worst',
    worst != null && worst._netVsHoldPctRaw >= 0,
    worst == null ? 'Net LP-vs-hold at the worst scenario cannot be computed.'
      : 'Net LP vs hold at worst scenario: ' + round(worst._netVsHoldPctRaw, 4) + '% after assumed fees and exit cost.',
    worst != null && worst._netVsHoldPctRaw >= 0 ? 'ok' : 'warn'));
  findings.push(finding('pool-share-concentration',
    poolSharePct != null && poolSharePct <= 50,
    poolSharePct == null ? 'Pool share cannot be computed.'
      : 'Position share ' + round(poolSharePct, 2) + '% of pool TVL; above 50% exit liquidity depends mostly on this position.',
    poolSharePct != null && poolSharePct <= 50 ? 'ok' : 'warn'));

  const blockers = findings.filter((f) => !f.pass && f.severity === 'block');
  const warnings = findings.filter((f) => !f.pass && f.severity === 'warn');
  const ok = blockers.length === 0;
  return {
    ok,
    status: ok ? 'paper-ready' : 'blocked',
    label: 'SIM',
    execution: 'none — SIM liquidity planning only; no keys, no signing, no custody, no live LP position',
    poolId,
    capitalUsd: capitalValid ? proposal.capitalUsd : null,
    plan: ok ? {
      poolId,
      capitalUsd: proposal.capitalUsd,
      rangeMode: proposal.rangeMode,
      rangeLowerPrice: proposal.rangeMode === 'full' ? null : lower,
      rangeUpperPrice: proposal.rangeMode === 'full' ? null : upper,
      horizonDays: proposal.horizonDays,
      depthAfterUsd: simulation.depthAfterUsd,
      worstIlLossPct: simulation.worstIlLossPct,
      feeIncomeUsd: simulation.feeIncomeUsd,
      exitCostAtEntryUsd: simulation.exitCostAtEntryUsd,
    } : null,
    simulation,
    findings,
    blockers: blockers.map((f) => f.name),
    refusals: blockers.map((f) => ({ name: f.name, reason: f.detail })),
    warnings: warnings.map((f) => f.name),
    checkedAt: new Date(now).toISOString(),
  };
}

module.exports = {
  planLauncherLiquidity,
  simulateLpVsHold,
  estimateExitCost,
  MAX_HORIZON_DAYS,
  MAX_FEE_BPS,
  MAX_SCENARIOS,
  MIN_RANGE_WIDTH_BPS,
  MIN_RANGE_BUFFER_BPS,
};
