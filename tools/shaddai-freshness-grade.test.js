'use strict';
const assert = require('node:assert');
const { assessFreshnessGrade } = require('./shaddai-freshness-grade');

let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok - ' + name); }

const NOW = '2026-12-01T20:00:00.000Z';
function freshReads() {
  return [
    { name: 'oracle', asOf: '2026-12-01T19:59:50.000Z', block: 14794725 },
    { name: 'twap', asOf: '2026-12-01T19:59:40.000Z', block: 14794720 },
    { name: 'lane-config', asOf: '2026-12-01T19:59:45.000Z', block: 14794722 },
  ];
}

check('all-fresh bundle grades A with a score', () => {
  const r = assessFreshnessGrade({ reads: freshReads(), now: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'freshness-graded');
  assert.strictEqual(r.overallGrade, 'A');
  assert.ok(r.score > 50);
  assert.strictEqual(r.oldestRequiredRead.name, 'twap');
});

check('one aging read drops the bundle to B', () => {
  const reads = freshReads();
  reads[1].asOf = '2026-12-01T19:59:10.000Z'; // 50s of a 60s limit
  const r = assessFreshnessGrade({ reads, now: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.overallGrade, 'B');
  assert.strictEqual(r.reads[1].grade, 'B');
});

check('one stale required read makes the bundle unknown with no score', () => {
  const reads = freshReads();
  reads[0].asOf = '2026-12-01T19:50:00.000Z';
  const r = assessFreshnessGrade({ reads, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.strictEqual(r.overallGrade, 'unknown');
  assert.strictEqual(r.score, null);
  assert.strictEqual(r.reads[0].blocker, 'stale');
});

check('missing timestamp fails closed', () => {
  const reads = freshReads(); delete reads[2].asOf;
  const r = assessFreshnessGrade({ reads, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reads[2].blocker, 'timestamp-missing');
});

check('future timestamp fails closed', () => {
  const reads = freshReads(); reads[0].asOf = '2026-12-01T20:05:00.000Z';
  const r = assessFreshnessGrade({ reads, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reads[0].blocker, 'timestamp-in-future');
});

check('missing block anchor fails closed by default', () => {
  const reads = freshReads(); delete reads[1].block;
  const r = assessFreshnessGrade({ reads, now: NOW });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reads[1].blocker, 'block-missing');
});

check('block requirement can be explicitly relaxed', () => {
  const reads = freshReads().map((r) => ({ name: r.name, asOf: r.asOf }));
  const r = assessFreshnessGrade({ reads, now: NOW, requireBlock: false });
  assert.strictEqual(r.ok, true);
});

check('per-read limits override the default', () => {
  const reads = [{ name: 'slow-feed', asOf: '2026-12-01T19:58:00.000Z', block: 1, maxAgeMs: 300000 }];
  const r = assessFreshnessGrade({ reads, now: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.overallGrade, 'A');
});

check('optional stale read is reported but cannot block', () => {
  const reads = freshReads().concat([
    { name: 'optional-indexer', asOf: '2026-12-01T19:00:00.000Z', block: 1, required: false },
  ]);
  const r = assessFreshnessGrade({ reads, now: NOW });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.reads[3].grade, 'unknown');
  assert.strictEqual(r.reads[3].blocker, 'stale');
});

check('optional reads cannot lift the grade', () => {
  const reads = [
    { name: 'aging', asOf: '2026-12-01T19:59:10.000Z', block: 1 },
    { name: 'optional-fresh', asOf: '2026-12-01T19:59:59.000Z', block: 2, required: false },
  ];
  const r = assessFreshnessGrade({ reads, now: NOW });
  assert.strictEqual(r.overallGrade, 'B');
});

check('bundle with no required reads proves nothing', () => {
  const r = assessFreshnessGrade({ reads: [{ name: 'opt', asOf: NOW, block: 1, required: false }], now: NOW });
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('required-reads-present'));
});

check('execution label stays none and label is SIM', () => {
  const r = assessFreshnessGrade({ reads: freshReads(), now: NOW });
  assert.ok(r.execution.startsWith('none'));
  assert.strictEqual(r.label, 'SIM');
});

check('empty input fails closed with named blockers', () => {
  const r = assessFreshnessGrade({});
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.length >= 2);
  assert.strictEqual(r.score, null);
});

check('invalid per-read age limit blocks instead of widening to the default', () => {
  const r = assessFreshnessGrade({ now: NOW, reads: [{ name: 'r', asOf: '2026-12-01T19:59:30.000Z', block: 1, maxAgeMs: 0 }] });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reads[0].blocker, 'max-age-invalid');
  assert.strictEqual(r.score, null);
});

check('unparseable evaluation time and invalid default limit fail closed', () => {
  const a = assessFreshnessGrade({ reads: freshReads(), now: 'garbage' });
  assert.strictEqual(a.ok, false);
  assert.ok(a.blockers.includes('now-known'));
  const b = assessFreshnessGrade({ reads: freshReads(), now: NOW, defaultMaxAgeMs: NaN });
  assert.strictEqual(b.ok, false);
  assert.ok(b.blockers.includes('default-age-limit-known'));
});

console.log('\n' + passed + ' passed, 0 failed');
