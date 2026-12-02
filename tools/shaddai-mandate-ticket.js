'use strict';
// Shaddai mandate trade-ticket preparer for Troy/Elysium integrations.
//
// Original Shaddai code. Prepare-only: no keys, no signing, no
// execution, no network. A mandate agent's work runs in one order —
// research first, then risk, then a ticket a human can read, then
// approval — and this module is that pipeline as a pure function.
// Given a mandate, a market snapshot, research notes, and a proposed
// trade, it either emits a paper ticket with capped sizing, full
// cost-before-charge disclosure (lane fee plus builder fee), an
// expiry, and an approval state, or it fails closed as UNKNOWN with
// named blockers. The ticket is never an executable order: approval
// here reaches "approved-paper" at most, and no order payload exists
// at any state.

const MAX_LEVERAGE = 3; // Troy Laws ceiling
const DEFAULT_TICKET_TTL_MS = 900_000; // 15 minutes
const DEFAULT_MAX_MARKET_AGE_MS = 60_000;
const DEFAULT_MAX_RESEARCH_AGE_MS = 3_600_000;
// Builder-fee venue caps, in basis points of notional.
const BUILDER_CAP_BPS = { perp: 10, spot: 100 };
const SIDES = ['long', 'short', 'buy', 'sell'];
const TICKET_STATES = ['draft', 'awaiting-approval', 'approved-paper', 'expired'];

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseTime(value) {
  if (value === undefined || value === null) return null;
  if (isFiniteNumber(value)) return value;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

// Deterministic ticket id from the ticket's own facts, so the same
// inputs at the same instant always name the same ticket.
function ticketId(seed) {
  let hash = 0x811c9dc5;
  const text = JSON.stringify(seed);
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 'ticket-' + hash.toString(16).padStart(8, '0');
}

function prepareTicket(args) {
  const a = args || {};
  const mandate = a.mandate || {};
  const market = a.market || {};
  const research = a.research || {};
  const trade = a.trade || {};
  const now = parseTime(a.now) === null ? Date.now() : parseTime(a.now);
  const findings = [];

  // --- Gate 1: research -------------------------------------------------
  const summaryOk = typeof research.summary === 'string' && research.summary.trim().length > 0;
  findings.push(finding('research-summary-present', summaryOk,
    summaryOk ? 'Research summary present.' : 'Research summary missing; no ticket without research.'));
  const sourceCount = Array.isArray(research.sources) ? research.sources.length
    : isFiniteNumber(research.sourceCount) ? research.sourceCount : null;
  findings.push(finding('research-sourced', sourceCount !== null && sourceCount >= 1,
    sourceCount !== null && sourceCount >= 1
      ? 'Research cites ' + sourceCount + ' source(s).'
      : 'Research source count unknown or zero; fail closed.'));
  const researchAsOf = parseTime(research.asOf);
  const maxResearchAgeMs = isFiniteNumber(a.maxResearchAgeMs) ? a.maxResearchAgeMs : DEFAULT_MAX_RESEARCH_AGE_MS;
  findings.push(finding('research-fresh',
    researchAsOf !== null && researchAsOf <= now && now - researchAsOf <= maxResearchAgeMs,
    researchAsOf === null ? 'Research timestamp missing; freshness unproven.'
      : 'Research age ' + Math.max(0, now - researchAsOf) + ' ms (limit ' + maxResearchAgeMs + ' ms).'));

  // --- Gate 2: mandate --------------------------------------------------
  findings.push(finding('mandate-owner-agent', !!mandate.owner && !!mandate.agent,
    mandate.owner && mandate.agent ? 'Mandate owner and agent present.'
      : 'Mandate owner or agent missing; fail closed.'));
  findings.push(finding('mandate-not-revoked', mandate.revoked === false,
    mandate.revoked === false ? 'Mandate is not revoked.' : 'Mandate revoked or revocation state unknown; fail closed.'));
  const mandateExpiresAt = parseTime(mandate.expiresAt);
  findings.push(finding('mandate-live', mandateExpiresAt !== null && mandateExpiresAt > now,
    mandateExpiresAt === null ? 'Mandate expiry missing or invalid; fail closed.'
      : 'Mandate expires ' + new Date(mandateExpiresAt).toISOString() + '.'));

  const pool = typeof trade.pool === 'string' ? trade.pool : market.pool;
  findings.push(finding('pool-allowed',
    typeof pool === 'string' && Array.isArray(mandate.allowedPools) && mandate.allowedPools.includes(pool),
    typeof pool === 'string' ? 'Pool ' + pool + ' must be in the mandate allowlist.'
      : 'Trade pool missing; fail closed.'));

  const perTradeCapUsd = mandate.perTradeCapUsd;
  const perDayCapUsd = isFiniteNumber(mandate.perDayCapUsd) ? mandate.perDayCapUsd : mandate.dailyCapUsd;
  const spentTodayUsd = isFiniteNumber(mandate.spentTodayUsd) ? mandate.spentTodayUsd : mandate.dailyUsedUsd;
  const capsKnown = isFiniteNumber(perTradeCapUsd) && perTradeCapUsd > 0
    && isFiniteNumber(perDayCapUsd) && perDayCapUsd > 0
    && isFiniteNumber(spentTodayUsd) && spentTodayUsd >= 0;
  findings.push(finding('mandate-caps-known', capsKnown,
    capsKnown ? 'Per-trade cap $' + perTradeCapUsd + ', daily $' + spentTodayUsd + ' of $' + perDayCapUsd + '.'
      : 'Mandate caps or spent-today unknown; fail closed.'));
  const dailyRemainingUsd = capsKnown ? perDayCapUsd - spentTodayUsd : null;
  findings.push(finding('daily-budget-remains', dailyRemainingUsd !== null && dailyRemainingUsd > 0,
    dailyRemainingUsd === null ? 'Daily budget unknown; fail closed.'
      : dailyRemainingUsd > 0 ? 'Daily budget remaining $' + round6(dailyRemainingUsd) + '.'
        : 'Daily budget exhausted; circuit breaker tripped.'));

  const equityKnown = isFiniteNumber(mandate.equityUsd) && mandate.equityUsd > 0;
  findings.push(finding('equity-known', equityKnown,
    equityKnown ? 'Mandate equity $' + mandate.equityUsd + '.' : 'Mandate equity unknown; leverage cannot be capped.'));

  findings.push(finding('drawdown-below-halt',
    isFiniteNumber(mandate.drawdownPct) && mandate.drawdownPct >= 0
      && isFiniteNumber(mandate.drawdownHaltPct) && mandate.drawdownHaltPct > 0
      && mandate.drawdownPct < mandate.drawdownHaltPct,
    isFiniteNumber(mandate.drawdownPct)
      ? 'Drawdown ' + mandate.drawdownPct + '% vs halt ' + mandate.drawdownHaltPct + '%.'
      : 'Drawdown state unknown; fail closed.'));

  const slippageLimitKnown = isFiniteNumber(mandate.maxSlippageBps)
    && mandate.maxSlippageBps >= 0 && mandate.maxSlippageBps <= 10000;
  findings.push(finding('slippage-limit-set', slippageLimitKnown,
    slippageLimitKnown ? 'Max slippage ' + mandate.maxSlippageBps + ' bps.' : 'Slippage limit missing; fail closed.'));

  // --- Gate 3: market snapshot ------------------------------------------
  const markPx = isFiniteNumber(market.markPx) ? market.markPx : market.price;
  findings.push(finding('market-price-known', isFiniteNumber(markPx) && markPx > 0,
    isFiniteNumber(markPx) ? 'Mark price ' + markPx + '.' : 'Mark price unknown; fail closed.'));
  const marketAsOf = parseTime(market.asOf);
  const maxMarketAgeMs = isFiniteNumber(a.maxMarketAgeMs) ? a.maxMarketAgeMs : DEFAULT_MAX_MARKET_AGE_MS;
  findings.push(finding('market-fresh',
    marketAsOf !== null && marketAsOf <= now && now - marketAsOf <= maxMarketAgeMs,
    marketAsOf === null ? 'Market timestamp missing; freshness unproven.'
      : 'Market age ' + Math.max(0, now - marketAsOf) + ' ms (limit ' + maxMarketAgeMs + ' ms).'));
  const kind = market.kind === 'perp' || market.kind === 'spot' ? market.kind : null;
  findings.push(finding('market-kind-known', kind !== null,
    kind ? 'Market kind: ' + kind + '.' : 'Market kind unknown (perp or spot required); fail closed.'));
  findings.push(finding('funding-known', isFiniteNumber(market.fundingRateBpsPerHour),
    isFiniteNumber(market.fundingRateBpsPerHour)
      ? 'Funding rate ' + market.fundingRateBpsPerHour + ' bps/hour.'
      : 'Funding rate unknown; carry cost cannot be disclosed.'));

  const laneFeeKnown = isFiniteNumber(market.laneFeeBps) && market.laneFeeBps >= 0 && market.laneFeeBps <= 10000;
  findings.push(finding('lane-fee-known', laneFeeKnown,
    laneFeeKnown ? 'Lane fee ' + market.laneFeeBps + ' bps.' : 'Lane fee unknown; cost cannot be disclosed.'));
  const builderFeeKnown = isFiniteNumber(market.builderFeeBps) && market.builderFeeBps >= 0;
  findings.push(finding('builder-fee-known', builderFeeKnown,
    builderFeeKnown ? 'Builder fee ' + market.builderFeeBps + ' bps.' : 'Builder fee unknown; cost cannot be disclosed.'));
  findings.push(finding('builder-fee-within-cap',
    builderFeeKnown && kind !== null && market.builderFeeBps <= BUILDER_CAP_BPS[kind],
    builderFeeKnown && kind !== null
      ? 'Builder cap for ' + kind + ' is ' + BUILDER_CAP_BPS[kind] + ' bps.'
      : 'Cannot check the builder cap without a market kind and a fee rate; fail closed.'));

  // --- Gate 4: proposed trade and risk -----------------------------------
  findings.push(finding('side-known', SIDES.includes(trade.side),
    SIDES.includes(trade.side) ? 'Side: ' + trade.side + '.' : 'Trade side unknown; fail closed.'));
  findings.push(finding('builder-fee-spot-sell-only',
    kind !== 'spot' || trade.side === 'sell' || (builderFeeKnown && market.builderFeeBps === 0),
    kind !== 'spot' ? 'Perp market: builder fee applies to both sides.'
      : trade.side === 'sell' ? 'Spot sell: builder fee may apply.'
        : 'Spot builder fees apply on the sell side only; fail closed.'));

  const requestedNotionalUsd = isFiniteNumber(trade.notionalUsd) ? trade.notionalUsd : trade.amountUsd;
  findings.push(finding('notional-known', isFiniteNumber(requestedNotionalUsd) && requestedNotionalUsd > 0,
    isFiniteNumber(requestedNotionalUsd) ? 'Requested notional $' + requestedNotionalUsd + '.'
      : 'Requested notional unknown; fail closed.'));
  const requestedLeverage = trade.leverage === undefined
    ? (equityKnown && isFiniteNumber(requestedNotionalUsd) ? requestedNotionalUsd / mandate.equityUsd : null)
    : (isFiniteNumber(trade.leverage) && trade.leverage > 0 ? trade.leverage : null);
  findings.push(finding('leverage-known', requestedLeverage !== null,
    requestedLeverage !== null
      ? 'Requested leverage ' + round6(requestedLeverage) + 'x (Laws ceiling ' + MAX_LEVERAGE + 'x).'
      : 'Requested leverage unknown; fail closed.'));

  const slippageBps = isFiniteNumber(markPx) && markPx > 0
    && isFiniteNumber(trade.expectedPrice) && trade.expectedPrice > 0
    ? Math.abs(trade.expectedPrice - markPx) / markPx * 10000 : null;
  findings.push(finding('slippage-within-limit',
    slippageBps !== null && slippageLimitKnown && slippageBps <= mandate.maxSlippageBps,
    slippageBps === null ? 'Expected price missing; slippage cannot be computed.'
      : 'Slippage ' + round6(slippageBps) + ' bps vs max ' + mandate.maxSlippageBps + ' bps.'));

  const ttlMs = a.ticketTtlMs === undefined ? DEFAULT_TICKET_TTL_MS : a.ticketTtlMs;
  findings.push(finding('ticket-ttl-known', isFiniteNumber(ttlMs) && ttlMs > 0,
    isFiniteNumber(ttlMs) && ttlMs > 0 ? 'Ticket lifetime ' + ttlMs + ' ms.' : 'Ticket lifetime missing or invalid; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const checkedAt = new Date(now).toISOString();
  if (blockers.length > 0) {
    return {
      ok: false,
      status: 'unknown',
      label: 'SIM',
      execution: 'none — no ticket emitted; every gate must pass before a ticket exists',
      ticket: null,
      approvalState: 'draft',
      findings,
      blockers: blockers.map((f) => f.name),
      checkedAt,
    };
  }

  // --- Sizing: capped by per-trade cap, daily budget, and 3x leverage ---
  const leverageCapUsd = mandate.equityUsd * MAX_LEVERAGE;
  const caps = [
    { name: 'per-trade-cap', value: perTradeCapUsd },
    { name: 'daily-budget', value: dailyRemainingUsd },
    { name: 'leverage-3x', value: leverageCapUsd },
  ];
  const sizedNotionalUsd = Math.min(requestedNotionalUsd, ...caps.map((c) => c.value));
  const capReasons = caps.filter((c) => c.value < requestedNotionalUsd && c.value === sizedNotionalUsd)
    .map((c) => c.name);
  const capped = sizedNotionalUsd < requestedNotionalUsd;
  const effectiveLeverage = sizedNotionalUsd / mandate.equityUsd;

  // --- Cost-before-charge disclosure --------------------------------------
  const laneFeeUsd = sizedNotionalUsd * market.laneFeeBps / 10000;
  const builderFeeUsd = sizedNotionalUsd * market.builderFeeBps / 10000;
  const totalCostUsd = laneFeeUsd + builderFeeUsd;
  const fundingCostPerDayUsd = sizedNotionalUsd * market.fundingRateBpsPerHour / 10000 * 24;

  const expiresAtMs = Math.min(now + ttlMs, mandateExpiresAt);
  const ticket = {
    id: ticketId({
      pool, side: trade.side, sizedNotionalUsd: round6(sizedNotionalUsd),
      markPx, now, owner: mandate.owner, agent: mandate.agent,
    }),
    label: 'SIM',
    state: 'awaiting-approval',
    executable: false,
    order: null,
    pool,
    side: trade.side,
    requestedNotionalUsd: round6(requestedNotionalUsd),
    sizedNotionalUsd: round6(sizedNotionalUsd),
    capped,
    capReasons,
    quantity: round6(sizedNotionalUsd / markPx),
    markPx,
    expectedPrice: trade.expectedPrice,
    slippageBps: round6(slippageBps),
    requestedLeverage: round6(requestedLeverage),
    effectiveLeverage: round6(effectiveLeverage),
    costDisclosure: {
      laneFeeBps: market.laneFeeBps,
      laneFeeUsd: round6(laneFeeUsd),
      builderFeeBps: market.builderFeeBps,
      builderFeeUsd: round6(builderFeeUsd),
      totalCostUsd: round6(totalCostUsd),
      totalCostBps: round6(market.laneFeeBps + market.builderFeeBps),
      shownBeforeCharge: true,
    },
    risk: {
      dailyRemainingBeforeUsd: round6(dailyRemainingUsd),
      dailyRemainingAfterUsd: round6(dailyRemainingUsd - sizedNotionalUsd),
      fundingCostPerDayUsd: round6(fundingCostPerDayUsd),
      drawdownPct: mandate.drawdownPct,
      drawdownHaltPct: mandate.drawdownHaltPct,
    },
    research: {
      summary: research.summary.trim(),
      sourceCount,
      asOf: new Date(researchAsOf).toISOString(),
    },
    createdAt: checkedAt,
    expiresAt: new Date(expiresAtMs).toISOString(),
    approval: {
      state: 'awaiting-approval',
      history: [
        { state: 'draft', at: checkedAt },
        { state: 'awaiting-approval', at: checkedAt },
      ],
    },
    execution: 'none — paper ticket only; approval here never creates an executable order',
  };

  return {
    ok: true,
    status: 'ticket-prepared',
    label: 'SIM',
    execution: ticket.execution,
    ticket,
    approvalState: ticket.state,
    findings,
    blockers: [],
    checkedAt,
  };
}

// Approval state machine: draft -> awaiting-approval -> approved-paper,
// with expiry reachable from any live state once the clock passes the
// ticket's expiry. "approved-paper" is the terminal approval; there is
// no transition to an executable state because none exists.
function transitionTicket(ticket, action, nowInput) {
  const findings = [];
  const now = parseTime(nowInput) === null ? Date.now() : parseTime(nowInput);
  const shapeOk = !!ticket && ticket.label === 'SIM' && ticket.executable === false
    && ticket.order === null && TICKET_STATES.includes(ticket.state)
    && parseTime(ticket.expiresAt) !== null;
  findings.push(finding('ticket-shape', shapeOk,
    shapeOk ? 'Paper ticket shape valid.' : 'Ticket missing or not a paper ticket; fail closed.'));

  const expiresAtMs = shapeOk ? parseTime(ticket.expiresAt) : null;
  const due = shapeOk && now >= expiresAtMs;

  function finish(ok, nextState, detail) {
    findings.push(finding('transition-allowed', ok, detail));
    const blockers = findings.filter((f) => !f.pass);
    let nextTicket = ticket || null;
    if (shapeOk && nextState !== ticket.state) {
      nextTicket = {
        ...ticket,
        state: nextState,
        approval: {
          state: nextState,
          history: [...((ticket.approval && ticket.approval.history) || []),
            { state: nextState, at: new Date(now).toISOString() }],
        },
      };
    }
    return {
      ok: ok && blockers.length === 0,
      status: ok && blockers.length === 0 ? 'ticket-transitioned' : 'unknown',
      label: 'SIM',
      execution: 'none — paper ticket only; approval here never creates an executable order',
      state: nextTicket ? nextTicket.state : null,
      ticket: nextTicket,
      findings,
      blockers: blockers.map((f) => f.name),
    };
  }

  if (!shapeOk) return finish(false, null, 'No transition from an invalid ticket; fail closed.');
  if (ticket.state === 'expired') {
    return finish(false, 'expired', 'Ticket already expired; no further transitions.');
  }
  if (action === 'expire') {
    return due
      ? finish(true, 'expired', 'Ticket lifetime elapsed; expired.')
      : finish(false, ticket.state, 'Ticket has not reached its expiry; fail closed.');
  }
  if (due) {
    return finish(false, 'expired', 'Ticket expired before this action; approval window closed.');
  }
  if (action === 'submit') {
    return ticket.state === 'draft'
      ? finish(true, 'awaiting-approval', 'Draft submitted for approval.')
      : finish(false, ticket.state, 'Only a draft can be submitted; fail closed.');
  }
  if (action === 'approve-paper') {
    return ticket.state === 'awaiting-approval'
      ? finish(true, 'approved-paper', 'Approved as paper only; still not an executable order.')
      : finish(false, ticket.state, 'Only an awaiting-approval ticket can be approved; fail closed.');
  }
  return finish(false, ticket.state, 'Unknown action "' + String(action) + '"; fail closed.');
}

module.exports = {
  prepareTicket, transitionTicket,
  MAX_LEVERAGE, DEFAULT_TICKET_TTL_MS, BUILDER_CAP_BPS, TICKET_STATES,
};
