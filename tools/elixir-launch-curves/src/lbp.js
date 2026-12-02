'use strict';

/**
 * Elixir — Liquidity Bootstrapping Pool (LBP) weight-decay simulator
 * (SIM / PROPOSAL, paper only).
 *
 * Original Shaddai implementation of the documented weighted-pool math:
 * spot price from balance/weight ratios, linear weight interpolation over
 * a scheduled window, and the weighted swap-out formula. No Balancer code
 * was copied (Balancer V2 source is predominantly GPL v3; this module is
 * an original remake from the published formulas).
 *
 * There is NO execution path: no pool is created, no liquidity moves, no
 * swaps settle. Weights, duration, and fees are PROPOSAL inputs; missing
 * or invalid inputs fail closed with every named blocker collected.
 */

const BPS = 10000;
const MIN_WEIGHT = 0.01;
const MAX_WEIGHT = 0.99;

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function round10(x) {
  return Math.round(x * 1e10) / 1e10;
}

/** Token weight at time t: linear interpolation, clamped to the window. */
function tokenWeightAt(config, t) {
  const { startTime, endTime, startTokenWeight, endTokenWeight } = config;
  if (t <= startTime) return startTokenWeight;
  if (t >= endTime) return endTokenWeight;
  const frac = (t - startTime) / (endTime - startTime);
  return startTokenWeight + (endTokenWeight - startTokenWeight) * frac;
}

/** Spot price of the token in quote terms for given balances and weights. */
function spotPrice(tokenBalance, quoteBalance, tokenWeight) {
  const quoteWeight = 1 - tokenWeight;
  return (quoteBalance / quoteWeight) / (tokenBalance / tokenWeight);
}

/** Weighted invariant V = Bt^wt * Bq^wq. */
function invariant(tokenBalance, quoteBalance, tokenWeight) {
  return Math.pow(tokenBalance, tokenWeight) * Math.pow(quoteBalance, 1 - tokenWeight);
}

/**
 * Tokens out for a quote-in swap at fixed weights (before fee):
 * out = Bt * (1 - (Bq / (Bq + in))^(wq / wt)).
 */
function swapOut(tokenBalance, quoteBalance, tokenWeight, quoteIn) {
  const quoteWeight = 1 - tokenWeight;
  const ratio = Math.pow(quoteBalance / (quoteBalance + quoteIn), quoteWeight / tokenWeight);
  return tokenBalance * (1 - ratio);
}

function validateConfig(config, input) {
  const blockers = [];
  const add = (code, detail) => blockers.push({ code, detail });

  if (input && (input.executeLaunch === true || input.execute === true)) {
    add('LAUNCH_EXECUTION_REFUSED',
      'This is a paper-only simulator. It has no launch, deploy, signing, or fund-movement path.');
  }
  if (input && Array.isArray(input.liquidityEvents) && input.liquidityEvents.length > 0) {
    add('LIQUIDITY_EVENTS_UNSUPPORTED',
      'Mid-sale liquidity changes are owner-only in the LBP pattern and are not simulated; refusing rather than silently ignoring them.');
  }

  if (!config || typeof config !== 'object') {
    add('CONFIG_MISSING', 'An LBP config object is required.');
    return blockers;
  }

  if (!isFiniteNumber(config.tokenBalance) || config.tokenBalance <= 0) {
    add('TOKEN_BALANCE_INVALID', 'tokenBalance must be a finite number > 0.');
  }
  if (!isFiniteNumber(config.quoteBalance) || config.quoteBalance <= 0) {
    add('QUOTE_BALANCE_INVALID', 'quoteBalance must be a finite number > 0.');
  }

  for (const [field, unsetCode] of [
    ['startTokenWeight', 'START_WEIGHT_UNSET'],
    ['endTokenWeight', 'END_WEIGHT_UNSET'],
  ]) {
    const w = config[field];
    if (w === undefined || w === null) {
      add(unsetCode, `${field} is a PROPOSAL number and must be set explicitly.`);
    } else if (!isFiniteNumber(w) || w < MIN_WEIGHT || w > MAX_WEIGHT) {
      add('WEIGHT_OUT_OF_BOUNDS', `${field} must be between ${MIN_WEIGHT} and ${MAX_WEIGHT}.`);
    }
  }
  if (isFiniteNumber(config.startTokenWeight) && isFiniteNumber(config.endTokenWeight)
      && config.endTokenWeight >= config.startTokenWeight) {
    add('WEIGHT_PATH_NOT_FALLING_PRICE',
      'An LBP starts at a high price that falls: endTokenWeight must be below startTokenWeight.');
  }

  if (config.startTime === undefined || config.startTime === null
      || config.endTime === undefined || config.endTime === null) {
    add('SALE_WINDOW_UNSET', 'startTime and endTime must be set explicitly (seconds).');
  } else if (!isFiniteNumber(config.startTime) || !isFiniteNumber(config.endTime)
      || config.endTime <= config.startTime) {
    add('DURATION_INVALID', 'endTime must be a finite number greater than startTime.');
  }

  if (!isFiniteNumber(config.feeBps) || config.feeBps < 0 || config.feeBps > BPS) {
    add('FEE_BPS_INVALID', 'feeBps must be between 0 and 10000.');
  }

  if (config.swapsEnabled === undefined || config.swapsEnabled === null) {
    add('SWAPS_STATE_UNSET',
      'swapsEnabled must be set explicitly: in the LBP pattern the owner can pause swaps, and the simulator will not assume they are on.');
  } else if (typeof config.swapsEnabled !== 'boolean') {
    add('SWAPS_STATE_INVALID', 'swapsEnabled must be a boolean.');
  }

  if (config.perWalletCapQuote !== undefined && config.perWalletCapQuote !== null
      && (!isFiniteNumber(config.perWalletCapQuote) || config.perWalletCapQuote <= 0)) {
    add('WALLET_CAP_INVALID', 'perWalletCapQuote, when set, must be a finite number > 0.');
  }
  if (config.maxPriceImpactBps !== undefined && config.maxPriceImpactBps !== null
      && (!isFiniteNumber(config.maxPriceImpactBps) || config.maxPriceImpactBps <= 0 || config.maxPriceImpactBps > BPS)) {
    add('PRICE_IMPACT_GATE_INVALID', 'maxPriceImpactBps, when set, must be between 1 and 10000.');
  }
  if (config.numSamples !== undefined && config.numSamples !== null
      && (!Number.isInteger(config.numSamples) || config.numSamples < 2 || config.numSamples > 1000)) {
    add('NUM_SAMPLES_INVALID', 'numSamples, when set, must be an integer between 2 and 1000.');
  }

  return blockers;
}

