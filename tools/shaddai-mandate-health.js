'use strict';
// Shaddai mandate-health snapshot for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: this module does not
// hold keys, sign, withdraw, route orders, or execute trades. It evaluates
// mandate records and bridge-shaped reads, then fails closed when required
// data is missing, stale, inconsistent, or unknown.
//
// Connection points:
// - Troy mandate records: owner, agent, allowedPools, caps, slippage limit,
//   drawdown halt, expiry, revoked state.
// - Troy bridge reads: oracle price / mandate status shaped like
//   shaddai-mcp/lib/troy-bridge.js outputs.
// - ZEROX paper desk: readiness output is paper-only and never an order.

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseTime(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function finding(name, pass, detail, severity) {
  return { name, pass: !!pass, severity: severity || (pass ? 'ok' : 'block'), detail };
}

function assessMandateHealth(args) {
  const a = args || {};
  const mandate = a.mandate || {};
  const oracle = a.oracle || {};
  const nowParsed = parseTime(a.now);
  const now = nowParsed != null ? nowParsed : Date.now();
  const findings = [];

  // An explicit but unparseable `now` must fail closed, never silently
  // fall back to the wall clock (which could judge stale data fresh).
  findings.push(finding('now-known', a.now === undefined || nowParsed != null,
    a.now === undefined || nowParsed != null ? 'Evaluation time known.' : 'Evaluation time unparseable; fail closed.'));
  findings.push(finding('owner-present', isNonEmptyString(mandate.owner),
    isNonEmptyString(mandate.owner) ? 'Mandate owner reference present.' : 'Mandate owner reference missing or not a string; fail closed.'));
  findings.push(finding('agent-present', isNonEmptyString(mandate.agent),
    isNonEmptyString(mandate.agent) ? 'Mandate agent reference present.' : 'Mandate agent reference missing or not a string; fail closed.'));
  const poolsValid = Array.isArray(mandate.allowedPools) && mandate.allowedPools.length > 0
    && mandate.allowedPools.every(isNonEmptyString);
  findings.push(finding('pool-allowlist-present', poolsValid,
    poolsValid
      ? 'Allowed pools: ' + mandate.allowedPools.join(', ') + '.'
      : 'Allowed-pool list missing, empty, or holds non-string entries; no paper intent may proceed.'));
  findings.push(finding('per-trade-cap-set', isFiniteNumber(mandate.perTradeCapUsd) && mandate.perTradeCapUsd > 0,
    isFiniteNumber(mandate.perTradeCapUsd) ? 'Per-trade cap $' + mandate.perTradeCapUsd + '.' : 'Per-trade cap missing; fail closed.'));
  findings.push(finding('per-day-cap-set', isFiniteNumber(mandate.perDayCapUsd) && mandate.perDayCapUsd > 0,
    isFiniteNumber(mandate.perDayCapUsd) ? 'Per-day cap $' + mandate.perDayCapUsd + '.' : 'Per-day cap missing; fail closed.'));
  findings.push(finding('cap-order-consistent',
    isFiniteNumber(mandate.perTradeCapUsd) && isFiniteNumber(mandate.perDayCapUsd) && mandate.perDayCapUsd >= mandate.perTradeCapUsd,
    'Per-day cap must be greater than or equal to per-trade cap.'));
  findings.push(finding('spent-today-known', isFiniteNumber(mandate.spentTodayUsd) && mandate.spentTodayUsd >= 0,
    isFiniteNumber(mandate.spentTodayUsd) ? 'Spent today $' + mandate.spentTodayUsd + '.' : 'Spent-today amount unknown; daily-cap proof is incomplete.'));
  findings.push(finding('spent-within-per-day-cap',
    isFiniteNumber(mandate.spentTodayUsd) && isFiniteNumber(mandate.perDayCapUsd) && mandate.spentTodayUsd <= mandate.perDayCapUsd,
    'Spent today must not already exceed the per-day cap.'));
  findings.push(finding('slippage-limit-set', isFiniteNumber(mandate.maxSlippageBps) && mandate.maxSlippageBps >= 0 && mandate.maxSlippageBps <= 10000,
    isFiniteNumber(mandate.maxSlippageBps) ? 'Max slippage ' + mandate.maxSlippageBps + ' bps.' : 'Slippage limit missing; fail closed.'));
  findings.push(finding('drawdown-halt-set', isFiniteNumber(mandate.drawdownHaltPct) && mandate.drawdownHaltPct > 0 && mandate.drawdownHaltPct <= 100,
    isFiniteNumber(mandate.drawdownHaltPct) ? 'Drawdown halt at ' + mandate.drawdownHaltPct + '%.' : 'Drawdown halt missing; fail closed.'));
  findings.push(finding('drawdown-below-halt',
    isFiniteNumber(mandate.drawdownPct) && mandate.drawdownPct >= 0 && isFiniteNumber(mandate.drawdownHaltPct) && mandate.drawdownPct < mandate.drawdownHaltPct,
    isFiniteNumber(mandate.drawdownPct)
      ? 'Current drawdown ' + mandate.drawdownPct + '% vs halt ' + mandate.drawdownHaltPct + '%.'
      : 'Current drawdown unknown; fail closed.'));
  const expiresAt = parseTime(mandate.expiresAt);
  findings.push(finding('expiry-known-and-future', expiresAt != null && expiresAt > now,
    expiresAt == null ? 'Expiry missing or invalid; fail closed.' : 'Expires ' + mandate.expiresAt + '.'));
  findings.push(finding('not-revoked', mandate.revoked === false,
    mandate.revoked === false ? 'Mandate is not revoked.' : 'Mandate revoked or revocation state unknown; fail closed.'));
  findings.push(finding('oracle-price-known', isFiniteNumber(oracle.price) && oracle.price > 0,
    isFiniteNumber(oracle.price) ? 'Oracle reference price ' + oracle.price + '.' : 'Oracle price unknown; slippage cannot be proven.'));
  const oracleAsOf = parseTime(oracle.asOf);
  const ageLimitKnown = a.maxOracleAgeMs === undefined
    || (isFiniteNumber(a.maxOracleAgeMs) && a.maxOracleAgeMs >= 0);
  findings.push(finding('oracle-age-limit-known', ageLimitKnown,
    ageLimitKnown ? 'Oracle age limit known.' : 'Oracle age limit present but invalid; fail closed instead of defaulting.'));
  const maxOracleAgeMs = isFiniteNumber(a.maxOracleAgeMs) && a.maxOracleAgeMs >= 0 ? a.maxOracleAgeMs : 60_000;
  findings.push(finding('oracle-fresh', oracleAsOf != null && now - oracleAsOf <= maxOracleAgeMs && oracleAsOf <= now,
    oracleAsOf == null ? 'Oracle timestamp missing; freshness unproven.' : 'Oracle age ' + Math.max(0, now - oracleAsOf) + ' ms.'));

  const blockers = findings.filter((f) => !f.pass);
  return {
    ok: blockers.length === 0,
    status: blockers.length === 0 ? 'paper-ready' : 'blocked',
    label: 'SIM',
    execution: 'none — read-only mandate health snapshot; no keys, no signing, no withdrawal, no execution',
    findings,
    blockers: blockers.map((f) => f.name),
    checkedAt: new Date(now).toISOString(),
  };
}

function assessPaperIntentReadiness(args) {
  const a = args || {};
  const health = assessMandateHealth(a);
  const intent = a.intent || {};
  const mandate = a.mandate || {};
  const amount = intent.amountUsd;
  const findings = [...health.findings];

  findings.push(finding('intent-is-trade', intent.kind === 'trade',
    intent.kind === 'trade' ? 'Paper intent kind is trade.' : 'Only trade intents are preparable; withdrawals are never prepared.'));
  findings.push(finding('intent-pool-allowed', Array.isArray(mandate.allowedPools) && mandate.allowedPools.includes(intent.pool),
    'Intent pool must be in the mandate allowlist.'));
  findings.push(finding('intent-amount-positive', isFiniteNumber(amount) && amount > 0,
    'Paper amount $' + amount + '.'));
  findings.push(finding('intent-within-per-trade-cap', isFiniteNumber(mandate.perTradeCapUsd) && amount > 0 && amount <= mandate.perTradeCapUsd,
    'Paper amount must not exceed the per-trade cap.'));
  findings.push(finding('intent-within-per-day-cap',
    isFiniteNumber(mandate.perDayCapUsd) && isFiniteNumber(mandate.spentTodayUsd) && isFiniteNumber(amount) && mandate.spentTodayUsd + amount <= mandate.perDayCapUsd,
    'Spent today plus paper amount must not exceed the per-day cap.'));

  let slippageBps = null;
  if (isFiniteNumber(a.oracle && a.oracle.price) && a.oracle.price > 0 && isFiniteNumber(intent.expectedPrice) && intent.expectedPrice > 0) {
    slippageBps = Math.abs(intent.expectedPrice - a.oracle.price) / a.oracle.price * 10000;
  }
  findings.push(finding('intent-slippage-within-limit',
    slippageBps != null && isFiniteNumber(mandate.maxSlippageBps) && slippageBps <= mandate.maxSlippageBps,
    slippageBps == null ? 'Slippage cannot be computed; fail closed.' : 'Slippage ' + Math.round(slippageBps) + ' bps vs max ' + mandate.maxSlippageBps + ' bps.'));

  const blockers = findings.filter((f) => !f.pass);
  return {
    ok: blockers.length === 0,
    status: blockers.length === 0 ? 'paper-prepared-awaiting-user-approval' : 'paper-blocked',
    label: 'SIM',
    execution: 'none — paper readiness only; user approval still required and no execution path exists here',
    slippageBps: slippageBps == null ? null : Math.round(slippageBps * 100) / 100,
    findings,
    blockers: blockers.map((f) => f.name),
    checkedAt: health.checkedAt,
  };
}

function validateAddressBook(addressBook) {
  const book = addressBook || {};
  const addresses = book.addresses || book;
  const findings = [];
  findings.push(finding('chain-id-99901', Number(book.chainId || (book.chain && book.chain.chainId)) === 99901,
    'Elysium chain ID must be 99901.'));
  const names = ['hermesHook', 'poseidonFeed', 'poseidonHook', 'wallsLocker', 'priceHistory', 'poseidonFeedReader', 'mandateFactory', 'agentLaneHook', 'poolManager'];
  for (const name of names) {
    findings.push(finding('address-' + name,
      ADDRESS_RE.test(addresses[name] || '') && !/^0x0+$/.test(addresses[name] || ''),
      name + ' must be a non-zero 20-byte hex address.'));
  }
  const lowered = names.map((n) => String(addresses[n] || '').toLowerCase());
  findings.push(finding('addresses-distinct', new Set(lowered).size === names.length,
    'Each address-book entry must name a distinct contract.'));
  const checked = book.bytecodeChecked || Object.keys(book.bytecodeCheckedViaEthGetCode || {});
  findings.push(finding('bytecode-checked-subset-known', Array.isArray(checked) && checked.length > 0 && checked.every((n) => names.includes(n)),
    'Bytecode-checked entries must name known address-book entries.'));
  const blockers = findings.filter((f) => !f.pass);
  return {
    ok: blockers.length === 0,
    status: blockers.length === 0 ? 'address-book-consistent' : 'address-book-blocked',
    label: 'SIM',
    execution: 'none — static address-book validation only',
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessMandateHealth, assessPaperIntentReadiness, validateAddressBook };
