import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planPointsAccrual } from "../src/points-accrual.js";
import {
  planMerkleDistribution,
  verifyPaperProof,
  paperLeafHash,
} from "../src/merkle-distribution.js";
import { planElixirPointsDistribution } from "../src/index.js";

function accrualPlan() {
  return planPointsAccrual({
    epochId: "epoch-2026-12-01",
    epochStartIso: "2026-12-01T00:00:00.000Z",
    epochEndIso: "2026-12-08T00:00:00.000Z",
    nowIso: "2026-12-08T12:00:00.000Z",
    maxEpochAgeMs: 604800000,
    eventWeights: [
      { eventType: "swap", pointsPerUnit: 2 },
      { eventType: "liquidity_add", pointsPerUnit: 5 },
    ],
    poolMultipliers: [
      { poolId: "pool-main", multiplierBps: 10000 },
      { poolId: "pool-boost", multiplierBps: 15000 },
    ],
    events: [
      {
        eventId: "e1",
        address: "addr-a",
        eventType: "swap",
        poolId: "pool-main",
        units: 100,
        occurredAtIso: "2026-12-02T00:00:00.000Z",
      },
      {
        eventId: "e2",
        address: "addr-a",
        eventType: "liquidity_add",
        poolId: "pool-boost",
        units: 40,
        occurredAtIso: "2026-12-03T00:00:00.000Z",
      },
      {
        eventId: "e3",
        address: "addr-b",
        eventType: "swap",
        poolId: "pool-main",
        units: 50,
        occurredAtIso: "2026-12-04T00:00:00.000Z",
      },
      {
        eventId: "e4",
        address: "addr-c",
        eventType: "swap",
        poolId: "pool-main",
        units: 50,
        occurredAtIso: "2026-12-05T00:00:00.000Z",
      },
    ],
  });
}

const DIST_BASE = {
  poolUnits: 700,
  claimStartIso: "2026-12-09T00:00:00.000Z",
  claimEndIso: "2026-12-23T00:00:00.000Z",
  nowIso: "2026-12-08T12:00:00.000Z",
  sweepDestinationLabel: "UNDECIDED_ISRAEL_DECISION",
};

function allocByAddress(plan) {
  return Object.fromEntries(plan.allocations.map((a) => [a.address, a.allocationUnits]));
}

test("allocates proportionally to points and sums to the pool", () => {
  const plan = planMerkleDistribution({ ...DIST_BASE, accrualPlan: accrualPlan() });
  // points: a=500, b=100, c=100 -> pool 700 splits 500/100/100
  assert.deepEqual(allocByAddress(plan), {
    "addr-a": 500,
    "addr-b": 100,
    "addr-c": 100,
  });
  assert.equal(plan.totalAllocated, 700);
  assert.equal(plan.residualDustUnits, 0);
  assert.equal(plan.status, "PAPER_ONLY");
  assert.equal(plan.entitlementClaim, "NONE");
  assert.equal(plan.transfers, "NONE");
  assert.equal(plan.claimsExecuted, "NONE");
  assert.deepEqual(
    plan.allocations.map((a) => a.index),
    [0, 1, 2],
  );
});

test("every paper proof verifies against the root", () => {
  const plan = planMerkleDistribution({ ...DIST_BASE, accrualPlan: accrualPlan() });
  assert.match(plan.merkle.rootHex, /^[0-9a-f]{64}$/);
  assert.equal(plan.merkle.leafCount, 3);
  assert.equal(plan.merkle.depth, 2);
  assert.equal(plan.merkle.usage, "PAPER_PLACEHOLDER_ONLY_NOT_FOR_ONCHAIN_USE");
  for (const allocation of plan.allocations) {
    const ok = verifyPaperProof({
      epochId: plan.epochId,
      index: allocation.index,
      address: allocation.address,
      allocationUnits: allocation.allocationUnits,
      points: allocation.points,
      proof: allocation.proof,
      rootHex: plan.merkle.rootHex,
    });
    assert.equal(ok, true, `proof for ${allocation.address}`);
  }
});

test("two-leaf root matches the documented node formula", () => {
  const plan = planMerkleDistribution({
    ...DIST_BASE,
    poolUnits: 600,
    accrualPlan: accrualPlan(),
    minPoints: 101,
  });
  // minPoints 101 leaves only addr-a (500)... use a two-address accrual instead
  assert.equal(plan.eligibleCount, 1);

  const two = planMerkleDistribution({
    ...DIST_BASE,
    poolUnits: 600,
    accrualPlan: {
      ...accrualPlan(),
      accruals: accrualPlan().accruals.filter((a) => a.address !== "addr-c"),
    },
  });
  const left = paperLeafHash({
    epochId: "epoch-2026-12-01",
    index: 0,
    address: "addr-a",
    allocationUnits: 500,
    points: 500,
  });
  const right = paperLeafHash({
    epochId: "epoch-2026-12-01",
    index: 1,
    address: "addr-b",
    allocationUnits: 100,
    points: 100,
  });
  const expected = createHash("sha256")
    .update(`elixir-paper-node-v1:${left}:${right}`, "utf8")
    .digest("hex");
  assert.equal(two.merkle.rootHex, expected);
  assert.equal(two.merkle.depth, 1);
});

