'use strict';
// Shaddai paper-trading league scorer for Troy/Elysium integrations.
//
// Original Shaddai code. Internal scoring only: it ranks paper-desk
// results so operators can see which agents earned their simulated
// gains without deep drawdowns. It publishes nothing — the output
// carries no win-rate field and is labelled not for publication.
// The score penalizes gross PnL by the worst peak-to-trough
// drawdown, and agents with too few trades sit in an unproven tier
// instead of the ranked table. Missing or inconsistent inputs fail
// closed as UNKNOWN; a ranking is never invented from partial data.

const MIN_TRADES = 20; // below this sample an agent is unproven, not ranked
const DRAWDOWN_PENALTY = 1; // each $1 of max drawdown subtracts $1 of score

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isCount(value) {
  return Number.isInteger(value) && value >= 0;
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

// Returns a list of problem strings for one desk record; empty means valid.
function recordProblems(rec) {
  const problems = [];
  if (!rec || typeof rec !== 'object') return ['record is not an object'];
  if (typeof rec.agentId !== 'string' || rec.agentId.trim() === '') {
    problems.push('agentId missing');
  }
  if (!isCount(rec.trades)) problems.push('trades missing or not a non-negative integer');
  if (!isCount(rec.wins)) problems.push('wins missing or not a non-negative integer');
  if (isCount(rec.trades) && isCount(rec.wins) && rec.wins > rec.trades) {
    problems.push('wins exceeds trades');
  }
  if (!isFiniteNumber(rec.grossPnlUsd)) problems.push('grossPnlUsd missing or not finite');
  if (!isFiniteNumber(rec.maxDrawdownUsd) || rec.maxDrawdownUsd < 0) {
    problems.push('maxDrawdownUsd missing or negative');
  }
  if (!isFiniteNumber(rec.daysActive) || rec.daysActive < 0) {
    problems.push('daysActive missing or negative');
  }
  if (isCount(rec.trades) && rec.trades > 0 && rec.daysActive === 0) {
    problems.push('trades recorded with zero days active');
  }
  return problems;
}

function scorePaperLeague(args) {
  const a = args || {};
  const agents = Array.isArray(a.agents) ? a.agents : null;
  const findings = [];

  findings.push(finding('agents-known', agents !== null && agents.length > 0,
    agents !== null && agents.length > 0
      ? agents.length + ' paper-desk record(s) supplied.'
      : 'Paper-desk records missing or empty; fail closed.'));

  const seen = {};
  let recordsValid = agents !== null && agents.length > 0;
  if (agents !== null) {
    for (const rec of agents) {
      const id = rec && typeof rec.agentId === 'string' && rec.agentId.trim() !== ''
        ? rec.agentId : '(unnamed)';
      const problems = recordProblems(rec);
      if (id !== '(unnamed)' && seen[id]) problems.push('duplicate agentId');
      seen[id] = true;
      if (problems.length > 0) recordsValid = false;
      findings.push(finding('record-valid:' + id, problems.length === 0,
        problems.length === 0
          ? 'Record complete and consistent.'
          : 'Record rejected: ' + problems.join('; ') + '; fail closed.'));
    }
  }

  const blockers = findings.filter((f) => !f.pass);
  const scored = recordsValid && blockers.length === 0;

  let league = [];
  if (scored) {
    const rows = agents.map((rec) => ({
      agentId: rec.agentId,
      tier: rec.trades >= MIN_TRADES ? 'proven' : 'unproven',
      trades: rec.trades,
      grossPnlUsd: round6(rec.grossPnlUsd),
      maxDrawdownUsd: round6(rec.maxDrawdownUsd),
      daysActive: rec.daysActive,
      riskAdjustedScoreUsd: round6(rec.grossPnlUsd - DRAWDOWN_PENALTY * rec.maxDrawdownUsd),
    }));
    const proven = rows.filter((r) => r.tier === 'proven').sort((x, y) =>
      y.riskAdjustedScoreUsd - x.riskAdjustedScoreUsd
      || y.grossPnlUsd - x.grossPnlUsd
      || x.maxDrawdownUsd - y.maxDrawdownUsd
      || (x.agentId < y.agentId ? -1 : x.agentId > y.agentId ? 1 : 0));
    proven.forEach((row, i) => { row.rank = i + 1; });
    const unproven = rows.filter((r) => r.tier === 'unproven')
      .sort((x, y) => (x.agentId < y.agentId ? -1 : x.agentId > y.agentId ? 1 : 0));
    unproven.forEach((row) => { row.rank = null; });
    league = proven.concat(unproven).map((row) => ({
      rank: row.rank,
      agentId: row.agentId,
      tier: row.tier,
      trades: row.trades,
      grossPnlUsd: row.grossPnlUsd,
      maxDrawdownUsd: row.maxDrawdownUsd,
      daysActive: row.daysActive,
      riskAdjustedScoreUsd: row.riskAdjustedScoreUsd,
    }));
  }

  return {
    ok: scored,
    status: scored ? 'league-scored' : 'unknown',
    label: 'SIM',
    execution: 'none — internal paper-league scoring only; no keys, no signing, no execution',
    publication: 'not-for-publication — internal scoring only; rankings and rates stay internal',
    minTrades: MIN_TRADES,
    league,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { scorePaperLeague, MIN_TRADES, DRAWDOWN_PENALTY };