function validateTrades(trades) {
  const blockers = [];
  if (trades === undefined) return blockers;
  if (!Array.isArray(trades)) {
    blockers.push({ code: 'TRADES_INVALID', detail: 'trades must be an array.' });
    return blockers;
  }
  let lastT = -Infinity;
  trades.forEach((tr, i) => {
    if (!tr || typeof tr !== 'object') {
      blockers.push({ code: 'TRADE_INVALID', detail: `trades[${i}] must be an object.` });
      return;
    }
    if (typeof tr.wallet !== 'string' || tr.wallet.length === 0) {
      blockers.push({ code: 'TRADE_WALLET_INVALID', detail: `trades[${i}].wallet must be a non-empty string.` });
    }
    if (!isFiniteNumber(tr.quoteIn) || tr.quoteIn <= 0) {
      blockers.push({ code: 'TRADE_AMOUNT_INVALID', detail: `trades[${i}].quoteIn must be a finite number > 0.` });
    }
    if (!isFiniteNumber(tr.t)) {
      blockers.push({ code: 'TRADE_TIME_INVALID', detail: `trades[${i}].t must be a finite number (seconds).` });
    } else {
      if (tr.t < lastT) {
        blockers.push({ code: 'TRADES_OUT_OF_ORDER', detail: `trades[${i}].t goes backwards; trades must be in non-decreasing time order.` });
      }
      lastT = tr.t;
    }
  });
  return blockers;
}

/**
 * Simulate an LBP sale.
 *
 * input: { config, trades?, executeLaunch?, liquidityEvents? }
 * config: { tokenBalance, quoteBalance, startTokenWeight, endTokenWeight,
 *           startTime, endTime, feeBps, swapsEnabled,
 *           perWalletCapQuote?, maxPriceImpactBps?, numSamples? }
 * trades: [{ wallet, quoteIn, t }] — buys only; an LBP sale sells the
 *   bootstrapped token for quote. Sell-side flow is out of scope and any
 *   trade without a positive quoteIn is blocked at validation.
 *
 * Returns { status: 'simulated' | 'blocked', label: 'SIM', ... }.
 * A refused trade never mutates balances; it is recorded in refusalLog.
 */
