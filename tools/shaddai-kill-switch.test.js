'use strict';
// Tests for shaddai-kill-switch.js — run: node tools/shaddai-kill-switch.test.js
const assert = require('assert');
const { auditKillSwitch } = require('./shaddai-kill-switch');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    nowSeconds: 1000,
    mandate: { revoked: false, expiresAtSeconds: 2000, dailyCapUsd: 500, dailyUsedUsd: 100 },
    oracle: { updatedAtSeconds: 990 },
    refusalLog: [{ reason: 'cap-check', atSeconds: 900 }],
  };
}

check('clean mandate verifies clear with intact log', () => {
  const r = auditKillSwitch(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.switchState, 'clear');
  assert.strictEqual(r.tripped, false);
  assert.strictEqual(r.firedRules.length, 0);
  assert.strictEqual(r.logIntegrity.intact, true);
  assert.strictEqual(r.oracleAgeSeconds, 10);
});

check('revoked mandate trips with named rule', () => {
  const a = clean(); a.mandate.revoked = true;
  const r = auditKillSwitch(a);
  assert.strictEqual(r.tripped, true);
  assert.ok(r.firedRules.includes('mandate-revoked'));
});

check('expired mandate trips, boundary at expiry counts as expired', () => {
  const a = clean(); a.mandate.expiresAtSeconds = 1000;
  const r = auditKillSwitch(a);
  assert.strictEqual(r.tripped, true);
  assert.ok(r.firedRules.includes('mandate-expired'));
});

check('exhausted daily cap trips', () => {
  const a = clean(); a.mandate.dailyUsedUsd = 500;
  const r = auditKillSwitch(a);
  assert.strictEqual(r.tripped, true);
  assert.ok(r.firedRules.includes('daily-cap-exhausted'));
});

check('three consecutive refusals trip, two do not', () => {
  const a = clean();
  a.refusalLog = [
    { reason: 'a', atSeconds: 900 },
    { reason: 'b', atSeconds: 910 },
  ];
  assert.strictEqual(auditKillSwitch(a).tripped, false);
  a.refusalLog.push({ reason: 'c', atSeconds: 920 });
  const r = auditKillSwitch(a);
  assert.strictEqual(r.tripped, true);
  assert.ok(r.firedRules.includes('consecutive-refusals'));
  assert.strictEqual(r.consecutiveRefusals, 3);
});

check('oracle older than 30s trips, exactly 30s does not', () => {
  const a = clean(); a.oracle.updatedAtSeconds = 970;
  assert.strictEqual(auditKillSwitch(a).tripped, false);
  a.oracle.updatedAtSeconds = 969;
  const r = auditKillSwitch(a);
  assert.strictEqual(r.tripped, true);
  assert.ok(r.firedRules.includes('stale-oracle'));
});

check('multiple fired rules are all named', () => {
  const a = clean(); a.mandate.revoked = true; a.oracle.updatedAtSeconds = 100;
  const r = auditKillSwitch(a);
  assert.strictEqual(r.firedRules.length, 2);
  assert.ok(r.firedRules.includes('mandate-revoked'));
  assert.ok(r.firedRules.includes('stale-oracle'));
});

check('non-monotonic log timestamps fail closed as unknown', () => {
  const a = clean();
  a.refusalLog = [
    { reason: 'a', atSeconds: 920 },
    { reason: 'b', atSeconds: 910 },
  ];
  const r = auditKillSwitch(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.switchState, 'unknown');
  assert.strictEqual(r.tripped, null);
  assert.strictEqual(r.logIntegrity.intact, false);
  assert.ok(r.blockers.includes('refusal-log-intact'));
});

check('log entry without a reason fails closed', () => {
  const a = clean(); a.refusalLog = [{ atSeconds: 900 }];
  const r = auditKillSwitch(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.tripped, null);
});

check('future-dated log entry fails closed', () => {
  const a = clean(); a.refusalLog = [{ reason: 'a', atSeconds: 5000 }];
  assert.strictEqual(auditKillSwitch(a).ok, false);
});

check('missing refusal log fails closed instead of reading as zero refusals', () => {
  const a = clean(); delete a.refusalLog;
  const r = auditKillSwitch(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.tripped, null);
  assert.ok(r.blockers.includes('refusal-log-intact'));
});

check('empty refusal log is intact and clear', () => {
  const a = clean(); a.refusalLog = [];
  const r = auditKillSwitch(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.consecutiveRefusals, 0);
  assert.strictEqual(r.tripped, false);
});

check('future oracle timestamp fails closed', () => {
  const a = clean(); a.oracle.updatedAtSeconds = 2000;
  const r = auditKillSwitch(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('oracle-known'));
});

check('unknown revocation state fails closed, never reported clear', () => {
  const a = clean(); delete a.mandate.revoked;
  const r = auditKillSwitch(a);
  assert.strictEqual(r.switchState, 'unknown');
  assert.strictEqual(r.tripped, null);
  assert.ok(/halt/.test(r.failClosedAction));
});

check('empty input fails closed with named blockers', () => {
  const r = auditKillSwitch({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.length >= 4);
});

check('result never claims execution', () => {
  const r = auditKillSwitch(clean());
  assert.ok(/read-only audit/.test(r.execution));
  assert.strictEqual(r.label, 'SIM');
});

console.log(passed + ' passed, 0 failed');
