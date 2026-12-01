'use strict';
// Tests for shaddai-oracle-freshness.js — plain node, no deps.
const assert = require('assert');
const { assessOracleFreshness, deviationBps } = require('./shaddai-oracle-freshness');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('ok - ' + name); }

const NOW = '2026-12-01T20:00:00.000Z';
function freshBundle() {
  return {
    now: NOW,
    spot: { price: 69.135, asOf: '2026-12-01T19:59:40.000Z', block: 14794725 },
    twap: { price: 69.10, windowSeconds: 3600 },
    secondSource: { price: 69.14 },
  };
}

t('fresh corroborated bundle passes', () => {
  const r = assessOracleFreshness(freshBundle());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'fresh-and-corroborated');
});
t('missing spot fails closed', () => {
  const b = freshBundle(); b.spot = {};
  const r = assessOracleFreshness(b);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
});
t('stale spot fails closed', () => {
  const b = freshBundle(); b.spot.asOf = '2026-12-01T19:50:00.000Z';
  const r = assessOracleFreshness(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('spot-fresh'));
});
t('future spot timestamp fails closed', () => {
  const b = freshBundle(); b.spot.asOf = '2026-12-01T20:05:00.000Z';
  assert.strictEqual(assessOracleFreshness(b).ok, false);
});
t('missing block fails closed', () => {
  const b = freshBundle(); delete b.spot.block;
  const r = assessOracleFreshness(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('spot-block-known'));
});
t('spot/TWAP disagreement fails closed', () => {
  const b = freshBundle(); b.twap.price = 60;
  const r = assessOracleFreshness(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('spot-twap-agree'));
});
t('missing TWAP window fails closed', () => {
  const b = freshBundle(); delete b.twap.windowSeconds;
  assert.strictEqual(assessOracleFreshness(b).ok, false);
});
t('missing second source fails closed', () => {
  const b = freshBundle(); b.secondSource = {};
  const r = assessOracleFreshness(b);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('second-source-known'));
});
t('second-source disagreement fails closed', () => {
  const b = freshBundle(); b.secondSource.price = 75;
  assert.strictEqual(assessOracleFreshness(b).ok, false);
});
t('custom tolerance respected', () => {
  const b = freshBundle(); b.twap.price = 68.5; b.maxDeviationBps = 200;
  assert.strictEqual(assessOracleFreshness(b).ok, true);
});
t('deviationBps math', () => {
  assert.strictEqual(Math.round(deviationBps(101, 100)), 100);
  assert.strictEqual(deviationBps(1, 0), null);
});
t('execution label stays none', () => {
  const r = assessOracleFreshness(freshBundle());
  assert.ok(r.execution.startsWith('none'));
});

console.log(passed + ' passed, 0 failed');
