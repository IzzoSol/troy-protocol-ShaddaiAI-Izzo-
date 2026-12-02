// Capped proportional integer allocation with largest-remainder dust handling.
// Original Shaddai code. All arithmetic is BigInt so products never overflow.
//
// entries: [{ key, weight: BigInt > 0, floor: BigInt >= 0, cap: BigInt | null }]
// pool: BigInt >= 0
// Callers must pre-validate: sum(floors) <= pool, and either some cap is null
// or sum(caps) >= pool. This function still fails closed if allocation
// cannot complete exactly.
//
// Method:
//   1. Every entry receives its floor.
//   2. The remainder is shared in proportion to weight among entries that
//      still have cap headroom ("water-filling"): any entry whose
//      proportional share would exceed its headroom is pinned at its cap
//      and removed, then the remainder is re-shared among the rest.
//   3. Integer rounding uses the largest-remainder rule: each active entry
//      gets floor(share); the leftover units ("dust") go one each to the
//      entries with the largest fractional remainders, ties broken by key
//      ascending. The final total therefore equals the pool exactly and
//      residual dust is always 0.

import { refuse, compareStrings } from "./validate.js";

export function allocateCapped(entries, pool) {
  const alloc = new Map();
  let floorSum = 0n;
  for (const entry of entries) {
    alloc.set(entry.key, entry.floor);
    floorSum += entry.floor;
  }
  if (floorSum > pool) {
    refuse("FLOOR_BREACH", `sum of floors ${floorSum} exceeds pool ${pool}`);
  }

  let remaining = pool - floorSum;
  const byKey = new Map(entries.map((e) => [e.key, e]));
  let active = entries
    .filter((e) => e.cap === null || alloc.get(e.key) < e.cap)
    .map((e) => e.key)
    .sort(compareStrings);

  const dustRecipients = [];

  while (remaining > 0n) {
    if (active.length === 0) {
      refuse("CAP_BREACH", `caps leave ${remaining} units of the pool unallocatable`);
    }
    let totalWeight = 0n;
    for (const key of active) totalWeight += byKey.get(key).weight;
    if (totalWeight <= 0n) {
      refuse("INVALID_WEIGHT", "active entries have no positive weight");
    }

    // Entries whose proportional share strictly exceeds cap headroom.
    const overCap = [];
    for (const key of active) {
      const entry = byKey.get(key);
      if (entry.cap === null) continue;
      const headroom = entry.cap - alloc.get(key);
      if (remaining * entry.weight > headroom * totalWeight) {
        overCap.push(key);
      }
    }

    if (overCap.length > 0) {
      const pinned = new Set(overCap);
      for (const key of overCap) {
        const entry = byKey.get(key);
        const headroom = entry.cap - alloc.get(key);
        alloc.set(key, entry.cap);
        remaining -= headroom;
      }
      active = active.filter((key) => !pinned.has(key));
      continue;
    }

    // Largest-remainder split of the remaining units.
    const shares = [];
    let floorTotal = 0n;
    for (const key of active) {
      const entry = byKey.get(key);
      const product = remaining * entry.weight;
      const shareFloor = product / totalWeight;
      const remainder = product % totalWeight;
      shares.push({ key, shareFloor, remainder });
      floorTotal += shareFloor;
    }
    let leftover = remaining - floorTotal;
    const dustOrder = [...shares].sort((a, b) => {
      if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
      return compareStrings(a.key, b.key);
    });
    const dustSet = new Set();
    for (const item of dustOrder) {
      if (leftover <= 0n) break;
      dustSet.add(item.key);
      dustRecipients.push(item.key);
      leftover -= 1n;
    }
    for (const item of shares) {
      const extra = item.shareFloor + (dustSet.has(item.key) ? 1n : 0n);
      alloc.set(item.key, alloc.get(item.key) + extra);
    }
    remaining = 0n;
  }

  let total = 0n;
  for (const value of alloc.values()) total += value;
  if (total !== pool) {
    refuse("ALLOCATION_MISMATCH", `allocated ${total} but pool is ${pool}`);
  }

  const cappedKeys = new Set(
    entries.filter((e) => e.cap !== null && alloc.get(e.key) === e.cap).map((e) => e.key),
  );
  return { alloc, dustRecipients, cappedKeys };
}
