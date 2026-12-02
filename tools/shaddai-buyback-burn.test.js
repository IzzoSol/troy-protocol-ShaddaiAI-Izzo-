'use strict';
const assert = require('node:assert');
const { assessBuybackBurn, maxBuybackUsd } = require('./shaddai-buyback-burn');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

const base = {
  revenue: { amountUsd: 10000, proven: true },
  price: { priceUsd: 2, ageSeconds: 30 },
  split: { buybackBps: 5000, liquidityBps: 3000, holdBps: 2000 },
  depth: { onePercentDepthUsd: 200000 },
  attestation: { burnAddress: 'burn-destination', burnAddressProven: true, method: 'receipt+supply-delta' },
};

check('proven revenue and fresh price prepare a plan', () => {
  const r = assessBuybackBurn(base);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'buyback-burn-prepared');
  assert.strictEqual(r.buybackUsd, 5000);
  assert.strictEqual(r.liquidityUsd, 3000);
  assert.strictEqual(r.holdUsd, 2000);
  assert.strictEqual(r.estimatedTokensBought, 2500);
});

check('split amounts sum to revenue', () => {
  const r = assessBuybackBurn(base);
  assert.strictEqual(r.buybackUsd + r.liquidityUsd + r.holdUsd, 10000);
});

check('impact ceiling is 5 percent of 1%-depth', () => {
  assert.strictEqual(maxBuybackUsd(200000), 10000);
  assert.strictEqual(maxBuybackUsd(0), null);
  const r = assessBuybackBurn(base);
  assert.strictEqual(r.impactCeilingUsd, 10000);
  assert.strictEqual(r.impactBpsOfDepth, 250);
});

check('buyback at the ceiling passes, above it fails closed', () => {
  const atCeiling = assessBuybackBurn({
    ...base, revenue: { amountUsd: 20000, proven: true },
  });
  assert.strictEqual(atCeiling.ok, true);
  const over = assessBuybackBurn({
    ...base, revenue: { amountUsd: 20002, proven: true },
  });
  assert.strictEqual(over.ok, false);
  assert.strictEqual(over.status, 'unknown');
  assert.ok(over.blockers.includes('impact-within-ceiling'));
  assert.strictEqual(over.buybackUsd, null);
});

check('unproven revenue fails closed', () => {
  const r = assessBuybackBurn({ ...base, revenue: { amountUsd: 10000 } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('revenue-proven'));
  assert.strictEqual(r.estimatedTokensBought, null);
});

check('stale price fails closed', () => {
  const r = assessBuybackBurn({ ...base, price: { priceUsd: 2, ageSeconds: 301 } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('price-fresh'));
});

check('unknown price age fails closed', () => {
  const r = assessBuybackBurn({ ...base, price: { priceUsd: 2 } });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('price-fresh'));
});

check('split that does not sum to full fails closed', () => {
  const r = assessBuybackBurn({
    ...base, split: { buybackBps: 5000, liquidityBps: 3000, holdBps: 1000 },
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('split-sums-to-full'));
});

check('missing depth fails closed', () => {
  const r = assessBuybackBurn({ ...base, depth: {} });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('depth-known'));
  assert.ok(r.blockers.includes('impact-within-ceiling'));
});

check('unproven burn destination fails closed', () => {
  const r = assessBuybackBurn({
    ...base, attestation: { burnAddress: 'burn-destination', method: 'receipt+supply-delta' },
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('burn-address-proven'));
});

check('missing attestation method fails closed', () => {
  const r = assessBuybackBurn({
    ...base, attestation: { burnAddress: 'burn-destination', burnAddressProven: true },
  });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('attestation-method-named'));
});

check('zero-buyback split needs no burn attestation', () => {
  const r = assessBuybackBurn({
    ...base,
    split: { buybackBps: 0, liquidityBps: 6000, holdBps: 4000 },
    attestation: {},
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.buybackUsd, 0);
  assert.strictEqual(r.estimatedTokensBought, 0);
  assert.strictEqual(r.attestationRequired, null);
});

check('attestation requirement is stated on a ready plan', () => {
  const r = assessBuybackBurn(base);
  assert.ok(r.attestationRequired.includes('receipt+supply-delta'));
  assert.ok(r.execution.startsWith('none'));
  assert.strictEqual(r.label, 'SIM');
});

console.log('\n' + passed + ' passed, 0 failed');
