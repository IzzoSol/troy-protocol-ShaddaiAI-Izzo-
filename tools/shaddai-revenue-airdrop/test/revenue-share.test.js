import { test } from "node:test";
import assert from "node:assert/strict";
import { planRevenueShare } from "../src/revenue-share.js";

function unitsById(plan) {
  return Object.fromEntries(plan.allocations.map((a) => [a.id, a.units]));
}

test("proportional split by weight sums to the pool exactly", () => {
  const plan = planRevenueShare({
    poolUnits: 100,
    buckets: [
      { id: "a", weight: 1 },
      { id: "b", weight: 1 },
      { id: "c", weight: 2 },
    ],
  });
  assert.deepEqual(unitsById(plan), { a: 25, b: 25, c: 50 });
  assert.equal(plan.totalAllocated, 100);
  assert.equal(plan.residualDustUnits, 0);
  assert.equal(plan.status, "PAPER_ONLY");
});

test("rounding dust goes by largest remainder, ties by bucket id", () => {
  const plan = planRevenueShare({
    poolUnits: 10,
    buckets: [
      { id: "c", weight: 1 },
      { id: "a", weight: 1 },
      { id: "b", weight: 1 },
    ],
  });
  assert.deepEqual(unitsById(plan), { a: 4, b: 3, c: 3 });
  assert.deepEqual(plan.dustRecipients, ["a"]);
  assert.equal(plan.dustUnitsDistributed, 1);
  assert.equal(plan.residualDustUnits, 0);
});

test("cap water-filling pins the capped bucket and re-shares the rest", () => {
  const plan = planRevenueShare({
    poolUnits: 100,
    buckets: [
      { id: "a", weight: 90, capUnits: 10 },
      { id: "b", weight: 10 },
    ],
  });
  assert.deepEqual(unitsById(plan), { a: 10, b: 90 });
  const a = plan.allocations.find((x) => x.id === "a");
  assert.equal(a.capped, true);
});

test("floors are paid first, remainder shared proportionally", () => {
  const plan = planRevenueShare({
    poolUnits: 100,
    buckets: [
      { id: "a", weight: 1, floorUnits: 30 },
      { id: "b", weight: 1 },
    ],
  });
  assert.deepEqual(unitsById(plan), { a: 65, b: 35 });
});

test("refuses when bucket caps cannot absorb the pool", () => {
  assert.throws(
    () =>
      planRevenueShare({
        poolUnits: 100,
        buckets: [
          { id: "a", weight: 1, capUnits: 10 },
          { id: "b", weight: 1, capUnits: 10 },
        ],
      }),
    /CAP_BREACH/,
  );
});

test("refuses when bucket floors exceed the pool", () => {
  assert.throws(
    () =>
      planRevenueShare({
        poolUnits: 100,
        buckets: [
          { id: "a", weight: 1, floorUnits: 60 },
          { id: "b", weight: 1, floorUnits: 60 },
        ],
      }),
    /FLOOR_BREACH/,
  );
});

test("refuses duplicate bucket ids", () => {
  assert.throws(
    () =>
      planRevenueShare({
        poolUnits: 10,
        buckets: [
          { id: "a", weight: 1 },
          { id: "a", weight: 2 },
        ],
      }),
    /DUPLICATE_BUCKET/,
  );
});

test("refuses zero weight", () => {
  assert.throws(
    () => planRevenueShare({ poolUnits: 10, buckets: [{ id: "a", weight: 0 }] }),
    /INTEGER_OUT_OF_RANGE/,
  );
});

test("refuses fractional weight", () => {
  assert.throws(
    () => planRevenueShare({ poolUnits: 10, buckets: [{ id: "a", weight: 1.5 }] }),
    /INVALID_INTEGER/,
  );
});

test("refuses negative pool", () => {
  assert.throws(
    () => planRevenueShare({ poolUnits: -5, buckets: [{ id: "a", weight: 1 }] }),
    /INTEGER_OUT_OF_RANGE/,
  );
});

test("refuses unknown fields (fail-closed)", () => {
  assert.throws(
    () =>
      planRevenueShare({
        poolUnits: 10,
        buckets: [{ id: "a", weight: 1, bonus: 3 }],
      }),
    /UNKNOWN_FIELD/,
  );
});

test("refuses cap below floor", () => {
  assert.throws(
    () =>
      planRevenueShare({
        poolUnits: 100,
        buckets: [{ id: "a", weight: 1, floorUnits: 50, capUnits: 40 }],
      }),
    /CAP_BELOW_FLOOR/,
  );
});

test("zero pool produces an all-zero plan with no dust", () => {
  const plan = planRevenueShare({
    poolUnits: 0,
    buckets: [
      { id: "a", weight: 3 },
      { id: "b", weight: 1 },
    ],
  });
  assert.deepEqual(unitsById(plan), { a: 0, b: 0 });
  assert.equal(plan.totalAllocated, 0);
  assert.equal(plan.residualDustUnits, 0);
});

test("plan is deterministic and allocations are sorted by bucket id", () => {
  const input = {
    poolUnits: 997,
    buckets: [
      { id: "zeta", weight: 7, capUnits: 500 },
      { id: "alpha", weight: 3 },
      { id: "mid", weight: 5, floorUnits: 40 },
    ],
  };
  const first = planRevenueShare(input);
  const second = planRevenueShare(input);
  assert.deepEqual(first, second);
  assert.deepEqual(
    first.allocations.map((a) => a.id),
    ["alpha", "mid", "zeta"],
  );
  assert.equal(first.totalAllocated, 997);
});

test("two caps pin in sequence and the uncapped bucket absorbs the rest", () => {
  const plan = planRevenueShare({
    poolUnits: 100,
    buckets: [
      { id: "a", weight: 50, capUnits: 10 },
      { id: "b", weight: 30, capUnits: 20 },
      { id: "c", weight: 20 },
    ],
  });
  assert.deepEqual(unitsById(plan), { a: 10, b: 20, c: 70 });
  assert.equal(plan.allocations.find((x) => x.id === "a").capped, true);
  assert.equal(plan.allocations.find((x) => x.id === "b").capped, true);
  assert.equal(plan.allocations.find((x) => x.id === "c").capped, false);
});
