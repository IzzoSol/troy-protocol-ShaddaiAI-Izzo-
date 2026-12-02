import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { planHolderAirdrop } from "../src/holder-airdrop.js";
import { merkleRootPlaceholder, paperLeafHash } from "../src/merkle-placeholder.js";

const BASE = {
  snapshotId: "snap-2026-12-01-a",
  takenAtIso: "2026-12-01T12:00:00.000Z",
  nowIso: "2026-12-01T12:30:00.000Z",
  maxAgeMs: 3600000,
};

function allocByAddress(plan) {
  return Object.fromEntries(plan.allocations.map((a) => [a.address, a.allocationUnits]));
}

test("allocates proportionally to balance and sums to the pool", () => {
  const plan = planHolderAirdrop({
    ...BASE,
    poolUnits: 1000,
    holders: [
      { address: "addr-a", balanceUnits: 300, eligible: true },
      { address: "addr-b", balanceUnits: 100, eligible: true },
    ],
  });
  assert.deepEqual(allocByAddress(plan), { "addr-a": 750, "addr-b": 250 });
  assert.equal(plan.totalAllocated, 1000);
  assert.equal(plan.residualDustUnits, 0);
  assert.equal(plan.status, "PAPER_ONLY");
  assert.equal(plan.entitlementClaim, "NONE");
  assert.equal(plan.transfers, "NONE");
});

test("excluded, ineligible, and below-minimum holders get nothing, with reasons", () => {
  const plan = planHolderAirdrop({
    ...BASE,
    poolUnits: 100,
    minBalanceUnits: 50,
    holders: [
      { address: "addr-a", balanceUnits: 100, eligible: true },
      { address: "addr-b", balanceUnits: 100, eligible: true, excluded: true },
      { address: "addr-c", balanceUnits: 100, eligible: false },
      { address: "addr-d", balanceUnits: 10, eligible: true },
    ],
  });
  assert.deepEqual(allocByAddress(plan), { "addr-a": 100 });
  assert.equal(plan.eligibleCount, 1);
  assert.equal(plan.excludedCount, 3);
  assert.deepEqual(plan.excludedHolders, [
    { address: "addr-b", reason: "EXCLUDED_FLAG" },
    { address: "addr-c", reason: "NOT_ELIGIBLE" },
    { address: "addr-d", reason: "BELOW_MIN_BALANCE" },
  ]);
});

test("per-holder cap pins the whale and redistributes to the rest", () => {
  const plan = planHolderAirdrop({
    ...BASE,
    poolUnits: 1000,
    perHolderCapUnits: 400,
    holders: [
      { address: "addr-a", balanceUnits: 900, eligible: true },
      { address: "addr-b", balanceUnits: 100, eligible: true },
      { address: "addr-c", balanceUnits: 100, eligible: true },
    ],
  });
  assert.deepEqual(allocByAddress(plan), {
    "addr-a": 400,
    "addr-b": 300,
    "addr-c": 300,
  });
  assert.equal(plan.allocations.find((a) => a.address === "addr-a").capped, true);
});

test("floor grant is paid to every eligible holder before proportional sharing", () => {
  const plan = planHolderAirdrop({
    ...BASE,
    poolUnits: 100,
    floorUnits: 10,
    holders: [
      { address: "addr-a", balanceUnits: 300, eligible: true },
      { address: "addr-b", balanceUnits: 100, eligible: true },
    ],
  });
  // floors 10+10, remainder 80 split 3:1 -> 60/20
  assert.deepEqual(allocByAddress(plan), { "addr-a": 70, "addr-b": 30 });
});

test("refuses a stale snapshot", () => {
  assert.throws(
    () =>
      planHolderAirdrop({
        ...BASE,
        nowIso: "2026-12-01T14:00:01.000Z",
        poolUnits: 100,
        holders: [{ address: "addr-a", balanceUnits: 1, eligible: true }],
      }),
    /STALE_SNAPSHOT/,
  );
});

test("refuses a future-dated snapshot", () => {
  assert.throws(
    () =>
      planHolderAirdrop({
        ...BASE,
        nowIso: "2026-12-01T11:00:00.000Z",
        poolUnits: 100,
        holders: [{ address: "addr-a", balanceUnits: 1, eligible: true }],
      }),
    /FUTURE_SNAPSHOT/,
  );
});

