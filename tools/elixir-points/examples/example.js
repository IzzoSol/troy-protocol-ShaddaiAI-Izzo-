// Runnable example. Paper-only: prints plans, moves nothing, signs nothing.
// Run: node examples/example.js

import { planElixirPointsDistribution, verifyPaperProof } from "../src/index.js";

const { accrualPlan, distributionPlan } = planElixirPointsDistribution({
  accrual: {
    epochId: "example-epoch-001",
    epochStartIso: "2026-12-01T00:00:00.000Z",
    epochEndIso: "2026-12-08T00:00:00.000Z",
    nowIso: "2026-12-08T12:00:00.000Z",
    maxEpochAgeMs: 604800000,
    eventWeights: [
      { eventType: "swap", pointsPerUnit: 2 },
      { eventType: "liquidity_add", pointsPerUnit: 5, capPointsPerAddress: 1000 },
    ],
    poolMultipliers: [
      { poolId: "pool-main", multiplierBps: 10000 },
      { poolId: "pool-boost", multiplierBps: 15000 },
    ],
    perAddressCapPoints: 2000,
    epochCapPoints: 10000,
    minPointsThreshold: 50,
    excludeSybilFlags: ["SHARED_DEVICE"],
    addressFlags: [{ address: "holder-delta", sybilFlags: ["SHARED_DEVICE"] }],
    events: [
      {
        eventId: "ev-1",
        address: "holder-alpha",
        eventType: "swap",
        poolId: "pool-main",
        units: 100,
        occurredAtIso: "2026-12-02T00:00:00.000Z",
      },
      {
        eventId: "ev-2",
        address: "holder-alpha",
        eventType: "liquidity_add",
        poolId: "pool-boost",
        units: 40,
        occurredAtIso: "2026-12-03T00:00:00.000Z",
      },
      {
        eventId: "ev-3",
        address: "holder-beta",
        eventType: "swap",
        poolId: "pool-main",
        units: 50,
        occurredAtIso: "2026-12-04T00:00:00.000Z",
      },
      {
        eventId: "ev-4",
        address: "holder-gamma",
        eventType: "swap",
        poolId: "pool-main",
        units: 10,
        occurredAtIso: "2026-12-05T00:00:00.000Z",
      },
      {
        eventId: "ev-5",
        address: "holder-delta",
        eventType: "swap",
        poolId: "pool-main",
        units: 500,
        occurredAtIso: "2026-12-05T00:00:00.000Z",
      },
    ],
  },
  distribution: {
    poolUnits: 50000,
    claimStartIso: "2026-12-09T00:00:00.000Z",
    claimEndIso: "2026-12-23T00:00:00.000Z",
    nowIso: "2026-12-08T12:00:00.000Z",
    maxClaimDelayMs: 604800000,
    sweepDestinationLabel: "UNDECIDED_ISRAEL_DECISION",
    perAddressCapUnits: 40000,
  },
});

console.log("ELIXIR POINTS ACCRUAL PLAN (paper-only, points are not tokens)");
console.log(JSON.stringify(accrualPlan, null, 2));

console.log("\nELIXIR MERKLE DISTRIBUTION PLAN (paper-only, no entitlement)");
console.log(JSON.stringify(distributionPlan, null, 2));

const first = distributionPlan.allocations[0];
const proofOk = verifyPaperProof({
  epochId: distributionPlan.epochId,
  index: first.index,
  address: first.address,
  allocationUnits: first.allocationUnits,
  points: first.points,
  proof: first.proof,
  rootHex: distributionPlan.merkle.rootHex,
});
console.log(`\npaper proof verifies for ${first.address}: ${proofOk}`);
