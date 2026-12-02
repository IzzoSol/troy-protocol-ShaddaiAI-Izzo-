'use strict';
// Shaddai holder-airdrop planner for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: no keys, no
// signing, no execution, no network calls. Eligibility is weighted by
// holding duration, not balance alone: score = balance x sqrt(days
// held), so a long-held modest balance can outrank a fresh large one
// without letting age dominate linearly. An anti-sybil floor (minimum
// hold days and minimum balance) screens dust and flash-funded
// wallets, allocation is proportional to score under a per-wallet cap,
// and the result is a deterministic, merkle-root-ready leaf list. A
// missing snapshot block, an empty or malformed holder set, or an
// infeasible cap fails closed as UNKNOWN; an allocation is never
// invented.

const crypto = require('node:crypto');

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6;
}

// Duration-weighted score: balance scaled by the square root of days
// held, so each extra day counts for less than the one before it.
function scoreFor(balance, daysHeld) {
  if (!isFiniteNumber(balance) || !isFiniteNumber(daysHeld) || balance < 0 || daysHeld < 0) {
    return null;
  }
  return balance * Math.sqrt(daysHeld);
}

// Deterministic leaf hash over the wallet and its fixed-precision
// allocation, ready to drop into a merkle tree.
function leafHash(address, allocation) {
  return crypto.createHash('sha256')
    .update(String(address) + '|' + Number(allocation).toFixed(6), 'utf8')
    .digest('hex');
}

// Pairwise merkle root over hex leaf hashes; an odd leaf is promoted
// unchanged to the next level. Order is the caller's order, so callers
// sort first for a stable root.
function merkleRoot(leaves) {
  if (!Array.isArray(leaves) || leaves.length === 0) return null;
  let level = leaves.slice();
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 >= level.length) {
        next.push(level[i]);
      } else {
        next.push(crypto.createHash('sha256')
          .update(Buffer.concat([Buffer.from(level[i], 'hex'), Buffer.from(level[i + 1], 'hex')]))
          .digest('hex'));
      }
    }
    level = next;
  }
  return level[0];
}

// Proportional allocation with a per-wallet cap: wallets that would
// exceed the cap are fixed at the cap and the remainder is
// redistributed among the rest, repeating until no one is over.
function allocateWithCap(eligible, totalAirdrop, capAmount) {
  const allocations = new Map();
  let active = eligible.slice();
  let remaining = totalAirdrop;
  while (active.length > 0) {
    const totalScore = active.reduce((sum, h) => sum + h.score, 0);
    if (!(totalScore > 0)) return null;
    const overCap = active.filter((h) => remaining * h.score / totalScore > capAmount);
    if (overCap.length === 0) {
      for (const h of active) allocations.set(h.address, remaining * h.score / totalScore);
      break;
    }
    for (const h of overCap) {
      allocations.set(h.address, capAmount);
      remaining -= capAmount;
    }
    const capped = new Set(overCap.map((h) => h.address));
    active = active.filter((h) => !capped.has(h.address));
    if (remaining < -1e-9) return null;
  }
  return allocations;
}