test("single-leaf root equals the leaf hash with an empty proof", () => {
  const plan = planMerkleDistribution({
    ...DIST_BASE,
    poolUnits: 42,
    accrualPlan: accrualPlan(),
    minPoints: 101,
  });
  assert.equal(plan.merkle.leafCount, 1);
  assert.equal(plan.merkle.depth, 0);
  assert.equal(plan.merkle.rootHex, plan.allocations[0].proof.leafHex);
  assert.deepEqual(plan.allocations[0].proof.siblings, []);
  assert.equal(plan.allocations[0].allocationUnits, 42);
});

test("a tampered allocation fails proof verification", () => {
  const plan = planMerkleDistribution({ ...DIST_BASE, accrualPlan: accrualPlan() });
  const allocation = plan.allocations[0];
  const ok = verifyPaperProof({
    epochId: plan.epochId,
    index: allocation.index,
    address: allocation.address,
    allocationUnits: allocation.allocationUnits + 1,
    points: allocation.points,
    proof: allocation.proof,
    rootHex: plan.merkle.rootHex,
  });
  assert.equal(ok, false);
});

test("per-address cap pins the whale and redistributes", () => {
  const plan = planMerkleDistribution({
    ...DIST_BASE,
    perAddressCapUnits: 300,
    accrualPlan: accrualPlan(),
  });
  assert.deepEqual(allocByAddress(plan), {
    "addr-a": 300,
    "addr-b": 200,
    "addr-c": 200,
  });
  assert.equal(plan.allocations.find((a) => a.address === "addr-a").capped, true);
});

test("refuses when the per-address cap cannot absorb the pool", () => {
  assert.throws(
    () =>
      planMerkleDistribution({
        ...DIST_BASE,
        perAddressCapUnits: 100,
        accrualPlan: accrualPlan(),
      }),
    /CAP_BREACH/,
  );
});

test("refuses when floors exceed the pool", () => {
  assert.throws(
    () =>
      planMerkleDistribution({
        ...DIST_BASE,
        poolUnits: 29,
        floorUnits: 10,
        accrualPlan: accrualPlan(),
      }),
    /FLOOR_BREACH/,
  );
});

test("floor is paid before points-proportional sharing", () => {
  const plan = planMerkleDistribution({
    ...DIST_BASE,
    poolUnits: 100,
    floorUnits: 10,
    accrualPlan: {
      ...accrualPlan(),
      accruals: accrualPlan().accruals.filter((a) => a.address !== "addr-c"),
    },
  });
  // floors 10+10, remainder 80 split 5:1 -> 66.67/13.33 -> dust to addr-a
  assert.deepEqual(allocByAddress(plan), { "addr-a": 77, "addr-b": 23 });
});

test("refuses a claim window opening before the epoch closes", () => {
  assert.throws(
    () =>
      planMerkleDistribution({
        ...DIST_BASE,
        claimStartIso: "2026-12-07T00:00:00.000Z",
        accrualPlan: accrualPlan(),
      }),
    /CLAIM_BEFORE_EPOCH_CLOSE/,
  );
});

test("refuses an already-expired claim window", () => {
  assert.throws(
    () =>
      planMerkleDistribution({
        ...DIST_BASE,
        nowIso: "2026-12-23T00:00:00.000Z",
        accrualPlan: accrualPlan(),
      }),
    /CLAIM_WINDOW_EXPIRED/,
  );
});

test("refuses a claim window that ends before it opens", () => {
  assert.throws(
    () =>
      planMerkleDistribution({
        ...DIST_BASE,
        claimEndIso: "2026-12-09T00:00:00.000Z",
        accrualPlan: accrualPlan(),
      }),
    /INVALID_CLAIM_WINDOW/,
  );
});

test("refuses a stale epoch when the claim delay exceeds the bound", () => {
  assert.throws(
    () =>
      planMerkleDistribution({
        ...DIST_BASE,
        maxClaimDelayMs: 43200000,
        accrualPlan: accrualPlan(),
      }),
    /STALE_EPOCH/,
  );
});

