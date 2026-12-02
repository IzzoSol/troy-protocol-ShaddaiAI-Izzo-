import { test } from "node:test";
import assert from "node:assert/strict";
import { planPointsAccrual } from "../src/points-accrual.js";

const BASE = {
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
};

const EVENTS = [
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
];

function pointsByAddress(plan) {
  return Object.fromEntries(plan.accruals.map((a) => [a.address, a.points]));
}

test("accrues weighted points with pool multipliers and exact totals", () => {
  const plan = planPointsAccrual({ ...BASE, events: EVENTS });
  // addr-a: swap 100*2=200; liquidity 40*5=200 raw *1.5=300 -> 500
  // addr-b: swap 50*2=100
  assert.deepEqual(pointsByAddress(plan), { "addr-a": 500, "addr-b": 100 });
  assert.equal(plan.totalAccruedPoints, 600);
  assert.equal(plan.totalEligiblePoints, 600);
  assert.equal(plan.countedEventCount, 3);
  assert.equal(plan.excludedEventCount, 0);
  assert.equal(plan.status, "PAPER_ONLY");
  assert.equal(plan.entitlementClaim, "NONE");
  assert.equal(plan.transfers, "NONE");
  assert.equal(plan.pointsValueClaim, "NONE_POINTS_ARE_NOT_TOKENS");
});

test("unit divisor floors before the pool multiplier applies", () => {
  const plan = planPointsAccrual({
    ...BASE,
    eventWeights: [{ eventType: "swap", pointsPerUnit: 1, unitDivisor: 2 }],
    events: [
      {
        eventId: "e1",
        address: "addr-a",
        eventType: "swap",
        poolId: "pool-boost",
        units: 5,
        occurredAtIso: "2026-12-02T00:00:00.000Z",
      },
    ],
  });
  // floor(5/2)=2 raw; floor(2*15000/10000)=3
  assert.deepEqual(pointsByAddress(plan), { "addr-a": 3 });
});

test("per-event-type cap pins accrual and reports capped points", () => {
  const plan = planPointsAccrual({
    ...BASE,
    eventWeights: [
      { eventType: "swap", pointsPerUnit: 2, capPointsPerAddress: 150 },
      { eventType: "liquidity_add", pointsPerUnit: 5 },
    ],
    events: EVENTS,
  });
  const a = plan.accruals.find((x) => x.address === "addr-a");
  assert.equal(a.points, 450); // swap pinned at 150 + liquidity 300
  assert.equal(a.rawPointsBeforeCaps, 500);
  assert.equal(a.cappedPoints, 50);
  assert.equal(a.capped, true);
});

test("per-address epoch cap pins the total", () => {
  const plan = planPointsAccrual({ ...BASE, perAddressCapPoints: 400, events: EVENTS });
  const a = plan.accruals.find((x) => x.address === "addr-a");
  assert.equal(a.points, 400);
  assert.equal(a.cappedPoints, 100);
  assert.equal(plan.totalAccruedPoints, 500);
});

test("refuses when accrued points breach the epoch cap", () => {
  assert.throws(
    () => planPointsAccrual({ ...BASE, epochCapPoints: 599, events: EVENTS }),
    /CAP_BREACH/,
  );
});

test("epoch exactly at the cap is accepted", () => {
  const plan = planPointsAccrual({ ...BASE, epochCapPoints: 600, events: EVENTS });
  assert.equal(plan.totalAccruedPoints, 600);
});

test("refuses a stale epoch", () => {
  assert.throws(
    () =>
      planPointsAccrual({
        ...BASE,
        nowIso: "2026-12-16T00:00:01.000Z",
        events: EVENTS,
      }),
    /STALE_EPOCH/,
  );
});

test("refuses an epoch that has not closed", () => {
  assert.throws(
    () =>
      planPointsAccrual({
        ...BASE,
        nowIso: "2026-12-07T00:00:00.000Z",
        events: EVENTS,
      }),
    /EPOCH_NOT_CLOSED/,
  );
});

test("refuses a future epoch", () => {
  assert.throws(
    () =>
      planPointsAccrual({
        ...BASE,
        nowIso: "2026-11-30T00:00:00.000Z",
        events: EVENTS,
      }),
    /FUTURE_EPOCH/,
  );
});

test("refuses an epoch window that ends before it starts", () => {
  assert.throws(
    () =>
      planPointsAccrual({
        ...BASE,
        epochEndIso: "2026-12-01T00:00:00.000Z",
        events: EVENTS,
      }),
    /INVALID_EPOCH_WINDOW/,
  );
});

test("refuses duplicate event ids", () => {
  assert.throws(
    () => planPointsAccrual({ ...BASE, events: [...EVENTS, { ...EVENTS[0] }] }),
    /DUPLICATE_EVENT/,
  );
});

test("refuses addresses differing only by case", () => {
  assert.throws(
    () =>
      planPointsAccrual({
        ...BASE,
        events: [
          EVENTS[0],
          { ...EVENTS[2], eventId: "e9", address: "ADDR-A" },
        ],
      }),
    /DUPLICATE_ADDRESS/,
  );
});

