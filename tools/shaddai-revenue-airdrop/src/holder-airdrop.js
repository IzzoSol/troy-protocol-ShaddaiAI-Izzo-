// Holder-airdrop planner (paper-only). Original Shaddai code.
//
// Takes a holder snapshot — { address, balanceUnits, eligible, excluded? }
// per holder — plus a stated pool in integer minor units, and produces a
// deterministic paper distribution plan:
//   * holders flagged excluded, not eligible, or below the minimum balance
//     receive nothing and are listed with a reason;
//   * every eligible holder receives the floor grant first;
//   * the remainder is shared in proportion to balance (equal weights when
//     eligible balances sum to zero), capped per holder by water-filling,
//     with rounding dust assigned by the largest-remainder rule;
//   * a Merkle-style root placeholder (see merkle-placeholder.js) commits
//     to the positive allocations for planning comparison only.
//
// The planner refuses (fail-closed) on a stale or future-dated snapshot,
// duplicate addresses (case-insensitive), floor breaches, cap breaches,
// malformed holders, and unknown fields. Time is supplied by the caller
// (nowIso / maxAgeMs) so plans are reproducible; the planner never reads
// the wall clock. No tokens move, nothing is signed, and a plan creates
// no entitlement for anyone.

import {
  refuse,
  requireObject,
  rejectUnknownKeys,
  requireSafeInt,
  optionalSafeInt,
  requireNonEmptyString,
  requireBoolean,
  optionalBoolean,
  requireIsoTimeMs,
  compareStrings,
} from "./validate.js";
import { allocateCapped } from "./allocate.js";
import { merkleRootPlaceholder } from "./merkle-placeholder.js";

const INPUT_KEYS = [
  "snapshotId",
  "takenAtIso",
  "nowIso",
  "maxAgeMs",
  "poolUnits",
  "holders",
  "perHolderCapUnits",
  "floorUnits",
  "minBalanceUnits",
];
const HOLDER_KEYS = ["address", "balanceUnits", "eligible", "excluded"];

function exclusionReason(holder, minBalanceUnits) {
  if (holder.excluded) return "EXCLUDED_FLAG";
  if (!holder.eligible) return "NOT_ELIGIBLE";
  if (holder.balanceUnits < minBalanceUnits) return "BELOW_MIN_BALANCE";
  return null;
}

