'use strict';
// Shaddai revenue-share splitter for Troy/Elysium integrations.
//
// Original Shaddai code. Read-only and prepare-only: no keys, no
// signing, no execution. Given proven revenue from the platform
// sources (lane fees, builder fees, launch fees) and a split table
// across stakers, holders, liquidity, buyback, and treasury, it
// computes the exact allocation each bucket would receive. Splits
// must sum to 10000 bps, every revenue source must be proven, and
// no allocation may be negative; anything else fails closed as
// UNKNOWN and no allocation is invented. Arithmetic runs in integer
// micro-units with largest-remainder rounding, so the allocations
// always sum to the revenue total exactly.

const BUCKETS = ['stakers', 'holders', 'liquidity', 'buyback', 'treasury'];
const SOURCES = ['laneFees', 'builderFees', 'launchFees'];
const MICRO = 1e6;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function finding(name, pass, detail) {
  return { name, pass: !!pass, detail };
}

// Split an integer micro total across bps shares exactly: floor each
// share, then hand the leftover micros to the largest fractional
// remainders so the parts sum to the total to the micro.
function splitMicro(totalMicro, bpsList) {
  const raw = bpsList.map((bps) => totalMicro * bps / 10000);
  const parts = raw.map((v) => Math.floor(v));
  let leftover = totalMicro - parts.reduce((s, v) => s + v, 0);
  const order = raw
    .map((v, i) => ({ i, frac: v - Math.floor(v) }))
    .sort((x, y) => y.frac - x.frac || x.i - y.i);
  for (let k = 0; leftover > 0 && k < order.length; k += 1) {
    parts[order[k].i] += 1;
    leftover -= 1;
  }
  return parts;
}

function splitRevenueShare(args) {
  const a = args || {};
  const revenue = a.revenue || {};
  const splits = a.splits || {};
  const findings = [];

  let totalMicro = 0;
  let allSourcesProven = true;
  for (const source of SOURCES) {
    const entry = revenue[source] || {};
    const amountKnown = isFiniteNumber(entry.amountUsd) && entry.amountUsd >= 0;
    const proven = amountKnown && entry.proven === true;
    findings.push(finding(source + '-proven', proven,
      proven ? source + ' revenue $' + entry.amountUsd + ' proven.'
        : source + ' revenue unproven or unknown; fail closed.'));
    if (proven) totalMicro += Math.round(entry.amountUsd * MICRO);
    else allSourcesProven = false;
  }
  findings.push(finding('revenue-positive', allSourcesProven && totalMicro > 0,
    allSourcesProven && totalMicro > 0 ? 'Total proven revenue $' + totalMicro / MICRO + '.'
      : 'No positive proven revenue to split; fail closed.'));

  const bpsList = BUCKETS.map((bucket) => splits[bucket + 'Bps']);
  const splitsKnown = bpsList.every((bps) => Number.isInteger(bps) && bps >= 0 && bps <= 10000);
  findings.push(finding('splits-known', splitsKnown,
    splitsKnown ? 'All split shares are whole bps in range.'
      : 'Split shares unknown, fractional, or negative; fail closed.'));
  const splitsSum = splitsKnown ? bpsList.reduce((s, v) => s + v, 0) : null;
  findings.push(finding('splits-sum-10000', splitsSum === 10000,
    splitsSum === 10000 ? 'Split shares sum to 10000 bps.'
      : 'Split shares sum to ' + (splitsSum === null ? 'an unknown total' : splitsSum + ' bps') + ', not 10000; fail closed.'));

  const computable = allSourcesProven && totalMicro > 0 && splitsSum === 10000;
  const partsMicro = computable ? splitMicro(totalMicro, bpsList) : null;
  const nonNegative = partsMicro !== null && partsMicro.every((v) => v >= 0);
  findings.push(finding('allocations-non-negative', nonNegative,
    nonNegative ? 'Every allocation is zero or positive.'
      : 'An allocation would be negative or cannot be computed; fail closed.'));
  const sumExact = partsMicro !== null
    && partsMicro.reduce((s, v) => s + v, 0) === totalMicro;
  findings.push(finding('allocations-sum-exact', sumExact,
    sumExact ? 'Allocations sum to the revenue total exactly.'
      : 'Allocations do not sum to the revenue total; fail closed.'));

  const blockers = findings.filter((f) => !f.pass);
  const ready = blockers.length === 0;
  const allocationsUsd = {};
  BUCKETS.forEach((bucket, i) => {
    allocationsUsd[bucket] = ready ? partsMicro[i] / MICRO : null;
  });
  return {
    ok: ready,
    status: ready ? 'revenue-share-prepared' : 'unknown',
    label: 'SIM',
    execution: 'none — prepare-only split; distribution stays with the platform operator',
    totalRevenueUsd: ready ? totalMicro / MICRO : null,
    allocationsUsd,
    findings,
    blockers: blockers.map((f) => f.name),
  };
}

module.exports = { splitRevenueShare, splitMicro, BUCKETS, SOURCES };
