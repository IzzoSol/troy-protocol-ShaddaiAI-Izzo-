'use strict';

/**
 * Elixir — bonding-curve graduation simulator (SIM / PROPOSAL, paper only).
 *
 * Original Shaddai math. No launchpad contract was copied; the constant-
 * product formula with virtual reserves is a mathematical pattern, written
 * here from first principles. There is NO execution path in this module:
 * it cannot launch a token, move funds, sign, or deploy anything. It only
 * simulates a proposed curve and reports a paper graduation plan.
 *
 * Every economic number (graduation target, fee shares, wallet cap,
 * cooldown, LP treatment) is a PROPOSAL input supplied by the caller.
 * Missing or invalid proposal inputs fail closed: the simulator returns
 * every named blocker and simulates nothing.
 */

const BPS = 10000;

function isFiniteNumber(x) {
  return typeof x === 'number' && Number.isFinite(x);
}

function round10(x) {
  return Math.round(x * 1e10) / 1e10;
}

/**
 * Fee (bps) applied to a trade at time t.
 * Anti-snipe shape: an elevated early fee decays linearly to the base fee
 * across the early window, then stays at base.
 */
function feeBpsAt(config, t) {
  const { baseFeeBps, earlyFeeBps, earlyWindowSeconds } = config;
  if (earlyWindowSeconds <= 0 || t >= earlyWindowSeconds) return baseFeeBps;
  const decayed = earlyFeeBps + (baseFeeBps - earlyFeeBps) * (t / earlyWindowSeconds);
  return decayed;
}

/**
 * Validate the proposal config. Collects ALL blockers (fail closed),
 * never just the first.
 */