test("refuses duplicate address-flag entries", () => {
  assert.throws(
    () =>
      planPointsAccrual({
        ...BASE,
        addressFlags: [
          { address: "addr-a", sybilFlags: ["SHARED_DEVICE"] },
          { address: "addr-a", sybilFlags: ["BURST_PATTERN"] },
        ],
        events: EVENTS,
      }),
    /DUPLICATE_ADDRESS/,
  );
});

test("sybil-excluded address accrues nothing and is listed", () => {
  const plan = planPointsAccrual({
    ...BASE,
    excludeSybilFlags: ["SHARED_DEVICE"],
    addressFlags: [{ address: "addr-a", sybilFlags: ["SHARED_DEVICE"] }],
    events: EVENTS,
  });
  assert.deepEqual(pointsByAddress(plan), { "addr-b": 100 });
  assert.deepEqual(plan.excludedAddresses, [
    { address: "addr-a", reason: "SYBIL_EXCLUDED_ADDRESS" },
  ]);
  assert.equal(plan.excludedEventCount, 2);
  assert.deepEqual(
    plan.excludedEvents.map((e) => e.reason),
    ["SYBIL_EXCLUDED_ADDRESS", "SYBIL_EXCLUDED_ADDRESS"],
  );
});

test("sybil-excluded event flag excludes only that event", () => {
  const plan = planPointsAccrual({
    ...BASE,
    excludeSybilFlags: ["WASH_PATTERN"],
    events: [
      { ...EVENTS[0], sybilFlags: ["WASH_PATTERN"] },
      EVENTS[1],
      EVENTS[2],
    ],
  });
  assert.deepEqual(pointsByAddress(plan), { "addr-a": 300, "addr-b": 100 });
  assert.deepEqual(plan.excludedEvents, [
    { eventId: "e1", address: "addr-a", reason: "SYBIL_EXCLUDED_EVENT" },
  ]);
});

test("non-excluding flags are reported and points still accrue", () => {
  const plan = planPointsAccrual({
    ...BASE,
    excludeSybilFlags: ["SHARED_DEVICE"],
    addressFlags: [{ address: "addr-b", sybilFlags: ["BURST_PATTERN"] }],
    events: EVENTS,
  });
  assert.deepEqual(pointsByAddress(plan), { "addr-a": 500, "addr-b": 100 });
  assert.deepEqual(plan.flaggedAddresses, [
    { address: "addr-b", flags: ["BURST_PATTERN"] },
  ]);
});

test("events outside the epoch window are excluded and listed", () => {
  const plan = planPointsAccrual({
    ...BASE,
    events: [
      ...EVENTS,
      {
        eventId: "e0",
        address: "addr-b",
        eventType: "swap",
        poolId: "pool-main",
        units: 999,
        occurredAtIso: "2026-11-30T23:59:59.000Z",
      },
      {
        eventId: "e4",
        address: "addr-b",
        eventType: "swap",
        poolId: "pool-main",
        units: 999,
        occurredAtIso: "2026-12-08T00:00:00.000Z",
      },
    ],
  });
  assert.deepEqual(pointsByAddress(plan), { "addr-a": 500, "addr-b": 100 });
  assert.deepEqual(plan.excludedEvents, [
    { eventId: "e0", address: "addr-b", reason: "OUTSIDE_EPOCH_WINDOW" },
    { eventId: "e4", address: "addr-b", reason: "OUTSIDE_EPOCH_WINDOW" },
  ]);
});

test("refuses an event with an unknown event type", () => {
  assert.throws(
    () =>
      planPointsAccrual({
        ...BASE,
        events: [{ ...EVENTS[0], eventType: "bridge" }],
      }),
    /UNKNOWN_EVENT_TYPE/,
  );
});

test("refuses an event in an unknown pool when multipliers are supplied", () => {
  assert.throws(
    () =>
      planPointsAccrual({
        ...BASE,
        events: [{ ...EVENTS[0], poolId: "pool-elsewhere" }],
      }),
    /UNKNOWN_POOL/,
  );
});

test("minimum points threshold marks low accruals ineligible", () => {
  const plan = planPointsAccrual({ ...BASE, minPointsThreshold: 101, events: EVENTS });
  const b = plan.accruals.find((x) => x.address === "addr-b");
  assert.equal(b.eligibleForDistribution, false);
  assert.equal(b.exclusionReason, "BELOW_MIN_POINTS");
  assert.equal(plan.eligibleAddressCount, 1);
  assert.equal(plan.totalEligiblePoints, 500);
  assert.equal(plan.totalAccruedPoints, 600);
});

test("accrual is deterministic regardless of input event order", () => {
  const first = planPointsAccrual({ ...BASE, events: EVENTS });
  const second = planPointsAccrual({ ...BASE, events: [...EVENTS].reverse() });
  assert.deepEqual(first.accruals, second.accruals);
  assert.deepEqual(
    first.accruals.map((a) => a.address),
    ["addr-a", "addr-b"],
  );
});

test("refuses fractional units and unknown fields", () => {
  assert.throws(
    () => planPointsAccrual({ ...BASE, events: [{ ...EVENTS[0], units: 1.5 }] }),
    /INVALID_INTEGER/,
  );
  assert.throws(
    () => planPointsAccrual({ ...BASE, events: EVENTS, surprise: true }),
    /UNKNOWN_FIELD/,
  );
});
