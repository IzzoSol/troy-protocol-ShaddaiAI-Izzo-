'use strict';
const assert = require('node:assert');
const { assessCodePresence, byteLengthFromHex, isValidAddress } = require('./shaddai-code-presence');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

const NOW = '2026-12-01T20:00:00.000Z';
const ADDR_A = '0x6f043507729D617c78235dE20Bd4812b44be5E46';
const ADDR_B = '0x1111111111111111111111111111111111111111';

function liveBundle() {
  return {
    chainId: 99901,
    block: 14794725,
    source: 'live-rpc',
    checkedAt: '2026-12-01T19:59:30.000Z',
    now: NOW,
    contracts: [
      { name: 'AgentLaneHook', address: ADDR_A, codeHex: '0x60016002', expectedBytes: 4 },
      { name: 'MandateFactory', address: ADDR_B, codeBytes: 23483, expectedBytes: 23483 },
    ],
  };
}

check('proven live bundle earns the LIVE label', () => {
  const r = assessCodePresence(liveBundle());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'code-presence-proven');
  assert.strictEqual(r.label, 'LIVE');
  assert.strictEqual(r.contracts[0].bytes, 4);
  assert.strictEqual(r.contracts[1].present, true);
});

check('snapshot source is labelled SNAPSHOT, never LIVE', () => {
  const b = liveBundle(); b.source = 'snapshot'; b.checkedAt = '2026-12-01T19:43:56.000Z';
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.label, 'SNAPSHOT');
});

check('default source is SIM', () => {
  const b = liveBundle(); delete b.source;
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.label, 'SIM');
});

check('LIVE claim without freshness fails closed', () => {
  const b = liveBundle(); b.checkedAt = '2026-12-01T19:00:00.000Z';
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.notStrictEqual(r.label, 'LIVE');
  assert.ok(r.blockers.includes('label-provenance-honest'));
});

check('LIVE claim without a block fails closed', () => {
  const b = liveBundle(); delete b.block;
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('block-anchored'));
  assert.ok(r.blockers.includes('label-provenance-honest'));
});

check('wrong chain fails closed', () => {
  const b = liveBundle(); b.chainId = 1;
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('chain-matches'));
});

check('empty code (0x) fails closed', () => {
  const b = liveBundle(); b.contracts[0].codeHex = '0x'; delete b.contracts[0].expectedBytes;
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('code-present'));
  assert.strictEqual(r.contracts[0].present, false);
});

check('malformed code hex fails closed', () => {
  const b = liveBundle(); b.contracts[0].codeHex = '0x600'; // odd digits
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('code-present'));
});

check('changed deployed size fails closed', () => {
  const b = liveBundle(); b.contracts[1].codeBytes = 24000;
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('expected-sizes-match'));
  assert.strictEqual(r.contracts[1].sizeMatchesExpectation, false);
});

check('malformed address fails closed', () => {
  const b = liveBundle(); b.contracts[0].address = '0x1234';
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('addresses-valid'));
});

check('hex helpers grade payloads exactly', () => {
  assert.strictEqual(byteLengthFromHex('0x'), 0);
  assert.strictEqual(byteLengthFromHex('0x60016002'), 4);
  assert.strictEqual(byteLengthFromHex('0xzz'), null);
  assert.strictEqual(byteLengthFromHex('6001'), null);
  assert.strictEqual(isValidAddress(ADDR_A), true);
  assert.strictEqual(isValidAddress('0x123'), false);
});

check('execution label stays none', () => {
  const r = assessCodePresence(liveBundle());
  assert.ok(r.execution.startsWith('none'));
});

check('empty input fails closed with named blockers', () => {
  const r = assessCodePresence({});
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.length >= 3);
  assert.strictEqual(r.label, 'SIM');
});

check('fractional byte count fails closed', () => {
  const b = liveBundle(); b.contracts[1].codeBytes = 12.5; b.contracts[1].expectedBytes = 12.5;
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('code-present'));
});

check('zero address fails closed', () => {
  const b = liveBundle(); b.contracts[0].address = '0x' + '0'.repeat(40);
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('addresses-valid'));
  assert.strictEqual(isValidAddress('0x' + '0'.repeat(40)), false);
});

check('future-dated evidence fails closed for any source', () => {
  const b = liveBundle(); b.source = 'snapshot'; b.checkedAt = '2026-12-01T21:00:00.000Z';
  const r = assessCodePresence(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('checked-at-not-future'));
});

check('unparseable evaluation time and NaN age limit fail closed', () => {
  const b = liveBundle(); b.now = 'garbage';
  assert.ok(assessCodePresence(b).blockers.includes('now-known'));
  const c = liveBundle(); c.maxAgeMs = NaN;
  assert.ok(assessCodePresence(c).blockers.includes('age-limit-known'));
});

console.log('\n' + passed + ' passed, 0 failed');
