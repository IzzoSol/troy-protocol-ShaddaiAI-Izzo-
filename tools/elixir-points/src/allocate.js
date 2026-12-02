// Capped proportional integer allocation with largest-remainder dust
// handling. Original Shaddai code, carried over in method from the
// revenue-airdrop lane. All arithmetic is BigInt so products never overflow.
//
// entries: [{ key, weight: BigInt > 0, floor: BigInt >= 0, cap: BigInt | null }]
// pool: BigInt >= 0
// Callers pre-validate sum(floors) <= pool and cap absorbability; this
// function still fails closed if allocation cannot complete exactly.
//
// Method: floors first; the remainder is shared in proportion to weight
// among entries with cap headroom (water-filling pins over-cap entries at
// their cap and re-shares); integer rounding dust goes one unit each to
// the largest fractional remainders, ties broken by key ascending. The
// final total equals the pool exactly, so residual dust is always 0.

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
