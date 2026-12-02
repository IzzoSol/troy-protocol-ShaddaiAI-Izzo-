'use strict';
// Tests for shaddai-paper-league.js — run: node tools/shaddai-paper-league.test.js
const assert = require('assert');
const { scorePaperLeague } = require('./shaddai-paper-league');

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log('ok - ' + name);
}

function clean() {
  return {
    agents: [
      { agentId: 'alpha', trades: 40, wins: 22, grossPnlUsd: 500, maxDrawdownUsd: 120, daysActive: 10 },
      { agentId: 'bravo', trades: 30, wins: 15, grossPnlUsd: 500, maxDrawdownUsd: 300, daysActive: 8 },
      { agentId: 'charlie', trades: 12, wins: 9, grossPnlUsd: 900, maxDrawdownUsd: 10, daysActive: 3 },
    ],
  };
}

check('clean league scores with exact risk-adjusted numbers', () => {
  const r = scorePaperLeague(clean());
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.status, 'league-scored');
  assert.strictEqual(r.league[0].agentId, 'alpha');
  assert.strictEqual(r.league[0].riskAdjustedScoreUsd, 380);
  assert.strictEqual(r.league[1].riskAdjustedScoreUsd, 200);
});

check('drawdown penalizes equal PnL into a lower rank', () => {
  const r = scorePaperLeague(clean());
  assert.strictEqual(r.league[0].rank, 1);
  assert.strictEqual(r.league[1].agentId, 'bravo');
  assert.strictEqual(r.league[1].rank, 2);
});

check('agent under 20 trades is unproven and unranked despite high score', () => {
  const r = scorePaperLeague(clean());
  const charlie = r.league.find((row) => row.agentId === 'charlie');
  assert.strictEqual(charlie.tier, 'unproven');
  assert.strictEqual(charlie.rank, null);
  assert.strictEqual(r.league[r.league.length - 1].agentId, 'charlie');
});

check('exactly 20 trades clears the minimum-sample gate', () => {
  const a = clean(); a.agents[2].trades = 20; a.agents[2].wins = 9;
  const r = scorePaperLeague(a);
  const charlie = r.league.find((row) => row.agentId === 'charlie');
  assert.strictEqual(charlie.tier, 'proven');
  assert.strictEqual(charlie.rank, 1);
});

check('output carries no win-rate or wins field anywhere', () => {
  const r = scorePaperLeague(clean());
  const text = JSON.stringify(r);
  assert.ok(!/winRate|win_rate|winPct/.test(text));
  for (const row of r.league) assert.ok(!('wins' in row));
});

check('output is explicitly labelled not for publication', () => {
  const r = scorePaperLeague(clean());
  assert.ok(/not-for-publication/.test(r.publication));
  assert.strictEqual(r.label, 'SIM');
});

check('missing grossPnlUsd fails closed with named blocker', () => {
  const a = clean(); delete a.agents[0].grossPnlUsd;
  const r = scorePaperLeague(a);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('record-valid:alpha'));
  assert.strictEqual(r.league.length, 0);
});

check('wins exceeding trades is rejected as inconsistent', () => {
  const a = clean(); a.agents[1].wins = 31;
  const r = scorePaperLeague(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('record-valid:bravo'));
});

check('negative drawdown fails closed', () => {
  const a = clean(); a.agents[0].maxDrawdownUsd = -5;
  assert.strictEqual(scorePaperLeague(a).ok, false);
});

check('duplicate agentId fails closed', () => {
  const a = clean(); a.agents[1].agentId = 'alpha';
  const r = scorePaperLeague(a);
  assert.strictEqual(r.ok, false);
  assert.ok(r.blockers.includes('record-valid:alpha'));
});

check('trades with zero days active is rejected', () => {
  const a = clean(); a.agents[0].daysActive = 0;
  assert.strictEqual(scorePaperLeague(a).ok, false);
});

check('negative PnL still scores, ranked below positive PnL', () => {
  const a = clean(); a.agents[1].grossPnlUsd = -50; a.agents[1].maxDrawdownUsd = 200;
  const r = scorePaperLeague(a);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.league[1].riskAdjustedScoreUsd, -250);
});

check('empty input fails closed with named blockers', () => {
  const r = scorePaperLeague({});
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.status, 'unknown');
  assert.ok(r.blockers.includes('agents-known'));
  assert.strictEqual(r.league.length, 0);
});

check('result never claims execution', () => {
  const r = scorePaperLeague(clean());
  assert.ok(/internal paper-league scoring only/.test(r.execution));
});

console.log(passed + ' passed, 0 failed');
