'use strict';
// Offline tests for shaddai-connection-proof helpers. No network:
// main() only runs when the file is executed directly.
const assert = require('node:assert');
const { byteLength, proofPassed } = require('./shaddai-connection-proof');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

function goodProof() {
  return {
    chainIdMatches99901: true,
    addressBook: { ok: true },
    bytecode: {
      hermesHook: { present: true, matchesExpectedBytes: true },
      poseidonFeed: { present: true, matchesExpectedBytes: true },
    },
  };
}

check('byteLength grades hex payloads exactly', () => {
  assert.strictEqual(byteLength('0x'), 0);
  assert.strictEqual(byteLength('0x60016002'), 4);
  assert.strictEqual(byteLength('0x600'), 0);
  assert.strictEqual(byteLength('0xzz'), 0);
  assert.strictEqual(byteLength(null), 0);
});

check('complete proof passes', () => {
  assert.strictEqual(proofPassed(goodProof()), true);
});

check('resized bytecode fails the proof closed', () => {
  const p = goodProof();
  p.bytecode.hermesHook.matchesExpectedBytes = false;
  assert.strictEqual(proofPassed(p), false);
});

check('missing bytecode, wrong chain, or bad book fail closed', () => {
  const a = goodProof(); a.bytecode.poseidonFeed.present = false;
  assert.strictEqual(proofPassed(a), false);
  const b = goodProof(); b.chainIdMatches99901 = false;
  assert.strictEqual(proofPassed(b), false);
  const c = goodProof(); c.addressBook = { ok: false };
  assert.strictEqual(proofPassed(c), false);
  const d = goodProof(); d.bytecode = {};
  assert.strictEqual(proofPassed(d), false);
  assert.strictEqual(proofPassed(null), false);
});

console.log('\n' + passed + ' passed, 0 failed');
