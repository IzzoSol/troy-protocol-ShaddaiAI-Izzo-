'use strict';
// Tests for shaddai-launchpad-readiness.js
// Run: node shaddai-launchpad-readiness.test.js
const assert = require('assert');
const { assessLaunchpadReadiness } = require('./shaddai-launchpad-readiness');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    launcher: { name: 'Troy Launcher', version: '0.1.0' },
    pool: {
      baseAsset: 'TROY', quoteAsset: 'HYPE', feeTierBps: 30,
      rangeModel: 'concentrated', tickSpacing: 60,
      initialLiquidityUsd: 50000, creatorRef: 'creator-1',
    },
    fees: {
      feeLane: 'mandate', builderFeeBps: 25, feeRecipientRef: 'fee-1',
      feeSplit: { creatorBps: 5000, protocolBps: 2000, lpBps: 3000 },
    },
    mandateHooks: {
      mandateRequired: true, capCheckHook: true,
      expiryCheckHook: true, revocationCheckHook: true,
    },
    oracle: {
      source: 'elysium-oracle', maxAgeMs: 60000, twapWindowSeconds: 3600,
      maxDeviationBps: 50, secondSource: 'second-reader',
    },
    disclosure: {
      riskText: 'This is an unaudited paper integration. Tokens can lose value; no outcome is promised.',
      unauditedStated: true, simLabelAcknowledged: true,
    },
    license: {
      upstreamLicense: 'BSL-1.1', attributionPreserved: true,
      changeDate: '2028-11-27', originalCodeOnly: true, productionUseClaimed: false,
    },
  };
}

check('clean integration grades ready with a complete checklist', () => {
  const r = assessLaunchpadReadiness(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'launchpad-ready-paper');
  assert.strictEqual(r.readiness, 'ready');
  assert.deepStrictEqual(r.checklist, { passed: 29, total: 29 });
  assert.strictEqual(r.checklistCompletionPct, 100);
  assert.deepStrictEqual(r.blockers, []);
});

check('every section passes in the clean case', () => {
  const r = assessLaunchpadReadiness(clean());
  assert.strictEqual(r.sections.length, 7);
  assert.ok(r.sections.every((s) => s.pass));
});

check('identical pool assets fail closed', () => {
  const a = clean(); a.pool.quoteAsset = 'TROY';
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pool-pair-stated'));
});

check('concentrated range without tick spacing fails closed', () => {
  const a = clean(); delete a.pool.tickSpacing;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('pool-range-model-stated'));
});

check('fee split not summing to 10000 fails closed', () => {
  const a = clean(); a.fees.feeSplit.lpBps = 2000;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('fee-split-sums-10000'));
});

check('builder fee above the cap fails closed', () => {
  const a = clean(); a.fees.builderFeeBps = 501;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('builder-fee-capped'));
});

check('missing revocation hook grades not-ready', () => {
  const a = clean(); a.mandateHooks.revocationCheckHook = false;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.readiness, 'not-ready');
  assert.ok(r.blockers.includes('revocation-hook-present'));
});

check('mandate not required grades not-ready for mandate-aware integration', () => {
  const a = clean(); a.mandateHooks.mandateRequired = false;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('mandate-required'));
});

check('lax oracle freshness policy fails closed', () => {
  const a = clean(); a.oracle.maxAgeMs = 600000;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('oracle-freshness-policy-stated'));
});

check('TWAP window below the minimum fails closed', () => {
  const a = clean(); a.oracle.twapWindowSeconds = 30;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('twap-window-stated'));
});

check('missing second price source fails closed', () => {
  const a = clean(); delete a.oracle.secondSource;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('second-source-stated'));
});

check('outcome-promise disclosure copy blocks readiness', () => {
  const a = clean();
  a.disclosure.marketingText = 'Guaranteed returns for early buyers.';
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('disclosure-no-outcome-claim'));
});

check('thin risk disclosure fails closed', () => {
  const a = clean(); a.disclosure.riskText = 'Risky.';
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('disclosure-risk-stated'));
});

check('BSL upstream without a change date fails closed', () => {
  const a = clean(); delete a.license.changeDate;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('bsl-change-date-stated'));
});

check('non-BSL upstream needs no change date', () => {
  const a = clean();
  a.license.upstreamLicense = 'MIT';
  delete a.license.changeDate;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, true);
});

check('claimed production use blocks readiness', () => {
  const a = clean(); a.license.productionUseClaimed = true;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('bsl-production-boundary'));
});

check('one failed item blocks readiness despite high completion', () => {
  const a = clean(); delete a.launcher.version;
  const r = assessLaunchpadReadiness(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.readiness, 'not-ready');
  assert.ok(r.checklistCompletionPct > 90);
  assert.ok(r.blockers.includes('launcher-version-stated'));
});

check('empty input fails closed on every checklist item', () => {
  const r = assessLaunchpadReadiness({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'not-ready');
  assert.strictEqual(r.checklist.passed, 0);
  assert.strictEqual(r.blockers.length, 29);
});

check('result never claims execution', () => {
  const r = assessLaunchpadReadiness(clean());
  assert.ok(/readiness grading only/.test(r.execution));
  assert.strictEqual(r.label, 'SIM');
});

console.log(passed + ' passed, 0 failed');