function validateConfig(config, input) {
  const blockers = [];
  const add = (code, detail) => blockers.push({ code, detail });

  if (input && (input.executeLaunch === true || input.execute === true)) {
    add('LAUNCH_EXECUTION_REFUSED',
      'This is a paper-only simulator. It has no launch, deploy, signing, or fund-movement path.');
  }

  if (!config || typeof config !== 'object') {
    add('CONFIG_MISSING', 'A curve config object is required.');
    return blockers;
  }

  const vq = config.virtualQuoteReserve;
  const vt = config.virtualTokenReserve;
  if (!isFiniteNumber(vq) || vq <= 0) {
    add('VIRTUAL_QUOTE_RESERVE_INVALID', 'virtualQuoteReserve must be a finite number > 0.');
  }
  if (!isFiniteNumber(vt) || vt <= 0) {
    add('VIRTUAL_TOKEN_RESERVE_INVALID', 'virtualTokenReserve must be a finite number > 0.');
  }

  const totalSupply = config.totalSupply;
  const curveSupply = config.curveSupply;
  if (!isFiniteNumber(totalSupply) || totalSupply <= 0) {
    add('TOTAL_SUPPLY_INVALID', 'totalSupply must be a finite number > 0.');
  }
  if (!isFiniteNumber(curveSupply) || curveSupply <= 0) {
    add('CURVE_SUPPLY_INVALID', 'curveSupply must be a finite number > 0.');
  }
  if (isFiniteNumber(totalSupply) && isFiniteNumber(curveSupply) && curveSupply > totalSupply) {
    add('CURVE_SUPPLY_EXCEEDS_TOTAL', 'curveSupply may not exceed totalSupply.');
  }
  if (isFiniteNumber(vt) && isFiniteNumber(curveSupply) && vt <= curveSupply) {
    add('VIRTUAL_TOKEN_RESERVE_TOO_LOW',
      'virtualTokenReserve must exceed curveSupply so reserves can never reach zero.');
  }

  // Graduation target: a PROPOSAL input. Unset is a blocker, never a default.
  const target = config.graduationQuoteTarget;
  if (target === undefined || target === null) {
    add('GRADUATION_TARGET_UNSET',
      'graduationQuoteTarget is an undecided PROPOSAL number; the simulator will not invent one.');
  } else if (!isFiniteNumber(target) || target <= 0) {
    add('GRADUATION_TARGET_INVALID', 'graduationQuoteTarget must be a finite number > 0.');
  } else if (isFiniteNumber(vq) && vq > 0 && isFiniteNumber(vt) && isFiniteNumber(curveSupply) && vt > curveSupply) {
    // Most real quote the curve can ever collect: sell the whole curve supply.
    const k = vq * vt;
    const maxCollectable = k / (vt - curveSupply) - vq;
    if (target > maxCollectable) {
      add('GRADUATION_TARGET_UNREACHABLE',
        `Target ${target} exceeds the maximum collectable quote ${round10(maxCollectable)} for this curve.`);
    }
  }

  // LP treatment at graduation is an Israel decision; undecided blocks.
  if (config.lpTreatment !== 'burn' && config.lpTreatment !== 'lock') {
    add('LP_TREATMENT_UNDECIDED',
      "lpTreatment must be explicitly 'burn' or 'lock' (PROPOSAL decision); undecided blocks simulation.");
  }

  const baseFee = config.baseFeeBps;
  const earlyFee = config.earlyFeeBps;
  const earlyWindow = config.earlyWindowSeconds;
  if (!isFiniteNumber(baseFee) || baseFee < 0 || baseFee > BPS) {
    add('BASE_FEE_BPS_INVALID', 'baseFeeBps must be between 0 and 10000.');
  }
  if (!isFiniteNumber(earlyFee) || earlyFee < 0 || earlyFee > BPS) {
    add('EARLY_FEE_BPS_INVALID', 'earlyFeeBps must be between 0 and 10000.');
  }
  if (isFiniteNumber(baseFee) && isFiniteNumber(earlyFee) && earlyFee < baseFee) {
    add('EARLY_FEE_BELOW_BASE',
      'The anti-snipe early fee may not be cheaper than the base fee.');
  }
  if (earlyWindow === undefined || earlyWindow === null) {
    add('EARLY_WINDOW_UNSET', 'earlyWindowSeconds must be set explicitly (0 disables the early window).');
  } else if (!isFiniteNumber(earlyWindow) || earlyWindow < 0) {
    add('EARLY_WINDOW_INVALID', 'earlyWindowSeconds must be a finite number >= 0.');
  }

  const creatorShare = config.creatorFeeShareBps;
  if (!isFiniteNumber(creatorShare) || creatorShare < 0 || creatorShare > BPS) {
    add('CREATOR_FEE_SHARE_INVALID', 'creatorFeeShareBps (share of each fee to the creator) must be between 0 and 10000.');
  }

  // Anti-snipe gates are mandatory inputs, not optional extras.
  const cap = config.perWalletCapQuote;
  if (cap === undefined || cap === null) {
    add('WALLET_CAP_UNSET',
      'perWalletCapQuote is required: curve-phase buys are capped per wallet (anti-snipe).');
  } else if (!isFiniteNumber(cap) || cap <= 0) {
    add('WALLET_CAP_INVALID', 'perWalletCapQuote must be a finite number > 0.');
  }
  const cooldown = config.cooldownSeconds;
  if (cooldown === undefined || cooldown === null) {
    add('COOLDOWN_UNSET', 'cooldownSeconds must be set explicitly (0 disables the cooldown).');
  } else if (!isFiniteNumber(cooldown) || cooldown < 0) {
    add('COOLDOWN_INVALID', 'cooldownSeconds must be a finite number >= 0.');
  }

  return blockers;
}

