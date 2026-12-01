'use strict';
// Tests for shaddai-feed-monitor.js — run: node tools/shaddai-feed-monitor.test.js
const assert = require('assert');
const { assessFeedHealth } = require('./shaddai-feed-monitor');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return { feed: { price: 69.135, ageSeconds: 4, referencePrice: 69.17, confidenceBps: 12 } };
}

check('fresh tight feed reads live with no alert', () => {
  const r = assessFeedHealth(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'feed-live');
  assert.strictEqual(r.alert, 'none');
});

check('age beyond the 30s heartbeat raises stale-feed', () => {
  const a = clean(); a.feed.ageSeconds = 45;
  const r = assessFeedHealth(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.alert, 'stale-feed');
  assert.ok(r.blockers.includes('heartbeat-live'));
});

check('age exactly at maxAge stays live', () => {
  const a = clean(); a.feed.ageSeconds = 30;
  assert.strictEqual(assessFeedHealth(a).ok, true);
});

check('deviation breach raises its alert', () => {
  const a = clean(); a.feed.price = 70;
  const r = assessFeedHealth(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.alert, 'deviation-breach');
});

check('wide confidence raises its alert', () => {
  const a = clean(); a.feed.confidenceBps = 250;
  const r = assessFeedHealth(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.alert, 'wide-confidence');
});

check('missing reference price fails closed', () => {
  const a = clean(); delete a.feed.referencePrice;
  const r = assessFeedHealth(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.deviationBps, null);
});

check('custom limits override defaults', () => {
  const a = clean(); a.feed.ageSeconds = 60; a.limits = { maxAgeSeconds: 120 };
  assert.strictEqual(assessFeedHealth(a).ok, true);
});

check('empty input fails closed as unknown', () => {
  const r = assessFeedHealth({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.alert, 'unknown');
  assert.ok(r.blockers.length >= 3);
});

console.log(passed + ' passed, 0 failed');
