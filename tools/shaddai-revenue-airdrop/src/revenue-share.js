// Revenue-share planner (paper-only). Original Shaddai code.
//
// Allocates a stated revenue pool, expressed in integer minor units, across
// named buckets. Each bucket has a positive integer weight and may carry a
// floor (minimum units) and a cap (maximum units). Allocation is
// proportional to weight after floors, with caps enforced by water-filling
// and integer rounding dust assigned by the largest-remainder rule
// (see allocate.js). The plan always sums to the pool exactly, or the
// planner refuses. Nothing here moves money or creates an obligation.

import {
  refuse,
  requireObject,
  rejectUnknownKeys,
  requireSafeInt,
  optionalSafeInt,
  requireNonEmptyString,
  compareStrings,
} from "./validate.js";
import { allocateCapped } from "./allocate.js";

const INPUT_KEYS = ["poolUnits", "buckets"];
const BUCKET_KEYS = ["id", "weight", "capUnits", "floorUnits"];

export function planRevenueShare(input) {
  requireObject(input, "input");
  rejectUnknownKeys(input, INPUT_KEYS, "input");

  const poolUnits = requireSafeInt(input.poolUnits, "poolUnits", { min: 0 });

  if (!Array.isArray(input.buckets) || input.buckets.length === 0) {
    refuse("INVALID_BUCKETS", "buckets must be a non-empty array");
  }

  const seenIds = new Set();
  const buckets = input.buckets.map((raw, index) => {
    const label = `buckets[${index}]`;
    requireObject(raw, label);
    rejectUnknownKeys(raw, BUCKET_KEYS, label);

    const id = requireNonEmptyString(raw.id, `${label}.id`, { maxLength: 128 });
    if (seenIds.has(id)) {
      refuse("DUPLICATE_BUCKET", `duplicate bucket id "${id}"`);
    }
    seenIds.add(id);

    const weight = requireSafeInt(raw.weight, `${label}.weight`, { min: 1 });
    const floorUnits = optionalSafeInt(raw.floorUnits, `${label}.floorUnits`, 0, { min: 0 });
    const capUnits =
      raw.capUnits === undefined
        ? null
        : requireSafeInt(raw.capUnits, `${label}.capUnits`, { min: 0 });

    if (capUnits !== null && capUnits < floorUnits) {
      refuse(
        "CAP_BELOW_FLOOR",
        `bucket "${id}" cap ${capUnits} is below its floor ${floorUnits}`,
      );
    }
    return { id, weight, floorUnits, capUnits };
  });

  const pool = BigInt(poolUnits);
  let floorSum = 0n;
  let capSum = 0n;
  let hasUncapped = false;
  for (const bucket of buckets) {
    floorSum += BigInt(bucket.floorUnits);
    if (bucket.capUnits === null) hasUncapped = true;
    else capSum += BigInt(bucket.capUnits);
  }
  if (floorSum > pool) {
    refuse("FLOOR_BREACH", `bucket floors sum to ${floorSum}, above pool ${pool}`);
  }
  if (!hasUncapped && capSum < pool) {
    refuse("CAP_BREACH", `bucket caps sum to ${capSum}, below pool ${pool}`);
  }

  const entries = buckets.map((bucket) => ({
    key: bucket.id,
    weight: BigInt(bucket.weight),
    floor: BigInt(bucket.floorUnits),
    cap: bucket.capUnits === null ? null : BigInt(bucket.capUnits),
  }));
  const { alloc, dustRecipients, cappedKeys } = allocateCapped(entries, pool);

  const allocations = [...buckets]
    .sort((a, b) => compareStrings(a.id, b.id))
    .map((bucket) => ({
      id: bucket.id,
      units: Number(alloc.get(bucket.id)),
      weight: bucket.weight,
      floorUnits: bucket.floorUnits,
      capUnits: bucket.capUnits,
      capped: cappedKeys.has(bucket.id),
    }));

  const totalAllocated = allocations.reduce((sum, a) => sum + a.units, 0);

  return {
    status: "PAPER_ONLY",
    kind: "REVENUE_SHARE_PLAN",
    poolUnits,
    bucketCount: allocations.length,
    allocations,
    totalAllocated,
    residualDustUnits: poolUnits - totalAllocated,
    dustUnitsDistributed: dustRecipients.length,
    dustRecipients,
    method: "FLOORS_FIRST_CAPPED_PROPORTIONAL_LARGEST_REMAINDER_V1",
  };
}
