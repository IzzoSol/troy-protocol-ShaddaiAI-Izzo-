'use strict';
// Tests for shaddai-hook-checker.js — run: node tools/shaddai-hook-checker.test.js
const assert = require('assert');
const {
  checkHook, encodeFlags, decodeFlags, addressLowBits, PERMISSION_BITS,
} = require('./shaddai-hook-checker');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

// Build an address whose low 14 bits encode the given bitmap.
function addressFor(flags) {
  return '0x1000000000000000000000000000000000000000'.slice(0, 42 - 4)
    + flags.toString(16).padStart(4, '0');
}

check('bit positions match the 14-bit layout', () => {
  assert.strictEqual(PERMISSION_BITS.beforeInitialize, 8192);
  assert.strictEqual(PERMISSION_BITS.beforeSwap, 128);
  assert.strictEqual(PERMISSION_BITS.afterSwap, 64);
  assert.strictEqual(PERMISSION_BITS.beforeSwapReturnDelta, 8);
  assert.strictEqual(PERMISSION_BITS.afterRemoveLiquidityReturnDelta, 1);
});

check('encode and decode round-trip', () => {
  const flags = encodeFlags(['beforeSwap', 'afterSwap', 'afterSwapReturnDelta']);
  assert.strictEqual(flags, 128 + 64 + 4);
  assert.deepStrictEqual(decodeFlags(flags).sort(),
    ['afterSwap', 'afterSwapReturnDelta', 'beforeSwap']);
});

check('address low bits read the bitmap', () => {
  assert.strictEqual(addressLowBits(addressFor(0x00c0)), 0x00c0);
  assert.strictEqual(addressLowBits('0x1234'), null);
});

check('consistent hook passes', () => {
  const flags = encodeFlags(['beforeSwap', 'afterSwap']);
  const r = checkHook({ address: addressFor(flags), declaredCallbacks: ['beforeSwap', 'afterSwap'] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'hook-flags-consistent');
  assert.strictEqual(r.label, 'SIM');
});

check('paired return-delta hook passes', () => {
  const declared = ['beforeSwap', 'beforeSwapReturnDelta', 'afterAddLiquidity', 'afterAddLiquidityReturnDelta'];
  const r = checkHook({ address: addressFor(encodeFlags(declared)), declaredCallbacks: declared });
  assert.strictEqual(r.ok, true);
});

check('permissions object form passes', () => {
  const flags = encodeFlags(['beforeAddLiquidity', 'afterRemoveLiquidity']);
  const r = checkHook({
    address: addressFor(flags),
    declaredCallbacks: { beforeAddLiquidity: true, afterRemoveLiquidity: true, beforeSwap: false },
  });
  assert.strictEqual(r.ok, true);
});

check('address that does not encode the flags fails closed', () => {
  const r = checkHook({ address: addressFor(0), declaredCallbacks: ['beforeSwap'] });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('address-encodes-flags'));
});

check('address encoding extra undeclared bits fails closed', () => {
  const r = checkHook({
    address: addressFor(encodeFlags(['beforeSwap', 'afterDonate'])),
    declaredCallbacks: ['beforeSwap'],
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('address-encodes-flags'));
});

check('unpaired return-delta declaration fails closed', () => {
  const r = checkHook({
    address: addressFor(encodeFlags(['beforeSwapReturnDelta', 'afterSwap'])),
    declaredCallbacks: ['beforeSwapReturnDelta', 'afterSwap'],
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('delta-paired-beforeSwapReturnDelta'));
});

check('address encoding an unpaired delta fails closed', () => {
  const r = checkHook({
    address: addressFor(encodeFlags(['afterSwap', 'afterSwapReturnDelta'])),
    declaredCallbacks: ['afterSwap'],
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('address-encodes-flags'));
});

check('stated bitmap mismatch fails closed', () => {
  const flags = encodeFlags(['beforeSwap']);
  const r = checkHook({ address: addressFor(flags), declaredCallbacks: ['beforeSwap'], flags: flags | 64 });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('flags-match-declared'));
});

check('stated bitmap outside 14 bits fails closed', () => {
  const flags = encodeFlags(['beforeSwap']);
  const r = checkHook({ address: addressFor(flags), declaredCallbacks: ['beforeSwap'], flags: 0x4000 });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('flags-within-bitmap'));
});

check('unknown callback name fails closed', () => {
  const r = checkHook({ address: addressFor(0), declaredCallbacks: ['beforeSwap', 'onFlashLoan'] });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('declared-known'));
});

check('no declared callbacks fails closed', () => {
  assert.strictEqual(checkHook({ address: addressFor(0), declaredCallbacks: [] }).ok, false);
  assert.strictEqual(checkHook({ address: addressFor(0) }).ok, false);
});

check('malformed address fails closed', () => {
  const r = checkHook({ address: '0xZZZ', declaredCallbacks: ['beforeSwap'] });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
});

check('pass never claims safety approval', () => {
  const flags = encodeFlags(['beforeSwap']);
  const r = checkHook({ address: addressFor(flags), declaredCallbacks: ['beforeSwap'] });
  assert.ok(/not a safety approval/.test(r.execution));
});

console.log(passed + ' passed, 0 failed');