function validateTrades(trades) {
  const blockers = [];
  if (trades === undefined) return blockers; // empty simulation is allowed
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
    if (tr.side !== 'buy' && tr.side !== 'sell') {
      blockers.push({ code: 'TRADE_SIDE_INVALID', detail: `trades[${i}].side must be 'buy' or 'sell'.` });
    }
    if (!isFiniteNumber(tr.amount) || tr.amount <= 0) {
      blockers.push({ code: 'TRADE_AMOUNT_INVALID', detail: `trades[${i}].amount must be a finite number > 0 (quote for buys, tokens for sells).` });
    }
    if (!isFiniteNumber(tr.t) || tr.t < 0) {
      blockers.push({ code: 'TRADE_TIME_INVALID', detail: `trades[${i}].t must be a finite number >= 0 (seconds since launch).` });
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
 * Simulate a bonding curve.
 *
 * input: { config, trades?, executeLaunch? }
 * config: { virtualQuoteReserve, virtualTokenReserve, totalSupply,
 *           curveSupply, graduationQuoteTarget, lpTreatment,
 *           baseFeeBps, earlyFeeBps, earlyWindowSeconds,
 *           creatorFeeShareBps, perWalletCapQuote, cooldownSeconds }
 * trades: [{ wallet, side: 'buy'|'sell', amount, t }]
 *   buy amount = quote paid in; sell amount = tokens sold back.
 *
 * Returns { status: 'simulated' | 'blocked', label: 'SIM', ... }.
 * A refused trade never mutates state; it is recorded in refusalLog.
 */
function simulateBondingCurve(input) {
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
      tool: 'elixir-bonding-curve',
      blockers,
      refusalLog: blockers.map((b) => ({ code: b.code, detail: b.detail })),
      execution: { executed: false, reason: 'paper-only simulator; no launch execution path exists' },
    };
  }

  const trades = safeInput.trades || [];
  const k = config.virtualQuoteReserve * config.virtualTokenReserve;

  let vQuote = config.virtualQuoteReserve;
  let vToken = config.virtualTokenReserve;
  let realQuoteReserve = 0;
  let tokensSold = 0;
  let creatorFeesAccrued = 0;
  let otherFeesAccrued = 0;
  let graduated = false;
  let graduation = null;

  const walletTokens = new Map();   // wallet -> tokens held in sim
  const walletQuoteSpent = new Map(); // wallet -> cumulative gross buy quote
  const walletLastTradeT = new Map();

  const price = () => vQuote / vToken;
  const pricePath = [{
    t: 0, price: round10(price()), realQuoteReserve: 0, tokensSold: 0,
    marketCap: round10(price() * config.totalSupply),
  }];
  const executedTrades = [];
  const refusalLog = [];

  const refuse = (index, tr, code, detail) => {
    refusalLog.push({ tradeIndex: index, wallet: tr.wallet, side: tr.side, t: tr.t, code, detail });
  };

  trades.forEach((tr, index) => {
    if (graduated) {
      refuse(index, tr, 'CURVE_GRADUATED', 'The curve has graduated; curve trades are closed.');
      return;
    }
    const lastT = walletLastTradeT.get(tr.wallet);
    if (lastT !== undefined && tr.t - lastT < config.cooldownSeconds) {
      refuse(index, tr, 'COOLDOWN_ACTIVE',
        `Wallet traded at t=${lastT}; cooldown is ${config.cooldownSeconds}s.`);
      return;
    }

    const feeBps = feeBpsAt(config, tr.t);

    if (tr.side === 'buy') {
      const spentSoFar = walletQuoteSpent.get(tr.wallet) || 0;
      if (spentSoFar + tr.amount > config.perWalletCapQuote) {
        refuse(index, tr, 'WALLET_CAP_EXCEEDED',
          `Cumulative buy ${round10(spentSoFar + tr.amount)} would exceed per-wallet cap ${config.perWalletCapQuote}.`);
        return;
      }
      const fee = (tr.amount * feeBps) / BPS;
      const effectiveIn = tr.amount - fee;
      const newVQuote = vQuote + effectiveIn;
      const newVToken = k / newVQuote;
      const tokensOut = vToken - newVToken;
      if (tokensSold + tokensOut > config.curveSupply) {
        refuse(index, tr, 'CURVE_SUPPLY_EXHAUSTED',
          'Buy would exceed the remaining curve supply.');
        return;
      }
      // Apply.
      vQuote = newVQuote;
      vToken = newVToken;
      realQuoteReserve += effectiveIn;
      tokensSold += tokensOut;
      const creatorFee = (fee * config.creatorFeeShareBps) / BPS;
      creatorFeesAccrued += creatorFee;
      otherFeesAccrued += fee - creatorFee;
      walletTokens.set(tr.wallet, (walletTokens.get(tr.wallet) || 0) + tokensOut);
      walletQuoteSpent.set(tr.wallet, spentSoFar + tr.amount);
      walletLastTradeT.set(tr.wallet, tr.t);
      executedTrades.push({
        tradeIndex: index, wallet: tr.wallet, side: 'buy', t: tr.t,
        quoteIn: tr.amount, feeBpsApplied: round10(feeBps), fee: round10(fee),
        tokensOut: round10(tokensOut), priceAfter: round10(price()),
      });
    } else {
      const held = walletTokens.get(tr.wallet) || 0;
      if (tr.amount > held) {
        refuse(index, tr, 'INSUFFICIENT_TOKEN_BALANCE',
          `Wallet holds ${round10(held)} tokens in sim; cannot sell ${tr.amount}.`);
        return;
      }
      const newVToken = vToken + tr.amount;
      const newVQuote = k / newVToken;
      const grossQuoteOut = vQuote - newVQuote;
      const fee = (grossQuoteOut * feeBps) / BPS;
      const quoteOut = grossQuoteOut - fee;
      // Apply.
      vToken = newVToken;
      vQuote = newVQuote;
      realQuoteReserve -= grossQuoteOut;
      tokensSold -= tr.amount;
      const creatorFee = (fee * config.creatorFeeShareBps) / BPS;
      creatorFeesAccrued += creatorFee;
      otherFeesAccrued += fee - creatorFee;
      walletTokens.set(tr.wallet, held - tr.amount);
      walletLastTradeT.set(tr.wallet, tr.t);
      executedTrades.push({
        tradeIndex: index, wallet: tr.wallet, side: 'sell', t: tr.t,
        tokensIn: tr.amount, feeBpsApplied: round10(feeBps), fee: round10(fee),
        quoteOut: round10(quoteOut), priceAfter: round10(price()),
      });
    }

    pricePath.push({
      t: tr.t, price: round10(price()),
      realQuoteReserve: round10(realQuoteReserve), tokensSold: round10(tokensSold),
      marketCap: round10(price() * config.totalSupply),
    });

    if (!graduated && realQuoteReserve >= config.graduationQuoteTarget) {
      graduated = true;
      graduation = {
        tradeIndex: index,
        t: tr.t,
        priceAtGraduation: round10(price()),
        marketCapAtGraduation: round10(price() * config.totalSupply),
        // Paper migration plan only — nothing moves.
        migrationPlan: {
          quoteToPool: round10(realQuoteReserve),
          tokensToPool: round10(config.curveSupply - tokensSold),
          lpTreatment: config.lpTreatment,
          creatorFeesAccrued: round10(creatorFeesAccrued),
          otherFeesAccrued: round10(otherFeesAccrued),
          note: 'PROPOSAL paper plan. Migration would seed an AMM pool; no migration is executed here.',
        },
      };
    }
  });

  return {
    status: 'simulated',
    label: 'SIM',
    tool: 'elixir-bonding-curve',
    proposalInputs: [
      'graduationQuoteTarget', 'lpTreatment', 'baseFeeBps', 'earlyFeeBps',
      'earlyWindowSeconds', 'creatorFeeShareBps', 'perWalletCapQuote', 'cooldownSeconds',
    ],
    initialPrice: pricePath[0].price,
    finalPrice: round10(price()),
    graduated,
    graduation,
    realQuoteReserve: round10(realQuoteReserve),
    tokensSold: round10(tokensSold),
    creatorFeesAccrued: round10(creatorFeesAccrued),
    otherFeesAccrued: round10(otherFeesAccrued),
    invariantK: round10(vQuote * vToken),
    pricePath,
    executedTrades,
    refusalLog,
    execution: { executed: false, reason: 'paper-only simulator; no launch execution path exists' },
  };
}

module.exports = { simulateBondingCurve, feeBpsAt };
