'use strict';
const assert = require('assert');
const {
  assessMandateHealth,
  assessPaperIntentReadiness,
  validateAddressBook,
} = require('./shaddai-mandate-health');
const troy = require('../../../repos/shaddai-mcp/lib/troy-bridge');
const verified = require('../../../troy-elysium-fork-2026-12-01/verified-addresses.json');

let pass = 0;
function check(name, fn) {
  fn();
  pass++;
  console.log('PASS  ' + name);
}

const NOW = '2026-12-01T13:20:00.000Z';
const MANDATE = {
  owner: 'owner-1',
  agent: 'agent-1',
  allowedPools: ['pool-a'],
  perTradeCapUsd: 100,
  perDayCapUsd: 250,
  maxSlippageBps: 50,
  drawdownHaltPct: 10,
  drawdownPct: 2,
  spentTodayUsd: 40,
  expiresAt: '2099-01-01T00:00:00.000Z',
  revoked: false,
};
const ORACLE = { price: 100, asOf: '2026-12-01T13:19:30.000Z' };
const INTENT = { kind: 'trade', pool: 'pool-a', amountUsd: 50, expectedPrice: 100.2 };

check('healthy mandate is paper-ready', () => {
  const r = assessMandateHealth({ mandate: MANDATE, oracle: ORACLE, now: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'paper-ready');
  assert.deepStrictEqual(r.blockers, []);
});

check('missing mandate fields fail closed', () => {
  const r = assessMandateHealth({ mandate: {}, oracle: ORACLE, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('owner-present'));
  assert.ok(r.blockers.includes('pool-allowlist-present'));
  assert.ok(r.blockers.includes('not-revoked'));
});

check('stale oracle blocks readiness', () => {
  const r = assessMandateHealth({ mandate: MANDATE, oracle: { price: 100, asOf: '2026-12-01T13:00:00.000Z' }, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('oracle-fresh'));
});

check('inconsistent caps block readiness', () => {
  const r = assessMandateHealth({ mandate: { ...MANDATE, perDayCapUsd: 50 }, oracle: ORACLE, now: NOW });
  assert.ok(r.blockers.includes('cap-order-consistent'));
});

check('paper intent readiness passes clean intent', () => {
  const r = assessPaperIntentReadiness({ mandate: MANDATE, oracle: ORACLE, intent: INTENT, now: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'paper-prepared-awaiting-user-approval');
  assert.strictEqual(r.slippageBps, 20);
});

check('withdrawal intent is blocked', () => {
  const r = assessPaperIntentReadiness({ mandate: MANDATE, oracle: ORACLE, intent: { ...INTENT, kind: 'withdraw' }, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('intent-is-trade'));
});

check('over-cap paper intent is blocked', () => {
  const r = assessPaperIntentReadiness({ mandate: MANDATE, oracle: ORACLE, intent: { ...INTENT, amountUsd: 500 }, now: NOW });
  assert.ok(r.blockers.includes('intent-within-per-trade-cap'));
  assert.ok(r.blockers.includes('intent-within-per-day-cap'));
});

check('readiness agrees with bridge mandate checks on clean intent', () => {
  const bridge = troy.checkMandate(INTENT, MANDATE, { price: ORACLE.price });
  const readiness = assessPaperIntentReadiness({ mandate: MANDATE, oracle: ORACLE, intent: INTENT, now: NOW });
  assert.strictEqual(bridge.pass, true);
  assert.strictEqual(readiness.ok, true);
});

check('bridge address book validates', () => {
  const r = validateAddressBook(troy.REPO_VERIFIED_ADDRESSES);
  assert.strictEqual(r.ok, true, JSON.stringify(r.blockers));
});

check('verified-address record validates and matches bridge constants', () => {
  const r = validateAddressBook(verified);
  assert.strictEqual(r.ok, true, JSON.stringify(r.blockers));
  for (const [name, address] of Object.entries(verified.addresses)) {
    assert.strictEqual(troy.REPO_VERIFIED_ADDRESSES[name], address, name);
  }
});

check('bad address book fails closed', () => {
  const r = validateAddressBook({ chainId: 1, addresses: { hermesHook: 'nope' } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('chain-id-99901'));
  assert.ok(r.blockers.includes('address-hermesHook'));
});

check('overspent mandate is not paper-ready', () => {
  const r = assessMandateHealth({ mandate: { ...MANDATE, spentTodayUsd: 9999 }, oracle: ORACLE, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('spent-within-per-day-cap'));
});

check('negative drawdown and over-100 halt fail closed', () => {
  assert.strictEqual(assessMandateHealth({ mandate: { ...MANDATE, drawdownPct: -50 }, oracle: ORACLE, now: NOW }).ok, false);
  assert.strictEqual(assessMandateHealth({ mandate: { ...MANDATE, drawdownHaltPct: 150, drawdownPct: 99 }, oracle: ORACLE, now: NOW }).ok, false);
});

check('non-numeric paper amount fails closed', () => {
  assert.strictEqual(assessPaperIntentReadiness({ mandate: MANDATE, oracle: ORACLE, intent: { ...INTENT, amountUsd: '50' }, now: NOW }).ok, false);
  assert.strictEqual(assessPaperIntentReadiness({ mandate: MANDATE, oracle: ORACLE, intent: { ...INTENT, amountUsd: true }, now: NOW }).ok, false);
});

check('zero expected price fails closed', () => {
  const r = assessPaperIntentReadiness({ mandate: MANDATE, oracle: ORACLE, intent: { ...INTENT, expectedPrice: 0 }, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('intent-slippage-within-limit'));
});

check('zero-address book fails closed', () => {
  const zero = '0x' + '0'.repeat(40);
  const addresses = {};
  for (const n of ['hermesHook', 'poseidonFeed', 'poseidonHook', 'wallsLocker', 'priceHistory', 'poseidonFeedReader', 'mandateFactory', 'agentLaneHook', 'poolManager']) addresses[n] = zero;
  const r = validateAddressBook({ chainId: 99901, addresses, bytecodeCheckedViaEthGetCode: { hermesHook: 0 } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('address-hermesHook'));
  assert.ok(r.blockers.includes('addresses-distinct'));
});

check('outputs carry no execution path', () => {
  const r = assessPaperIntentReadiness({ mandate: MANDATE, oracle: ORACLE, intent: INTENT, now: NOW });
  assert.match(r.execution, /no execution path/);
  assert.strictEqual(r.label, 'SIM');
});

check('epoch evaluation time is honored, not replaced by wall clock', () => {
  const r = assessMandateHealth({ mandate: MANDATE, oracle: ORACLE, now: '1970-01-01T00:00:00.000Z' });
  assert.strictEqual(r.checkedAt, '1970-01-01T00:00:00.000Z');
  assert.strictEqual(r.ok, false);
});

check('unparseable evaluation time fails closed', () => {
  const r = assessMandateHealth({ mandate: MANDATE, oracle: { price: 100, asOf: new Date().toISOString() }, now: 'garbage' });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('now-known'));
});

check('non-string owner and pool entries fail closed', () => {
  const r = assessMandateHealth({ mandate: { ...MANDATE, owner: 123, allowedPools: [null] }, oracle: ORACLE, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('owner-present'));
  assert.ok(r.blockers.includes('pool-allowlist-present'));
});

check('NaN oracle age limit fails closed instead of defaulting', () => {
  const r = assessMandateHealth({ mandate: MANDATE, oracle: ORACLE, now: NOW, maxOracleAgeMs: NaN });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('oracle-age-limit-known'));
});

console.log('\nshaddai mandate-health tests: ' + pass + ' passed, 0 failed');
