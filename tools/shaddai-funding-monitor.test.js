'use strict';
// Tests for shaddai-funding-monitor.js — run: node tools/shaddai-funding-monitor.test.js
const assert = require('assert');
const { monitorFunding } = require('./shaddai-funding-monitor');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const HOUR = 3600000;

function feed(market, rate, ageMs) {
  return { market, fundingRateBpsPerHour: rate, timestampMs: NOW - ageMs };
}

function run(markets) {
  return monitorFunding({ markets, nowMs: NOW });
}

function marketOf(r, name) {
  return r.markets.find((m) => m.market === name);
}

check('fresh neutral rate grades with exact annualized carry', () => {
  const r = run([feed('BTC', 0.5, 600000)]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'funding-graded');
  const btc = marketOf(r, 'BTC');
  assert.strictEqual(btc.grade, 'neutral');
  assert.strictEqual(btc.annualizedCarryBps, 4383);
  assert.strictEqual(btc.annualizedCarryPct, 43.83);
  assert.strictEqual(btc.ageMs, 600000);
  assert.strictEqual(btc.stale, false);
});

check('rate exactly at 5 bps/hour grades crowded-long', () => {
  const r = run([feed('BTC', 5, 60000)]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(marketOf(r, 'BTC').grade, 'crowded-long');
  assert.strictEqual(marketOf(r, 'BTC').annualizedCarryPct, 438.3);
});

check('strongly negative rate grades crowded-short with negative carry', () => {
  const r = run([feed('ETH', -7.5, 60000)]);
  assert.strictEqual(marketOf(r, 'ETH').grade, 'crowded-short');
  assert.strictEqual(marketOf(r, 'ETH').annualizedCarryBps, -65745);
  assert.strictEqual(marketOf(r, 'ETH').annualizedCarryPct, -657.45);
});

check('rates exactly at 1 and -1 bps/hour grade elevated', () => {
  const r = run([feed('BTC', 1, 60000), feed('ETH', -1, 60000)]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(marketOf(r, 'BTC').grade, 'elevated-long');
  assert.strictEqual(marketOf(r, 'ETH').grade, 'elevated-short');
  assert.strictEqual(r.summary.elevatedLong, 1);
  assert.strictEqual(r.summary.elevatedShort, 1);
});

check('feed older than 1h fails closed as stale', () => {
  const r = run([feed('BTC', 6, HOUR + 1)]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('stale-feed:BTC'));
  const btc = marketOf(r, 'BTC');
  assert.strictEqual(btc.grade, 'unknown');
  assert.strictEqual(btc.annualizedCarryPct, null);
  assert.strictEqual(btc.stale, true);
});

check('feed exactly 1h old is still fresh', () => {
  const r = run([feed('BTC', 6, HOUR)]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(marketOf(r, 'BTC').grade, 'crowded-long');
});

check('missing funding rate fails closed', () => {
  const m = feed('BTC', 2, 60000); delete m.fundingRateBpsPerHour;
  const r = run([m]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('rate-known:BTC'));
  assert.strictEqual(marketOf(r, 'BTC').grade, 'unknown');
  assert.strictEqual(marketOf(r, 'BTC').fundingRateBpsPerHour, null);
});

check('missing timestamp fails closed', () => {
  const m = feed('BTC', 2, 60000); delete m.timestampMs;
  const r = run([m]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('timestamp-known:BTC'));
  assert.strictEqual(marketOf(r, 'BTC').grade, 'unknown');
});

check('future timestamp fails closed', () => {
  const r = run([{ market: 'BTC', fundingRateBpsPerHour: 2, timestampMs: NOW + 1000 }]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('timestamp-known:BTC'));
  assert.strictEqual(marketOf(r, 'BTC').grade, 'unknown');
});

check('missing reference time fails closed', () => {
  const r = monitorFunding({ markets: [feed('BTC', 2, 60000)] });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('now-known'));
  assert.strictEqual(marketOf(r, 'BTC').grade, 'unknown');
  assert.strictEqual(marketOf(r, 'BTC').ageMs, null);
  assert.strictEqual(marketOf(r, 'BTC').stale, null);
});

check('empty market list fails closed', () => {
  const r = run([]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('markets-present'));
  assert.strictEqual(r.summary.total, 0);
});

check('duplicate market feeds fail closed', () => {
  const r = run([feed('BTC', 2, 60000), feed('BTC', 3, 60000)]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('no-duplicate-markets'));
  assert.ok(r.markets.every((m) => m.grade === 'unknown'));
});

check('summary counts each grade across markets', () => {
  const r = run([
    feed('BTC', 6, 60000), feed('ETH', -6, 60000),
    feed('SOL', 2, 60000), feed('XRP', 0, 60000),
  ]);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.summary.total, 4);
  assert.strictEqual(r.summary.graded, 4);
  assert.strictEqual(r.summary.crowdedLong, 1);
  assert.strictEqual(r.summary.crowdedShort, 1);
  assert.strictEqual(r.summary.elevatedLong, 1);
  assert.strictEqual(r.summary.neutral, 1);
  assert.strictEqual(r.summary.unknown, 0);
});

check('a stale market does not poison a fresh market grade, overall still fails closed', () => {
  const r = run([feed('BTC', 0.5, 60000), feed('ETH', 6, HOUR + 60000)]);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(marketOf(r, 'BTC').grade, 'neutral');
  assert.strictEqual(marketOf(r, 'ETH').grade, 'unknown');
  assert.strictEqual(r.summary.graded, 1);
  assert.strictEqual(r.summary.unknown, 1);
});

check('NaN funding rate fails closed', () => {
  const r = run([feed('BTC', NaN, 60000)]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('rate-known:BTC'));
});

check('unnamed market fails closed', () => {
  const r = run([feed('', 2, 60000)]);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('markets-named'));
  assert.strictEqual(r.markets[0].market, null);
  assert.strictEqual(r.markets[0].grade, 'unknown');
});

check('result never claims execution', () => {
  const r = run([feed('BTC', 0.5, 60000)]);
  assert.ok(/read-only/.test(r.execution));
  assert.strictEqual(r.label, 'SIM');
});

console.log(passed + ' passed, 0 failed');