test("refuses duplicate addresses, case-insensitively", () => {
  assert.throws(
    () =>
      planHolderAirdrop({
        ...BASE,
        poolUnits: 100,
        holders: [
          { address: "Addr-A", balanceUnits: 1, eligible: true },
          { address: "addr-a", balanceUnits: 2, eligible: true },
        ],
      }),
    /DUPLICATE_ADDRESS/,
  );
});

test("refuses when the per-holder cap cannot absorb the pool", () => {
  assert.throws(
    () =>
      planHolderAirdrop({
        ...BASE,
        poolUnits: 1000,
        perHolderCapUnits: 100,
        holders: [
          { address: "addr-a", balanceUnits: 500, eligible: true },
          { address: "addr-b", balanceUnits: 500, eligible: true },
        ],
      }),
    /CAP_BREACH/,
  );
});

test("refuses when floors exceed the pool", () => {
  assert.throws(
    () =>
      planHolderAirdrop({
        ...BASE,
        poolUnits: 15,
        floorUnits: 10,
        holders: [
          { address: "addr-a", balanceUnits: 500, eligible: true },
          { address: "addr-b", balanceUnits: 500, eligible: true },
        ],
      }),
    /FLOOR_BREACH/,
  );
});

test("refuses when no holder is eligible", () => {
  assert.throws(
    () =>
      planHolderAirdrop({
        ...BASE,
        poolUnits: 100,
        holders: [{ address: "addr-a", balanceUnits: 500, eligible: false }],
      }),
    /NO_ELIGIBLE_HOLDERS/,
  );
});

test("refuses a holder with a fractional balance", () => {
  assert.throws(
    () =>
      planHolderAirdrop({
        ...BASE,
        poolUnits: 100,
        holders: [{ address: "addr-a", balanceUnits: 1.5, eligible: true }],
      }),
    /INVALID_INTEGER/,
  );
});

test("refuses a holder missing the eligible flag", () => {
  assert.throws(
    () =>
      planHolderAirdrop({
        ...BASE,
        poolUnits: 100,
        holders: [{ address: "addr-a", balanceUnits: 10 }],
      }),
    /INVALID_BOOLEAN/,
  );
});

test("plan and root are deterministic regardless of input holder order", () => {
  const holders = [
    { address: "addr-c", balanceUnits: 70, eligible: true },
    { address: "addr-a", balanceUnits: 130, eligible: true },
    { address: "addr-b", balanceUnits: 200, eligible: true },
  ];
  const first = planHolderAirdrop({ ...BASE, poolUnits: 999, holders });
  const second = planHolderAirdrop({
    ...BASE,
    poolUnits: 999,
    holders: [...holders].reverse(),
  });
  assert.deepEqual(first.allocations, second.allocations);
  assert.equal(first.merklePlaceholder.rootHex, second.merklePlaceholder.rootHex);
  assert.deepEqual(
    first.allocations.map((a) => a.address),
    ["addr-a", "addr-b", "addr-c"],
  );
});

test("merkle placeholder root is 64-hex, counts positive leaves, and tracks changes", () => {
  const plan = planHolderAirdrop({
    ...BASE,
    poolUnits: 1000,
    holders: [
      { address: "addr-a", balanceUnits: 300, eligible: true },
      { address: "addr-b", balanceUnits: 100, eligible: true },
    ],
  });
  assert.match(plan.merklePlaceholder.rootHex, /^[0-9a-f]{64}$/);
  assert.equal(plan.merklePlaceholder.leafCount, 2);
  assert.equal(plan.merklePlaceholder.usage, "PAPER_PLACEHOLDER_ONLY_NOT_FOR_ONCHAIN_USE");

  const changed = planHolderAirdrop({
    ...BASE,
    poolUnits: 1001,
    holders: [
      { address: "addr-a", balanceUnits: 300, eligible: true },
      { address: "addr-b", balanceUnits: 100, eligible: true },
    ],
  });
  assert.notEqual(changed.merklePlaceholder.rootHex, plan.merklePlaceholder.rootHex);
});

