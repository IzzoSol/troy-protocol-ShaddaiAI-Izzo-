'use strict';
// Tests for shaddai-hook-registry.js — run: node tools/shaddai-hook-registry.test.js
const assert = require('assert');
const { validateHookEntry, validateHookRegistry } = require('./shaddai-hook-registry');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function cleanEntry() {
  return {
    chainId: 99901,
    address: '0x98e560081FE827BB718160a0fe5530E87331E0C4',
    name: 'AgentLaneHook',
    flags: 0x00a8,
    lanes: ['mandate-lane', 'fee'],
  };
}

check('clean entry validates', () => {
  const r = validateHookEntry(cleanEntry());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'entry-valid');
});

check('wrong chain fails closed', () => {
  const e = cleanEntry(); e.chainId = 1;
  const r = validateHookEntry(e);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('chain-elysium'));
});

check('malformed address fails closed', () => {
  const e = cleanEntry(); e.address = '0x1234';
  assert.strictEqual(validateHookEntry(e).ok, false);
});

check('flags outside the bitmap fail closed', () => {
  const e = cleanEntry(); e.flags = 0x4000;
  assert.strictEqual(validateHookEntry(e).ok, false);
});

check('unknown lane tag fails closed', () => {
  const e = cleanEntry(); e.lanes = ['casino'];
  const r = validateHookEntry(e);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('lanes-known'));
});

check('clean registry validates', () => {
  const b = cleanEntry(); b.address = '0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0'; b.name = 'HermesHook';
  const r = validateHookRegistry([cleanEntry(), b]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.entryCount, 2);
});

check('duplicate hook addresses fail closed', () => {
  const r = validateHookRegistry([cleanEntry(), cleanEntry()]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('no-duplicate-hooks'));
});

check('one invalid entry fails the registry', () => {
  const bad = cleanEntry(); bad.address = '0x0000000000000000000000000000000000000001'; bad.name = '';
  const r = validateHookRegistry([cleanEntry(), bad]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.invalidCount, 1);
});

check('empty registry fails closed', () => {
  assert.strictEqual(validateHookRegistry([]).ok, false);
});

check('validation never claims safety approval', () => {
  const r = validateHookRegistry([cleanEntry()]);
  assert.ok(/not a safety approval/.test(r.execution));
});

console.log(passed + ' passed, 0 failed');
