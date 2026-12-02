'use strict';
// Tests for shaddai-mandate-ticket.js — run: node tools/shaddai-mandate-ticket.test.js
const assert = require('assert');
const { prepareTicket, transitionTicket } = require('./shaddai-mandate-ticket');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

const NOW = '2026-12-01T17:40:00.000Z';

function cleanArgs() {
  return {
    now: NOW,
    mandate: {
      owner: 'owner-1',
      agent: 'agent-1',
      allowedPools: ['ELYSIUM-ETH'],
      perTradeCapUsd: 1000,
      perDayCapUsd: 5000,
      spentTodayUsd: 1000,
      equityUsd: 10000,
      maxSlippageBps: 50,
      drawdownPct: 2,
      drawdownHaltPct: 10,
      expiresAt: '2026-12-02T00:00:00.000Z',
      revoked: false,
    },
    market: {
      pool: 'ELYSIUM-ETH',
      kind: 'perp',
      markPx: 2000,
      asOf: '2026-12-01T17:39:50.000Z',
      fundingRateBpsPerHour: 1,
      laneFeeBps: 5,
      builderFeeBps: 2,
    },
    research: {
      summary: 'Momentum and funding reviewed against the mandate thesis.',
      sources: ['research-note-1'],
      asOf: '2026-12-01T17:35:00.000Z',
    },
    trade: {
      pool: 'ELYSIUM-ETH',
      side: 'long',
      notionalUsd: 800,
      leverage: 2,
      expectedPrice: 2005,
    },
  };
}

check('clean pipeline prepares an awaiting-approval paper ticket', () => {
  const r = prepareTicket(cleanArgs());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'ticket-prepared');
  assert.strictEqual(r.label, 'SIM');
  assert.strictEqual(r.ticket.state, 'awaiting-approval');
  assert.strictEqual(r.ticket.sizedNotionalUsd, 800);
  assert.strictEqual(r.ticket.capped, false);
  assert.strictEqual(r.ticket.quantity, 0.4);
});

check('ticket is never an executable order', () => {
  const r = prepareTicket(cleanArgs());
  assert.strictEqual(r.ticket.executable, false);
  assert.strictEqual(r.ticket.order, null);
  assert.ok(/never creates an executable order/.test(r.ticket.execution));
});

check('cost-before-charge disclosure carries lane plus builder fee', () => {
  const r = prepareTicket(cleanArgs());
  assert.strictEqual(r.ticket.costDisclosure.laneFeeUsd, 0.4);
  assert.strictEqual(r.ticket.costDisclosure.builderFeeUsd, 0.16);
  assert.strictEqual(r.ticket.costDisclosure.totalCostUsd, 0.56);
  assert.strictEqual(r.ticket.costDisclosure.shownBeforeCharge, true);
});

check('ticket expiry is now plus the default lifetime', () => {
  const r = prepareTicket(cleanArgs());
  assert.strictEqual(r.ticket.expiresAt, '2026-12-01T17:55:00.000Z');
});

check('sizing caps at the remaining daily budget', () => {
  const a = cleanArgs(); a.mandate.spentTodayUsd = 4700;
  const r = prepareTicket(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.ticket.sizedNotionalUsd, 300);
  assert.strictEqual(r.ticket.capped, true);
  assert.ok(r.ticket.capReasons.includes('daily-budget'));
  assert.strictEqual(r.ticket.risk.dailyRemainingAfterUsd, 0);
});

check('sizing caps at 3x leverage', () => {
  const a = cleanArgs(); a.mandate.equityUsd = 100;
  const r = prepareTicket(a);
  assert.strictEqual(r.ticket.sizedNotionalUsd, 300);
  assert.strictEqual(r.ticket.effectiveLeverage, 3);
  assert.ok(r.ticket.capReasons.includes('leverage-3x'));
});

check('sizing caps at the per-trade cap', () => {
  const a = cleanArgs(); a.mandate.perTradeCapUsd = 500;
  const r = prepareTicket(a);
  assert.strictEqual(r.ticket.sizedNotionalUsd, 500);
  assert.ok(r.ticket.capReasons.includes('per-trade-cap'));
});

check('missing research fails closed with no ticket', () => {
  const a = cleanArgs(); delete a.research;
  const r = prepareTicket(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.strictEqual(r.ticket, null);
  assert.ok(r.blockers.includes('research-summary-present'));
});

check('stale market snapshot fails closed', () => {
  const a = cleanArgs(); a.market.asOf = '2026-12-01T17:00:00.000Z';
  const r = prepareTicket(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('market-fresh'));
});

check('revoked mandate fails closed', () => {
  const a = cleanArgs(); a.mandate.revoked = true;
  const r = prepareTicket(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('mandate-not-revoked'));
});

check('pool outside the allowlist fails closed', () => {
  const a = cleanArgs(); a.trade.pool = 'OTHER-POOL';
  const r = prepareTicket(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pool-allowed'));
});

check('slippage beyond the mandate limit fails closed', () => {
  const a = cleanArgs(); a.trade.expectedPrice = 2100;
  const r = prepareTicket(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('slippage-within-limit'));
});

check('unknown builder fee fails closed (no invented cost)', () => {
  const a = cleanArgs(); delete a.market.builderFeeBps;
  const r = prepareTicket(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.ticket, null);
  assert.ok(r.blockers.includes('builder-fee-known'));
});

check('exhausted daily budget fails closed', () => {
  const a = cleanArgs(); a.mandate.spentTodayUsd = 5000;
  const r = prepareTicket(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('daily-budget-remains'));
});

check('approval moves awaiting-approval to approved-paper only', () => {
  const r = prepareTicket(cleanArgs());
  const t = transitionTicket(r.ticket, 'approve-paper', NOW);
  assert.strictEqual(t.ok, true);
  assert.strictEqual(t.state, 'approved-paper');
  assert.strictEqual(t.ticket.executable, false);
  assert.strictEqual(t.ticket.order, null);
});

check('draft submits, then approves; double approval fails closed', () => {
  const r = prepareTicket(cleanArgs());
  const draft = { ...r.ticket, state: 'draft' };
  const submitted = transitionTicket(draft, 'submit', NOW);
  assert.strictEqual(submitted.ok, true);
  assert.strictEqual(submitted.state, 'awaiting-approval');
  const approved = transitionTicket(submitted.ticket, 'approve-paper', NOW);
  assert.strictEqual(approved.ok, true);
  const again = transitionTicket(approved.ticket, 'approve-paper', NOW);
  assert.strictEqual(again.ok, false);
  assert.strictEqual(again.state, 'approved-paper');
});

check('approval after expiry fails closed and expires the ticket', () => {
  const r = prepareTicket(cleanArgs());
  const t = transitionTicket(r.ticket, 'approve-paper', '2026-12-01T17:56:00.000Z');
  assert.strictEqual(t.ok, false);
  assert.strictEqual(t.state, 'expired');
  assert.ok(t.blockers.includes('transition-allowed'));
});

check('explicit expiry before its time fails closed', () => {
  const r = prepareTicket(cleanArgs());
  const t = transitionTicket(r.ticket, 'expire', NOW);
  assert.strictEqual(t.ok, false);
  assert.strictEqual(t.state, 'awaiting-approval');
});

check('unknown approval action fails closed', () => {
  const r = prepareTicket(cleanArgs());
  const t = transitionTicket(r.ticket, 'execute', NOW);
  assert.strictEqual(t.ok, false);
  assert.strictEqual(t.state, 'awaiting-approval');
});

console.log(passed + ' passed, 0 failed');