function simulateLbp(input) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const config = safeInput.config;
  const blockers = [
    ...validateConfig(config, safeInput),
    ...validateTrades(safeInput.trades),
  ];

  if (blockers.length > 0) {
    return {
      status: 'blocked',
      label: 'SIM',
      tool: 'elixir-lbp',
      blockers,
      refusalLog: blockers.map((b) => ({ code: b.code, detail: b.detail })),
      execution: { executed: false, reason: 'paper-only simulator; no launch execution path exists' },
    };
  }

  const trades = safeInput.trades || [];
  const numSamples = config.numSamples || 25;

  // No-trade price path: weights decay, balances frozen.
  const weightSchedule = [];
  for (let i = 0; i < numSamples; i++) {
    const t = config.startTime + ((config.endTime - config.startTime) * i) / (numSamples - 1);
    const wt = tokenWeightAt(config, t);
    weightSchedule.push({
      t: round10(t),
      tokenWeight: round10(wt),
      quoteWeight: round10(1 - wt),
      spotPriceNoTrade: round10(spotPrice(config.tokenBalance, config.quoteBalance, wt)),
    });
  }

  let tokenBalance = config.tokenBalance;
  let quoteBalance = config.quoteBalance;
  let totalQuoteRaised = 0;
  let totalTokensSold = 0;
  let totalFees = 0;
  const walletQuoteSpent = new Map();
  const executedTrades = [];
  const refusalLog = [];

  const refuse = (index, tr, code, detail) => {
    refusalLog.push({ tradeIndex: index, wallet: tr.wallet, t: tr.t, code, detail });
  };

  trades.forEach((tr, index) => {
    if (config.swapsEnabled !== true) {
      refuse(index, tr, 'SWAPS_PAUSED', 'Swaps are paused by the pool owner in this proposal.');
      return;
    }
    if (tr.t < config.startTime) {
      refuse(index, tr, 'TRADE_BEFORE_START', `Sale starts at t=${config.startTime}.`);
      return;
    }
    if (tr.t > config.endTime) {
      refuse(index, tr, 'TRADE_AFTER_END', `Sale ends at t=${config.endTime}.`);
      return;
    }
    if (config.perWalletCapQuote !== undefined && config.perWalletCapQuote !== null) {
      const spentSoFar = walletQuoteSpent.get(tr.wallet) || 0;
      if (spentSoFar + tr.quoteIn > config.perWalletCapQuote) {
        refuse(index, tr, 'WALLET_CAP_EXCEEDED',
          `Cumulative buy ${round10(spentSoFar + tr.quoteIn)} would exceed per-wallet cap ${config.perWalletCapQuote}.`);
        return;
      }
    }

    const wt = tokenWeightAt(config, tr.t);
    const spotBefore = spotPrice(tokenBalance, quoteBalance, wt);
    const fee = (tr.quoteIn * config.feeBps) / BPS;
    const effectiveIn = tr.quoteIn - fee;
    const out = swapOut(tokenBalance, quoteBalance, wt, effectiveIn);
    if (!(out > 0) || out >= tokenBalance) {
      refuse(index, tr, 'INSUFFICIENT_POOL_TOKEN', 'Swap output is not safely inside the pool token balance.');
      return;
    }
    const effectivePrice = effectiveIn / out;
    const impactBps = ((effectivePrice - spotBefore) / spotBefore) * BPS;
    if (config.maxPriceImpactBps !== undefined && config.maxPriceImpactBps !== null
        && impactBps > config.maxPriceImpactBps) {
      refuse(index, tr, 'PRICE_IMPACT_EXCEEDED',
        `Price impact ${round10(impactBps)}bps exceeds gate ${config.maxPriceImpactBps}bps.`);
      return;
    }

    // Apply: fee stays out of the invariant (accrued separately, paper only).
    quoteBalance += effectiveIn;
    tokenBalance -= out;
    totalQuoteRaised += tr.quoteIn;
    totalTokensSold += out;
    totalFees += fee;
    walletQuoteSpent.set(tr.wallet, (walletQuoteSpent.get(tr.wallet) || 0) + tr.quoteIn);
    executedTrades.push({
      tradeIndex: index, wallet: tr.wallet, t: tr.t,
      quoteIn: tr.quoteIn, fee: round10(fee), tokensOut: round10(out),
      tokenWeight: round10(wt),
      spotPriceBefore: round10(spotBefore),
      effectivePrice: round10(effectivePrice),
      priceImpactBps: round10(impactBps),
      spotPriceAfter: round10(spotPrice(tokenBalance, quoteBalance, wt)),
    });
  });

  const endWeight = tokenWeightAt(config, config.endTime);

  return {
    status: 'simulated',
    label: 'SIM',
    tool: 'elixir-lbp',
    proposalInputs: [
      'startTokenWeight', 'endTokenWeight', 'startTime', 'endTime',
      'feeBps', 'swapsEnabled',
    ],
    startPrice: weightSchedule[0].spotPriceNoTrade,
    endPriceNoTrade: weightSchedule[weightSchedule.length - 1].spotPriceNoTrade,
    endPriceWithTrades: round10(spotPrice(tokenBalance, quoteBalance, endWeight)),
    weightSchedule,
    totalQuoteRaised: round10(totalQuoteRaised),
    totalTokensSold: round10(totalTokensSold),
    totalFees: round10(totalFees),
    finalTokenBalance: round10(tokenBalance),
    finalQuoteBalance: round10(quoteBalance),
    executedTrades,
    refusalLog,
    execution: { executed: false, reason: 'paper-only simulator; no launch execution path exists' },
  };
}

module.exports = { simulateLbp, tokenWeightAt, spotPrice, invariant, swapOut };