function assessHolderAirdrop(args) {
  const a = args || {};
  const policy = a.policy || {};
  const holders = a.holders;
  const findings = [];

  const snapshotKnown = Number.isInteger(a.snapshotBlock) && a.snapshotBlock > 0;
  findings.push(finding('snapshot-block-known', snapshotKnown,
    snapshotKnown ? 'Snapshot block ' + a.snapshotBlock + '.'
      : 'Snapshot block unknown; an airdrop without a pinned snapshot fails closed.'));

  const totalKnown = isFiniteNumber(a.totalAirdrop) && a.totalAirdrop > 0;
  findings.push(finding('total-airdrop-known', totalKnown,
    totalKnown ? 'Total airdrop ' + a.totalAirdrop + ' tokens.'
      : 'Total airdrop unknown; fail closed.'));

  const holdersKnown = Array.isArray(holders) && holders.length > 0;
  findings.push(finding('holder-set-nonempty', holdersKnown,
    holdersKnown ? holders.length + ' holder records supplied.'
      : 'Holder set is empty or missing; fail closed.'));

  const policyKnown = isFiniteNumber(policy.minHoldDays) && policy.minHoldDays >= 0
    && isFiniteNumber(policy.minBalance) && policy.minBalance >= 0
    && isFiniteNumber(policy.capBps) && policy.capBps > 0 && policy.capBps <= 10000;
  findings.push(finding('policy-known', policyKnown,
    policyKnown
      ? 'Floor: ' + policy.minHoldDays + ' days, balance ' + policy.minBalance + '; cap ' + policy.capBps + ' bps per wallet.'
      : 'Anti-sybil floor or per-wallet cap unknown or out of range; fail closed.'));

  let recordsValid = holdersKnown;
  const seen = new Set();
  if (holdersKnown) {
    for (const h of holders) {
      const ok = h && typeof h.address === 'string' && h.address.length > 0
        && isFiniteNumber(h.balance) && h.balance >= 0
        && isFiniteNumber(h.daysHeld) && h.daysHeld >= 0;
      if (!ok) { recordsValid = false; break; }
      const key = h.address.toLowerCase();
      if (seen.has(key)) { recordsValid = false; break; }
      seen.add(key);
    }
  }
  findings.push(finding('holder-records-valid', recordsValid,
    recordsValid ? 'Every holder record is well-formed with a unique address.'
      : 'A holder record is malformed or duplicated; fail closed.'));

  const eligible = [];
  let excludedCount = 0;
  if (recordsValid && policyKnown) {
    for (const h of holders) {
      const score = scoreFor(h.balance, h.daysHeld);
      if (h.daysHeld >= policy.minHoldDays && h.balance >= policy.minBalance && score > 0) {
        eligible.push({ address: h.address, balance: h.balance, daysHeld: h.daysHeld, score });
      } else {
        excludedCount += 1;
      }
    }
    eligible.sort((x, y) => (x.address < y.address ? -1 : x.address > y.address ? 1 : 0));
  }
  findings.push(finding('eligible-set-nonempty', eligible.length > 0,
    eligible.length > 0
      ? eligible.length + ' wallets pass the floor; ' + excludedCount + ' excluded.'
      : 'No wallet passes the anti-sybil floor; fail closed.'));

  const capAmount = totalKnown && policyKnown ? a.totalAirdrop * policy.capBps / 10000 : null;
  const capFeasible = capAmount !== null && eligible.length > 0
    && eligible.length * capAmount >= a.totalAirdrop - 1e-9;
  findings.push(finding('cap-feasible', capFeasible,
    capFeasible ? 'The per-wallet cap can absorb the full airdrop across eligible wallets.'
      : 'The per-wallet cap is too tight to place the full airdrop; fail closed rather than breach it.'));

  let allocations = null;
  let capRespected = false;
  if (capFeasible) {
    const raw = allocateWithCap(eligible, a.totalAirdrop, capAmount);
    if (raw !== null) {
      allocations = eligible.map((h) => ({
        address: h.address,
        balance: h.balance,
        daysHeld: h.daysHeld,
        score: round6(h.score),
        allocation: round6(raw.get(h.address)),
      }));
      const placed = allocations.reduce((sum, x) => sum + x.allocation, 0);
      const residual = round6(a.totalAirdrop - placed);
      if (residual !== 0 && allocations.length > 0) {
        let largest = allocations[0];
        for (const x of allocations) if (x.allocation > largest.allocation) largest = x;
        largest.allocation = round6(largest.allocation + residual);
      }
      capRespected = allocations.every((x) => x.allocation <= capAmount + 1e-6);
    }
  }
  findings.push(finding('cap-respected', capRespected,
    capRespected ? 'No wallet exceeds the per-wallet cap.'
      : 'Allocation would breach the per-wallet cap; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ready = blockers.length === 0 && allocations !== null;
  const leaves = ready ? allocations.map((x) => leafHash(x.address, x.allocation)) : null;
  return {
    ok: ready,
    status: ready ? 'holder-airdrop-prepared' : 'unknown',
    label: 'SIM',
    execution: 'none — prepare-only leaf list; no keys, no signing, no distribution',
    snapshotBlock: snapshotKnown ? a.snapshotBlock : null,
    eligibleCount: eligible.length,
    excludedCount,
    allocations: ready ? allocations : null,
    leaves,
    merkleRoot: ready ? merkleRoot(leaves) : null,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { assessHolderAirdrop, scoreFor, leafHash, merkleRoot };
