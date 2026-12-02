'use strict';
// Tests for shaddai-vault-metrics.js — run: node tools/shaddai-vault-metrics.test.js
const assert = require('assert');
const { computeVaultMetrics } = require('./shaddai-vault-metrics');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

const DAY = 86400000;
const T0 = Date.UTC(2026, 0, 1);

function daily(navs) {
  return { series: navs.map((nav, i) => ({ timestampMs: T0 + i * DAY, nav })) };
}

function alternating(count) {
  const navs = [100];
  for (let i = 0; i < count - 1; i += 1) navs.push(navs[i] * (i % 2 === 0 ? 1.1 : 0.9));
  return navs;
}

function windowOf(r, days) {
  return r.windows.find((w) => w.days === days);
}

check('alternating +10%/-10% series gives exact drawdown, volatility, and zero Sharpe', () => {
  const r = computeVaultMetrics(daily(alternating(11)));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'metrics-computed');
  assert.strictEqual(r.maxDrawdownBps, 1355);
  assert.ok(Math.abs(r.maxDrawdown - (1 - Math.pow(0.99, 5) / 1.1)) < 1e-6);
  assert.strictEqual(r.drawdownPeakTimestampMs, T0 + DAY);
  assert.strictEqual(r.drawdownTroughTimestampMs, T0 + 10 * DAY);
  assert.strictEqual(r.volatility, 0.105409);
  assert.ok(Math.abs(r.sharpePerPeriod) < 1e-6);
  const expectedAnnualized = Math.sqrt(0.1 / 9) * Math.sqrt(365.25);
  assert.ok(Math.abs(r.annualizedVolatility - expectedAnnualized) < 1e-6);
  assert.ok(Math.abs(r.totalReturn - (Math.pow(0.99, 5) - 1)) < 1e-6);
  assert.strictEqual(r.pointCount, 11);
  assert.strictEqual(r.returnCount, 10);
  assert.strictEqual(r.spanDays, 10);
});

check('steady 1% daily growth gives the same APR in every window and no invented Sharpe', () => {
  const navs = Array.from({ length: 100 }, (_, i) => 100 * Math.pow(1.01, i));
  const r = computeVaultMetrics(daily(navs));
  assert.strictEqual(r.ok, true);
  const expectedApr = Math.pow(1.01, 365.25) - 1;
  [7, 30, 90].forEach((days) => {
    assert.strictEqual(windowOf(r, days).status, 'computed');
    assert.ok(Math.abs(windowOf(r, days).apr - expectedApr) < 1e-4);
    assert.strictEqual(windowOf(r, days).elapsedDays, days);
  });
  assert.strictEqual(r.maxDrawdownBps, 0);
  assert.strictEqual(r.volatility, 0);
  assert.strictEqual(r.sharpe, null);
  assert.ok(r.unavailableMetrics.includes('sharpe'));
  assert.ok(Math.abs(r.totalReturn - (Math.pow(1.01, 99) - 1)) < 1e-4);
});

check('max drawdown finds the later, deeper peak-to-trough pair', () => {
  const r = computeVaultMetrics(daily([100, 120, 90, 130, 65, 65, 65, 65, 65, 65]));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.maxDrawdownBps, 5000);
  assert.strictEqual(r.drawdownPeakTimestampMs, T0 + 3 * DAY);
  assert.strictEqual(r.drawdownTroughTimestampMs, T0 + 4 * DAY);
});

check('known mean and stdev give the exact per-period Sharpe', () => {
  const navs = [100];
  for (let i = 0; i < 10; i += 1) navs.push(navs[i] * (i % 2 === 0 ? 1.02 : 1));
  const r = computeVaultMetrics(daily(navs));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.meanReturn, 0.01);
  assert.strictEqual(r.volatility, 0.010541);
  assert.strictEqual(r.sharpePerPeriod, 0.948683);
  const expectedSharpe = (0.01 / Math.sqrt(0.001 / 9)) * Math.sqrt(365.25);
  assert.ok(Math.abs(r.sharpe - expectedSharpe) < 1e-5);
});

check('series under 10 points fails closed', () => {
  const r = computeVaultMetrics(daily(alternating(9)));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('min-points'));
  assert.strictEqual(r.maxDrawdown, null);
  assert.strictEqual(r.volatility, null);
  assert.ok(r.windows.every((w) => w.status === 'unknown' && w.apr === null));
});

check('exactly 10 points passes', () => {
  assert.strictEqual(computeVaultMetrics(daily(alternating(10))).ok, true);
});

check('zero NAV fails closed', () => {
  const navs = alternating(12); navs[5] = 0;
  const r = computeVaultMetrics(daily(navs));
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('nav-positive'));
});

check('negative NAV fails closed', () => {
  const navs = alternating(12); navs[5] = -5;
  const r = computeVaultMetrics(daily(navs));
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('nav-positive'));
});

check('a time gap over 2x the median interval fails closed', () => {
  const series = [];
  for (let i = 0; i < 15; i += 1) {
    series.push({ timestampMs: T0 + (i < 10 ? i : i + 9) * DAY, nav: 100 + i });
  }
  const r = computeVaultMetrics({ series });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('no-gaps'));
  assert.strictEqual(r.volatility, null);
});

check('out-of-order timestamps fail closed', () => {
  const input = daily(alternating(12));
  const tmp = input.series[3].timestampMs;
  input.series[3].timestampMs = input.series[4].timestampMs;
  input.series[4].timestampMs = tmp;
  const r = computeVaultMetrics(input);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('timestamps-increasing'));
});

check('duplicate timestamps fail closed', () => {
  const input = daily(alternating(12));
  input.series[4].timestampMs = input.series[3].timestampMs;
  const r = computeVaultMetrics(input);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('timestamps-increasing'));
});

check('a point missing its NAV fails closed', () => {
  const input = daily(alternating(12));
  delete input.series[6].nav;
  const r = computeVaultMetrics(input);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('points-well-formed'));
});

check('windows the series does not span read unknown, core metrics still compute', () => {
  const r = computeVaultMetrics(daily(alternating(11)));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(windowOf(r, 7).status, 'computed');
  assert.strictEqual(windowOf(r, 7).elapsedDays, 7);
  assert.ok(windowOf(r, 7).apr < 0);
  assert.strictEqual(windowOf(r, 30).status, 'unknown');
  assert.strictEqual(windowOf(r, 30).apr, null);
  assert.strictEqual(windowOf(r, 90).status, 'unknown');
  assert.deepStrictEqual(r.unavailableWindows, [30, 90]);
});

check('flat series computes zero drawdown, zero volatility, zero APR', () => {
  const r = computeVaultMetrics(daily(Array.from({ length: 20 }, () => 100)));
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.maxDrawdownBps, 0);
  assert.strictEqual(r.volatility, 0);
  assert.strictEqual(r.totalReturn, 0);
  assert.strictEqual(windowOf(r, 7).apr, 0);
});

check('empty input fails closed with named blockers', () => {
  const r = computeVaultMetrics({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('series-present'));
  assert.ok(r.blockers.length >= 4);
});

check('non-array series fails closed', () => {
  const r = computeVaultMetrics({ series: 'not-a-series' });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('series-present'));
});

check('result never claims execution', () => {
  const r = computeVaultMetrics(daily(alternating(11)));
  assert.ok(/read-only/.test(r.execution));
  assert.strictEqual(r.label, 'SIM');
});

console.log(passed + ' passed, 0 failed');