test("zero total eligible balance falls back to a deterministic equal split", () => {
  const plan = planHolderAirdrop({
    ...BASE,
    poolUnits: 10,
    holders: [
      { address: "addr-b", balanceUnits: 0, eligible: true },
      { address: "addr-a", balanceUnits: 0, eligible: true },
      { address: "addr-c", balanceUnits: 0, eligible: true },
    ],
  });
  assert.equal(plan.weighting, "EQUAL_ZERO_BALANCE");
  assert.deepEqual(allocByAddress(plan), {
    "addr-a": 4,
    "addr-b": 3,
    "addr-c": 3,
  });
});

test("merkle placeholder: single-leaf root equals the leaf hash", () => {
  const result = merkleRootPlaceholder([{ address: "addr-a", allocationUnits: 42 }]);
  assert.equal(result.rootHex, paperLeafHash("addr-a", 42));
  assert.equal(result.leafCount, 1);
  assert.equal(result.depth, 0);
});

test("merkle placeholder: two-leaf root matches the documented node formula", () => {
  const left = paperLeafHash("addr-a", 10);
  const right = paperLeafHash("addr-b", 20);
  const expected = createHash("sha256")
    .update(`shaddai-paper-node-v1:${left}:${right}`, "utf8")
    .digest("hex");
  const result = merkleRootPlaceholder([
    { address: "addr-b", allocationUnits: 20 },
    { address: "addr-a", allocationUnits: 10 },
  ]);
  assert.equal(result.rootHex, expected);
  assert.equal(result.leafCount, 2);
  assert.equal(result.depth, 1);
});

test("zero-balance eligible holder beside positive balances receives the floor only", () => {
  const plan = planHolderAirdrop({
    ...BASE,
    poolUnits: 100,
    floorUnits: 10,
    holders: [
      { address: "addr-a", balanceUnits: 100, eligible: true },
      { address: "addr-b", balanceUnits: 0, eligible: true },
    ],
  });
  assert.deepEqual(allocByAddress(plan), { "addr-a": 90, "addr-b": 10 });
  assert.equal(plan.weighting, "PROPORTIONAL_TO_BALANCE");
});

test("refuses when zero-balance holders make caps unable to absorb the pool", () => {
  assert.throws(
    () =>
      planHolderAirdrop({
        ...BASE,
        poolUnits: 100,
        perHolderCapUnits: 60,
        holders: [
          { address: "addr-a", balanceUnits: 100, eligible: true },
          { address: "addr-b", balanceUnits: 0, eligible: true },
        ],
      }),
    /CAP_BREACH/,
  );
});

test("airdrop rounding dust goes by largest remainder, ties by address", () => {
  const plan = planHolderAirdrop({
    ...BASE,
    poolUnits: 100,
    holders: [
      { address: "addr-c", balanceUnits: 1, eligible: true },
      { address: "addr-a", balanceUnits: 1, eligible: true },
      { address: "addr-b", balanceUnits: 1, eligible: true },
    ],
  });
  assert.deepEqual(allocByAddress(plan), {
    "addr-a": 34,
    "addr-b": 33,
    "addr-c": 33,
  });
  assert.deepEqual(plan.dustRecipients, ["addr-a"]);
  assert.equal(plan.residualDustUnits, 0);
});

test("snapshot exactly at maxAgeMs is accepted (staleness is strictly greater)", () => {
  const plan = planHolderAirdrop({
    ...BASE,
    nowIso: "2026-12-01T13:00:00.000Z",
    poolUnits: 10,
    holders: [{ address: "addr-a", balanceUnits: 1, eligible: true }],
  });
  assert.equal(plan.snapshotAgeMs, 3600000);
  assert.deepEqual(allocByAddress(plan), { "addr-a": 10 });
});

test("merkle placeholder: odd leaf is promoted unchanged to the next level", () => {
  const l1 = paperLeafHash("addr-a", 10);
  const l2 = paperLeafHash("addr-b", 20);
  const l3 = paperLeafHash("addr-c", 30);
  const node = (l, r) =>
    createHash("sha256").update(`shaddai-paper-node-v1:${l}:${r}`, "utf8").digest("hex");
  const expected = node(node(l1, l2), l3);
  const result = merkleRootPlaceholder([
    { address: "addr-c", allocationUnits: 30 },
    { address: "addr-a", allocationUnits: 10 },
    { address: "addr-b", allocationUnits: 20 },
  ]);
  assert.equal(result.rootHex, expected);
  assert.equal(result.leafCount, 3);
  assert.equal(result.depth, 2);
});
