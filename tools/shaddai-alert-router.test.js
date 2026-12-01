'use strict';
// Tests for shaddai-alert-router.js — run: node tools/shaddai-alert-router.test.js
const assert = require('assert');
const { routeAlerts, classifyBlocker } = require('./shaddai-alert-router');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

check('known blockers classify to their severities', () => {
  assert.strictEqual(classifyBlocker('leverage-within-laws'), 'critical');
  assert.strictEqual(classifyBlocker('stale-feed'), 'high');
  assert.strictEqual(classifyBlocker('builder-value-floor'), 'low');
});

check('unknown blockers fail closed as unknown severity', () => {
  assert.strictEqual(classifyBlocker('something-new'), 'unknown');
});

check('alerts sort highest severity first', () => {
  const r = routeAlerts({
    nowSeconds: 1000,
    events: [
      { blocker: 'builder-value-floor', atSeconds: 900 },
      { blocker: 'liquidation-buffer', atSeconds: 950 },
    ],
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.highestSeverity, 'critical');
  assert.strictEqual(r.alerts[0].blocker, 'liquidation-buffer');
});

check('repeats inside the cooldown are suppressed', () => {
  const r = routeAlerts({
    nowSeconds: 1000,
    cooldownSeconds: 300,
    events: [
      { blocker: 'stale-feed', atSeconds: 100 },
      { blocker: 'stale-feed', atSeconds: 200 },
      { blocker: 'stale-feed', atSeconds: 500 },
    ],
  });
  assert.strictEqual(r.alerts.length, 2);
  assert.strictEqual(r.suppressed.length, 1);
});

check('event without a time fails closed into the manifest', () => {
  const r = routeAlerts({ nowSeconds: 1000, events: [{ blocker: 'stale-feed' }] });
  assert.strictEqual(r.alerts[0].severity, 'unknown');
});

check('missing events fail closed', () => {
  const r = routeAlerts({ nowSeconds: 1000 });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('events-known'));
});

check('missing clock fails closed', () => {
  const r = routeAlerts({ events: [] });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('clock-known'));
});

check('router never claims to send anything', () => {
  const r = routeAlerts({ nowSeconds: 1, events: [] });
  assert.ok(/nothing is sent/.test(r.execution));
  assert.strictEqual(r.highestSeverity, 'none');
});

console.log(passed + ' passed, 0 failed');
