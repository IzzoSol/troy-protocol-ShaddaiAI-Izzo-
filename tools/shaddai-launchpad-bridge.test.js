'use strict';
// Tests for shaddai-launchpad-bridge.js — run: node tools/shaddai-launchpad-bridge.test.js
const assert = require('node:assert');
const { planLaunchpadBridge, feeLoadUsd } = require('./shaddai-launchpad-bridge');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

function clean() {
  return {
    token: { currentVenue: 'bondingCurve' },
    venues: {
      bondingCurve: {
        feeBps: 125, depthUsdAt1Pct: 50000, mandateLane: false,
        proven: true, pathVerified: true,
      },
      agentLanePool: {
        feeBps: 30, depthUsdAt1Pct: 80000, mandateLane: true,
        proven: true, pathVerified: true,
      },
    },
    intent: {
      mode: 'migrate', tradeSizeUsd: 1000,
      minDepthUsdAt1Pct: 25000, seedLiquidityUsd: 20000,
      requiresMandateLane: true,
    },
  };
}

check('clean inputs prepare a comparison and migration plan', () => {
  const r = planLaunchpadBridge(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'launchpad-bridge-prepared');
  assert.strictEqual(r.comparison.feeLoadUsd.current, 12.5);
  assert.strictEqual(r.comparison.feeLoadUsd.target, 3);
  assert.strictEqual(r.comparison.feeLoadUsd.savingUsd, 9.5);
  assert.strictEqual(r.comparison.mandateLaneUtility.target, true);
  assert.strictEqual(r.recommendation, 'migrate-to-target');
  assert.ok(r.plan.length >= 3);
});

check('fee load math: 125 bps on $1000 is $12.50', () => {
  assert.strictEqual(feeLoadUsd(1000, 125), 12.5);
  assert.strictEqual(feeLoadUsd(1000, 'x'), null);
});

check('verified paths label SIM and still claim no live integration', () => {
  const r = planLaunchpadBridge(clean());
  assert.strictEqual(r.label, 'SIM');
  assert.strictEqual(r.liveIntegrationClaimed, false);
  assert.ok(/claims no live integration/.test(r.integrationClaim));
});

check('unverified target path labels the plan PROPOSAL', () => {
  const a = clean(); a.venues.agentLanePool.pathVerified = false;
  const r = planLaunchpadBridge(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.label, 'PROPOSAL');
  assert.strictEqual(r.liveIntegrationClaimed, false);
  assert.ok(/no live integration exists or is claimed/.test(r.integrationClaim));
});

check('missing venue data fails closed', () => {
  const a = clean(); delete a.venues.agentLanePool.depthUsdAt1Pct;
  const r = planLaunchpadBridge(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('agentLanePool-data-known'));
  assert.strictEqual(r.comparison, null);
});

check('unproven venue data fails closed', () => {
  const a = clean(); a.venues.bondingCurve.proven = false;
  const r = planLaunchpadBridge(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('bondingCurve-data-proven'));
});

check('target depth under the declared floor fails closed', () => {
  const a = clean(); a.venues.agentLanePool.depthUsdAt1Pct = 10000;
  const r = planLaunchpadBridge(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('target-depth-meets-floor'));
});

check('required mandate utility missing on target fails closed', () => {
  const a = clean(); a.venues.agentLanePool.mandateLane = false;
  const r = planLaunchpadBridge(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('mandate-lane-utility'));
});

check('unknown current venue fails closed', () => {
  const a = clean(); a.token.currentVenue = 'elsewhere';
  assert.strictEqual(planLaunchpadBridge(a).ok, false);
});

check('invalid mode fails closed', () => {
  const a = clean(); a.intent.mode = 'teleport';
  const r = planLaunchpadBridge(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('mode-known'));
});

check('missing seed liquidity fails closed', () => {
  const a = clean(); delete a.intent.seedLiquidityUsd;
  assert.strictEqual(planLaunchpadBridge(a).ok, false);
});

check('dual-list mode recommends dual-list when target wins', () => {
  const a = clean(); a.intent.mode = 'dual-list';
  const r = planLaunchpadBridge(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.recommendation, 'dual-list-with-target-primary');
});

check('deeper cheaper current venue recommends staying', () => {
  const a = clean();
  a.token.currentVenue = 'agentLanePool';
  a.intent.requiresMandateLane = false;
  const r = planLaunchpadBridge(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.recommendation, 'stay-on-current');
});

check('result never claims execution', () => {
  const r = planLaunchpadBridge(clean());
  assert.ok(r.execution.startsWith('none'));
  assert.ok(/prepare-only/.test(r.execution));
});

check('empty input fails closed with named blockers', () => {
  const r = planLaunchpadBridge({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.length >= 5);
  assert.deepStrictEqual(r.plan, []);
  assert.strictEqual(r.liveIntegrationClaimed, false);
});

console.log('\n' + passed + ' passed, 0 failed');