export function planHolderAirdrop(input) {
  requireObject(input, "input");
  rejectUnknownKeys(input, INPUT_KEYS, "input");

  const snapshotId = requireNonEmptyString(input.snapshotId, "snapshotId", {
    maxLength: 128,
  });
  const takenAtMs = requireIsoTimeMs(input.takenAtIso, "takenAtIso");
  const nowMs = requireIsoTimeMs(input.nowIso, "nowIso");
  const maxAgeMs = requireSafeInt(input.maxAgeMs, "maxAgeMs", { min: 1 });

  const ageMs = nowMs - takenAtMs;
  if (ageMs < 0) {
    refuse(
      "FUTURE_SNAPSHOT",
      `snapshot ${snapshotId} is dated ${-ageMs}ms after nowIso`,
    );
  }
  if (ageMs > maxAgeMs) {
    refuse(
      "STALE_SNAPSHOT",
      `snapshot ${snapshotId} age ${ageMs}ms exceeds maxAgeMs ${maxAgeMs}`,
    );
  }

  const poolUnits = requireSafeInt(input.poolUnits, "poolUnits", { min: 1 });
  const floorUnits = optionalSafeInt(input.floorUnits, "floorUnits", 0, { min: 0 });
  const minBalanceUnits = optionalSafeInt(input.minBalanceUnits, "minBalanceUnits", 0, {
    min: 0,
  });
  const perHolderCapUnits =
    input.perHolderCapUnits === undefined
      ? null
      : requireSafeInt(input.perHolderCapUnits, "perHolderCapUnits", { min: 0 });

  if (perHolderCapUnits !== null && perHolderCapUnits < floorUnits) {
    refuse(
      "CAP_BELOW_FLOOR",
      `perHolderCapUnits ${perHolderCapUnits} is below floorUnits ${floorUnits}`,
    );
  }

  if (!Array.isArray(input.holders) || input.holders.length === 0) {
    refuse("INVALID_HOLDERS", "holders must be a non-empty array");
  }

  const seenAddresses = new Set();
  const holders = input.holders.map((raw, index) => {
    const label = `holders[${index}]`;
    requireObject(raw, label);
    rejectUnknownKeys(raw, HOLDER_KEYS, label);

    const address = requireNonEmptyString(raw.address, `${label}.address`, {
      maxLength: 256,
    });
    if (/\s/.test(address)) {
      refuse("INVALID_ADDRESS", `${label}.address must not contain whitespace`);
    }
    const dedupeKey = address.toLowerCase();
    if (seenAddresses.has(dedupeKey)) {
      refuse("DUPLICATE_ADDRESS", `duplicate holder address "${address}"`);
    }
    seenAddresses.add(dedupeKey);

    const balanceUnits = requireSafeInt(raw.balanceUnits, `${label}.balanceUnits`, {
      min: 0,
    });
    const eligible = requireBoolean(raw.eligible, `${label}.eligible`);
    const excluded = optionalBoolean(raw.excluded, `${label}.excluded`, false);
    return { address, balanceUnits, eligible, excluded };
  });

  const eligibleHolders = [];
  const excludedHolders = [];
  for (const holder of holders) {
    const reason = exclusionReason(holder, minBalanceUnits);
    if (reason === null) eligibleHolders.push(holder);
    else excludedHolders.push({ address: holder.address, reason });
  }
  excludedHolders.sort((a, b) => compareStrings(a.address, b.address));

  if (eligibleHolders.length === 0) {
    refuse("NO_ELIGIBLE_HOLDERS", `snapshot ${snapshotId} has no eligible holders`);
  }

  const pool = BigInt(poolUnits);
  const eligibleCount = BigInt(eligibleHolders.length);
  if (eligibleCount * BigInt(floorUnits) > pool) {
    refuse(
      "FLOOR_BREACH",
      `${eligibleHolders.length} eligible holders at floor ${floorUnits} exceed pool ${poolUnits}`,
    );
  }
  if (
    perHolderCapUnits !== null &&
    eligibleCount * BigInt(perHolderCapUnits) < pool
  ) {
    refuse(
      "CAP_BREACH",
      `${eligibleHolders.length} eligible holders capped at ${perHolderCapUnits} cannot absorb pool ${poolUnits}`,
    );
  }

  let totalBalance = 0n;
  for (const holder of eligibleHolders) totalBalance += BigInt(holder.balanceUnits);
  const equalWeights = totalBalance === 0n;

  const entries = eligibleHolders.map((holder) => ({
    key: holder.address,
    weight: equalWeights ? 1n : BigInt(holder.balanceUnits),
    floor: BigInt(floorUnits),
    cap: perHolderCapUnits === null ? null : BigInt(perHolderCapUnits),
  }));
  // A zero-balance holder in proportional mode has weight 0 and would break
  // the allocator's positive-weight invariant. Such a holder can only arise
  // when minBalanceUnits is 0; give it the floor only by excluding it from
  // the proportional round. Handle by splitting: zero-weight holders keep
  // their floor, the rest share the remainder.
  const zeroWeight = entries.filter((e) => e.weight === 0n);
  let alloc;
  let dustRecipients;
  let cappedKeys;
  if (zeroWeight.length === 0) {
    ({ alloc, dustRecipients, cappedKeys } = allocateCapped(entries, pool));
  } else {
    const floorOnly = new Map(zeroWeight.map((e) => [e.key, e.floor]));
    const restPool = pool - zeroWeight.reduce((sum, e) => sum + e.floor, 0n);
    const rest = entries.filter((e) => e.weight > 0n);
    if (rest.length === 0) {
      // All weights zero cannot happen here (equalWeights covers total 0),
      // but fail closed rather than guess.
      refuse("INVALID_WEIGHT", "no eligible holder has a positive balance");
    }
    if (
      perHolderCapUnits !== null &&
      BigInt(rest.length) * BigInt(perHolderCapUnits) +
        zeroWeight.reduce((sum, e) => sum + e.floor, 0n) <
        pool
    ) {
      refuse("CAP_BREACH", "caps plus zero-balance floors cannot absorb the pool");
    }
    const sub = allocateCapped(rest, restPool);
    alloc = new Map([...floorOnly, ...sub.alloc]);
    dustRecipients = sub.dustRecipients;
    cappedKeys = sub.cappedKeys;
  }

  const allocations = eligibleHolders
    .map((holder) => ({
      address: holder.address,
      balanceUnits: holder.balanceUnits,
      allocationUnits: Number(alloc.get(holder.address)),
      capped: cappedKeys.has(holder.address),
    }))
    .sort((a, b) => compareStrings(a.address, b.address));

  const totalAllocated = allocations.reduce((sum, a) => sum + a.allocationUnits, 0);
  if (totalAllocated !== poolUnits) {
    refuse(
      "ALLOCATION_MISMATCH",
      `allocated ${totalAllocated} but pool is ${poolUnits}`,
    );
  }

  const positiveAllocations = allocations.filter((a) => a.allocationUnits > 0);
  const merkle = merkleRootPlaceholder(
    positiveAllocations.map((a) => ({
      address: a.address,
      allocationUnits: a.allocationUnits,
    })),
  );

  return {
    status: "PAPER_ONLY",
    kind: "HOLDER_AIRDROP_PLAN",
    entitlementClaim: "NONE",
    transfers: "NONE",
    snapshotId,
    snapshotAgeMs: ageMs,
    poolUnits,
    holderCount: holders.length,
    eligibleCount: eligibleHolders.length,
    excludedCount: excludedHolders.length,
    excludedHolders,
    floorUnits,
    perHolderCapUnits,
    minBalanceUnits,
    weighting: equalWeights ? "EQUAL_ZERO_BALANCE" : "PROPORTIONAL_TO_BALANCE",
    allocations,
    zeroAllocationCount: allocations.length - positiveAllocations.length,
    totalAllocated,
    residualDustUnits: poolUnits - totalAllocated,
    dustUnitsDistributed: dustRecipients.length,
    dustRecipients,
    merklePlaceholder: merkle,
    method: "FLOORS_FIRST_CAPPED_PROPORTIONAL_LARGEST_REMAINDER_V1",
  };
}
