// Mandate Laws for the Troy/Elysium dashboard — original Shaddai code.
//
// Consistency audit 2026-12-01 (Lane 2): this module mirrors the mandate
// paper desk's law semantics exactly, so the dashboard and the paper desk
// can never drift apart on the rules that matter:
//   - Leverage never above 3x (hard cap; refused, never clamped).
//   - Price impact above 5% is blocked (hard cap; exactly 5% is allowed).
//   - Kill switch halts all intent preparation; release requires explicit
//     owner confirmation, exactly like the paper desk.
//   - Every refusal carries the paper desk's named refusal code and is
//     appended to a refusal log with sequence, time, code, and reason.
//   - Cost is computed and shown before charge, and preparation completes
//     only after explicit cost acknowledgement (COST_NOT_ACKNOWLEDGED
//     otherwise), mirroring the paper desk's fill gate.
// Fail-closed throughout: an unknown amount, leverage, lane fee, or price
// impact refuses — unknown never becomes safe. No keys, no signing, no
// custody: preparation only, the user signs in their own wallet.
//
// One honest difference from the paper desk: the paper desk is a SIM with
// fixture oracle prices, so its cost estimate includes a slippage cost.
// This dashboard is snapshot-labelled and has no live oracle price, so
// slippage is labelled unknown and excluded from the estimate — never
// invented. The cost-before-charge gate is identical; only the provable
// cost components differ, and the estimate says so.
(function (root) {
  'use strict';

  var LAWS = {
    MAX_LEVERAGE: 3,
    MAX_PRICE_IMPACT_PCT: 5,
    MIN_AMOUNT_USD: 0.01,
  };

  // Refusal codes are the paper desk's names, verbatim (subset the
  // dashboard can reach). Do not rename: cross-surface tooling keys on them.
  var REFUSAL_CODES = {
    AMOUNT_INVALID: 'AMOUNT_INVALID',
    LEVERAGE_EXCEEDED: 'LEVERAGE_EXCEEDED',
    IMPACT_EXCEEDED: 'IMPACT_EXCEEDED',
    KILL_SWITCH: 'KILL_SWITCH',
    KILL_SWITCH_RELEASE_UNAUTHORIZED: 'KILL_SWITCH_RELEASE_UNAUTHORIZED',
    LANE_FEE_UNKNOWN: 'LANE_FEE_UNKNOWN',
    COST_NOT_ACKNOWLEDGED: 'COST_NOT_ACKNOWLEDGED',
  };

  function isFiniteNumber(v) { return typeof v === 'number' && Number.isFinite(v); }
  function round6(x) { return Math.round(x * 1e6) / 1e6; }
  function nowIso(atIso) { return atIso || new Date().toISOString(); }

  // Uniswap v4 pips: 1 pip = 0.0001% = 0.01 bps, so fee = amt * pips * 1e-6.
  // 1500 pips (proven mandate lane) = 15 bps, matching the paper desk.
  function laneFeeUsd(amountUsd, pips) { return round6(amountUsd * pips * 1e-6); }
  function pipsToBps(pips) { return round6(pips / 100); }

  function createRefusalLog() {
    var entries = [];
    return {
      entries: entries,
      refuse: function (code, reason, atIso, extra) {
        var entry = { seq: entries.length + 1, at: nowIso(atIso), code: code, reason: reason };
        if (extra) { for (var k in extra) entry[k] = extra[k]; }
        entries.push(entry);
        return { ok: false, status: 'refused', code: code, reason: reason, refusal: entry };
      },
    };
  }

  function createKillSwitch() {
    return { engaged: false, reason: null, engagedAt: null };
  }

  function engageKillSwitch(ks, reason, atIso) {
    ks.engaged = true;
    ks.reason = reason || 'engaged by operator';
    ks.engagedAt = nowIso(atIso);
    return { ok: true, status: 'kill-switch-engaged', killSwitch: { engaged: true, reason: ks.reason, engagedAt: ks.engagedAt } };
  }

  // Release mirrors the paper desk: explicit owner confirmation or the
  // release itself is refused and logged. Strict === true, never truthy.
  function releaseKillSwitch(ks, ownerConfirmed, atIso, log) {
    if (ownerConfirmed !== true) {
      var refusal = log
        ? log.refuse(REFUSAL_CODES.KILL_SWITCH_RELEASE_UNAUTHORIZED,
            'Kill switch release requires explicit owner confirmation; release refused.', atIso)
        : { ok: false, status: 'refused', code: REFUSAL_CODES.KILL_SWITCH_RELEASE_UNAUTHORIZED,
            reason: 'Kill switch release requires explicit owner confirmation; release refused.' };
      return refusal;
    }
    ks.engaged = false;
    ks.reason = null;
    ks.engagedAt = null;
    return { ok: true, status: 'kill-switch-released', releasedAt: nowIso(atIso) };
  }

  // Gate order mirrors the paper desk: kill switch first, then amount,
  // leverage (3x law), lane fee, impact (5% law), and finally the
  // cost-acknowledgement gate. Returns a refusal (logged) or an unsigned
  // paper intent carrying the cost estimate shown before charge.
  function evaluatePrepare(input, ctx) {
    var i = input || {};
    var c = ctx || {};
    var log = c.log || createRefusalLog();
    var at = nowIso(c.atIso);

    if (c.killSwitchEngaged === true) {
      return log.refuse(REFUSAL_CODES.KILL_SWITCH,
        'Kill switch engaged (' + (c.killSwitchReason || 'engaged by operator') + '); all intent preparation halted.', at);
    }
    if (!isFiniteNumber(i.amountUsd) || i.amountUsd <= 0) {
      return log.refuse(REFUSAL_CODES.AMOUNT_INVALID, 'Amount must be a positive USD number.', at);
    }
    if (i.amountUsd < LAWS.MIN_AMOUNT_USD) {
      return log.refuse(REFUSAL_CODES.AMOUNT_INVALID,
        'Amount $' + i.amountUsd + ' is below the minimum paper amount $' + LAWS.MIN_AMOUNT_USD + '.', at);
    }
    var leverage = i.leverage == null ? 1 : i.leverage;
    if (!isFiniteNumber(leverage) || leverage < 1) {
      return log.refuse(REFUSAL_CODES.LEVERAGE_EXCEEDED, 'Leverage must be a finite number >= 1x.', at);
    }
    if (leverage > LAWS.MAX_LEVERAGE) {
      return log.refuse(REFUSAL_CODES.LEVERAGE_EXCEEDED,
        'Leverage ' + leverage + 'x exceeds the 3x hard law.', at);
    }
    if (!isFiniteNumber(c.laneFeePips) || c.laneFeePips < 0) {
      return log.refuse(REFUSAL_CODES.LANE_FEE_UNKNOWN,
        'Lane fee unknown; cost cannot be shown before charge. Fail closed.', at);
    }
    if (!isFiniteNumber(i.priceImpactPct) || i.priceImpactPct < 0) {
      return log.refuse(REFUSAL_CODES.IMPACT_EXCEEDED,
        'Price impact missing; impact cannot be proven within limits. Fail closed.', at);
    }
    if (i.priceImpactPct > LAWS.MAX_PRICE_IMPACT_PCT) {
      return log.refuse(REFUSAL_CODES.IMPACT_EXCEEDED,
        'Price impact ' + i.priceImpactPct + '% exceeds the 5% hard law; blocked.', at);
    }

    // Cost shown before charge. Slippage is unknown on this snapshot
    // dashboard and labelled as such; the estimate is the lane fee only.
    var feeUsd = laneFeeUsd(i.amountUsd, c.laneFeePips);
    var costEstimate = {
      laneFeePips: c.laneFeePips,
      laneFeeBps: pipsToBps(c.laneFeePips),
      laneFeeUsd: feeUsd,
      slippageCostUsd: null,
      slippage: 'unknown — no live oracle price on this snapshot dashboard; re-verify before signing',
      totalEstimatedCostUsd: feeUsd,
      costBasis: 'lane-fee-only (snapshot pool config); slippage excluded because it is unknown, never invented',
      shownBeforeCharge: true,
      note: 'Estimated cost shown before any action. Preparation requires explicit acknowledgement of this cost.',
    };
    if (i.costAcknowledged !== true) {
      return log.refuse(REFUSAL_CODES.COST_NOT_ACKNOWLEDGED,
        'Cost was shown before charge ($' + feeUsd + ' estimated lane fee) but not acknowledged; no intent prepared.',
        at, { costEstimate: costEstimate });
    }

    var intent = {
      kind: 'mandate-paper-intent',
      type: 'unsigned-intent',
      unsigned: true,
      network: c.network || null,
      chainId: c.chainId == null ? null : c.chainId,
      chainRead: c.chainRead || 'unknown',
      amountUsd: i.amountUsd,
      leverage: leverage,
      priceImpactPct: i.priceImpactPct,
      laneFeePips: c.laneFeePips,
      checksPassed: [
        'kill-switch-clear', 'amount-valid', 'leverage-within-3x',
        'lane-fee-known', 'impact-within-5pct', 'cost-acknowledged',
      ],
      costEstimate: costEstimate,
      costAcknowledged: true,
      status: 'paper-prepared-awaiting-user-approval',
      laws: {
        maxLeverage: LAWS.MAX_LEVERAGE,
        maxPriceImpactPct: LAWS.MAX_PRICE_IMPACT_PCT,
        killSwitchEngaged: false,
        killSwitchReleaseRequiresOwnerConfirmation: true,
        refusalLog: true,
        costBeforeCharge: true,
      },
      signing: 'user wallet only — Shaddai holds no keys',
      preparedAt: at,
    };
    return { ok: true, status: intent.status, intent: intent };
  }

  var api = {
    LAWS: LAWS,
    REFUSAL_CODES: REFUSAL_CODES,
    laneFeeUsd: laneFeeUsd,
    pipsToBps: pipsToBps,
    createRefusalLog: createRefusalLog,
    createKillSwitch: createKillSwitch,
    engageKillSwitch: engageKillSwitch,
    releaseKillSwitch: releaseKillSwitch,
    evaluatePrepare: evaluatePrepare,
  };
  root.SHADDAI_ELYSIUM_LAWS = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