test("window status is SCHEDULED before opening and OPEN inside it", () => {
  const scheduled = planMerkleDistribution({ ...DIST_BASE, accrualPlan: accrualPlan() });
  assert.equal(scheduled.claimWindow.status, "SCHEDULED");
  assert.equal(scheduled.allocations[0].claimStatus, "PAPER_SCHEDULED");
  assert.equal(scheduled.claimWindow.msUntilStart, 43200000);

  const open = planMerkleDistribution({
    ...DIST_BASE,
    nowIso: "2026-12-10T00:00:00.000Z",
    accrualPlan: accrualPlan(),
  });
  assert.equal(open.claimWindow.status, "OPEN");
  assert.equal(open.allocations[0].claimStatus, "PAPER_CLAIMABLE_IN_WINDOW");
  assert.equal(open.claimWindow.msUntilStart, 0);
});

test("expiry records the sweep label as a proposal, never executed", () => {
  const plan = planMerkleDistribution({ ...DIST_BASE, accrualPlan: accrualPlan() });
  assert.equal(plan.expiry.sweepDestinationLabel, "UNDECIDED_ISRAEL_DECISION");
  assert.equal(plan.expiry.sweepStatus, "PROPOSAL_NOT_EXECUTED");
  assert.equal(plan.expiry.expiresAtIso, "2026-12-23T00:00:00.000Z");
  assert.equal(plan.expiry.sweepUnitsPaper, 700);
});

test("refuses a missing sweep destination label", () => {
  const { sweepDestinationLabel, ...rest } = DIST_BASE;
  assert.throws(
    () => planMerkleDistribution({ ...rest, accrualPlan: accrualPlan() }),
    /INVALID_STRING/,
  );
});

test("refuses duplicate addresses inside the accrual plan", () => {
  const base = accrualPlan();
  const dup = {
    ...base,
    accruals: [...base.accruals, { ...base.accruals[0] }],
  };
  assert.throws(
    () => planMerkleDistribution({ ...DIST_BASE, accrualPlan: dup }),
    /DUPLICATE_ADDRESS/,
  );
});

test("refuses when no address is eligible", () => {
  assert.throws(
    () =>
      planMerkleDistribution({
        ...DIST_BASE,
        minPoints: 501,
        accrualPlan: accrualPlan(),
      }),
    /NO_ELIGIBLE_ADDRESSES/,
  );
});

test("refuses an accrual plan that is not a paper Elixir plan", () => {
  assert.throws(
    () =>
      planMerkleDistribution({
        ...DIST_BASE,
        accrualPlan: { status: "LIVE", kind: "OTHER", epochId: "x", epochEndIso: DIST_BASE.nowIso, accruals: [] },
      }),
    /INVALID_ACCRUAL_PLAN/,
  );
});

test("plan and root are deterministic regardless of accrual order", () => {
  const base = accrualPlan();
  const first = planMerkleDistribution({ ...DIST_BASE, accrualPlan: base });
  const shuffled = { ...base, accruals: [...base.accruals].reverse() };
  const second = planMerkleDistribution({ ...DIST_BASE, accrualPlan: shuffled });
  assert.deepEqual(first.allocations, second.allocations);
  assert.equal(first.merkle.rootHex, second.merkle.rootHex);
});

test("rounding dust goes by largest remainder, ties by address", () => {
  const base = accrualPlan();
  const equal = {
    ...base,
    accruals: base.accruals.map((a) => ({ ...a, points: 1 })),
  };
  const plan = planMerkleDistribution({ ...DIST_BASE, poolUnits: 100, accrualPlan: equal });
  assert.deepEqual(allocByAddress(plan), {
    "addr-a": 34,
    "addr-b": 33,
    "addr-c": 33,
  });
  assert.deepEqual(plan.dustRecipients, ["addr-a"]);
});

test("pipeline accrues then distributes with matching totals", () => {
  const { accrualPlan: accrued, distributionPlan } = planElixirPointsDistribution({
    accrual: {
      epochId: "epoch-2026-12-01",
      epochStartIso: "2026-12-01T00:00:00.000Z",
      epochEndIso: "2026-12-08T00:00:00.000Z",
      nowIso: "2026-12-08T12:00:00.000Z",
      maxEpochAgeMs: 604800000,
      eventWeights: [{ eventType: "swap", pointsPerUnit: 1 }],
      events: [
        {
          eventId: "e1",
          address: "addr-a",
          eventType: "swap",
          poolId: "pool-main",
          units: 30,
          occurredAtIso: "2026-12-02T00:00:00.000Z",
        },
        {
          eventId: "e2",
          address: "addr-b",
          eventType: "swap",
          poolId: "pool-main",
          units: 10,
          occurredAtIso: "2026-12-02T00:00:00.000Z",
        },
      ],
    },
    distribution: { ...DIST_BASE, poolUnits: 400 },
  });
  assert.equal(accrued.totalEligiblePoints, 40);
  assert.deepEqual(allocByAddress(distributionPlan), { "addr-a": 300, "addr-b": 100 });
  assert.equal(distributionPlan.totalAllocated, 400);
});
