// Elixir points accrual planner (paper-only). Original Shaddai code.
//
// Remake of the proven points-hook pattern (catalog candidate 6): activity
// events inside a stated epoch window accrue non-transferable points per
// address. Points are points only — this planner never states or implies
// token value, moves nothing, signs nothing, and creates no entitlement.
//
// Points arithmetic (all BigInt, floors at each step):
//   rawPoints      = floor(units * pointsPerUnit / unitDivisor)
//   adjustedPoints = floor(rawPoints * poolMultiplierBps / 10000)
// Per-(address, eventType) caps and the per-address epoch cap then pin
// accruals, with the pinned excess reported as cappedPoints. If the total
// accrued points exceed the epoch cap, the planner refuses (CAP_BREACH)
// instead of silently scaling anyone down.
//
// Anti-sybil handling is flag-driven and honest about its limits: callers
// supply sybil flag codes per address and/or per event, plus the list of
// flag codes that exclude. Excluded addresses/events accrue nothing and are
// listed with a reason; non-excluding flags are reported in
// flaggedAddresses and the points still accrue. This tooling does not
// detect sybils; it only applies a stated flag policy deterministically.
//
// Epoch discipline is fail-closed: the epoch must be closed
// (nowIso >= epochEndIso), not future-dated, and not stale
// (nowIso - epochEndIso <= maxEpochAgeMs). Events outside
// [epochStartIso, epochEndIso) are excluded and listed. Duplicate event
// ids, duplicate address-flag entries, unknown event types, and unknown
// pools (when a multiplier table is supplied) are refusals. Two addresses
// differing only by case are refused as ambiguous duplicates.

import {
  refuse,
  requireObject,
  rejectUnknownKeys,
  requireSafeInt,
  optionalSafeInt,
  requireNonEmptyString,
  requireIsoTimeMs,
  isoFromMs,
  requireAddress,
  requireFlagList,
  compareStrings,
} from "./validate.js";

const INPUT_KEYS = [
  "epochId",
  "epochStartIso",
  "epochEndIso",
  "nowIso",
  "maxEpochAgeMs",
  "eventWeights",
  "poolMultipliers",
  "perAddressCapPoints",
  "epochCapPoints",
  "minPointsThreshold",
  "excludeSybilFlags",
  "addressFlags",
  "events",
];
const WEIGHT_KEYS = ["eventType", "pointsPerUnit", "unitDivisor", "capPointsPerAddress"];
const POOL_KEYS = ["poolId", "multiplierBps"];
const ADDRESS_FLAG_KEYS = ["address", "sybilFlags"];
const EVENT_KEYS = [
  "eventId",
  "address",
  "eventType",
  "poolId",
  "units",
  "occurredAtIso",
  "sybilFlags",
];

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

function toSafeNumber(value, label) {
  if (value > MAX_SAFE) {
    refuse("POINTS_OVERFLOW", `${label} exceeds the safe integer range`);
  }
  return Number(value);
}

export function planPointsAccrual(input) {
  requireObject(input, "input");
  rejectUnknownKeys(input, INPUT_KEYS, "input");

  const epochId = requireNonEmptyString(input.epochId, "epochId", { maxLength: 128 });
  const epochStartMs = requireIsoTimeMs(input.epochStartIso, "epochStartIso");
  const epochEndMs = requireIsoTimeMs(input.epochEndIso, "epochEndIso");
  const nowMs = requireIsoTimeMs(input.nowIso, "nowIso");
  const maxEpochAgeMs = requireSafeInt(input.maxEpochAgeMs, "maxEpochAgeMs", { min: 1 });

  if (epochEndMs <= epochStartMs) {
    refuse("INVALID_EPOCH_WINDOW", `epoch ${epochId} must end after it starts`);
  }
  if (epochStartMs > nowMs) {
    refuse("FUTURE_EPOCH", `epoch ${epochId} starts after nowIso`);
  }
  if (nowMs < epochEndMs) {
    refuse("EPOCH_NOT_CLOSED", `epoch ${epochId} has not closed at nowIso`);
  }
  const epochAgeMs = nowMs - epochEndMs;
  if (epochAgeMs > maxEpochAgeMs) {
    refuse(
      "STALE_EPOCH",
      `epoch ${epochId} closed ${epochAgeMs}ms ago, exceeding maxEpochAgeMs ${maxEpochAgeMs}`,
    );
  }

  // Event weights.
  if (!Array.isArray(input.eventWeights) || input.eventWeights.length === 0) {
    refuse("INVALID_EVENT_WEIGHTS", "eventWeights must be a non-empty array");
  }
  const weights = new Map();
  for (const [index, raw] of input.eventWeights.entries()) {
    const label = `eventWeights[${index}]`;
    requireObject(raw, label);
    rejectUnknownKeys(raw, WEIGHT_KEYS, label);
    const eventType = requireNonEmptyString(raw.eventType, `${label}.eventType`, {
      maxLength: 64,
    });
    if (weights.has(eventType)) {
      refuse("DUPLICATE_EVENT_TYPE", `duplicate event type "${eventType}"`);
    }
    const pointsPerUnit = requireSafeInt(raw.pointsPerUnit, `${label}.pointsPerUnit`, {
      min: 1,
    });
    const unitDivisor = optionalSafeInt(raw.unitDivisor, `${label}.unitDivisor`, 1, {
      min: 1,
    });
    const capPointsPerAddress =
      raw.capPointsPerAddress === undefined
        ? null
        : requireSafeInt(raw.capPointsPerAddress, `${label}.capPointsPerAddress`, {
            min: 0,
          });
    weights.set(eventType, { pointsPerUnit, unitDivisor, capPointsPerAddress });
  }

  // Optional pool multiplier table. When supplied, every event pool must
  // appear in it; when omitted, every pool multiplies at 10000 bps (1x).
  let poolMultipliers = null;
  if (input.poolMultipliers !== undefined) {
    if (!Array.isArray(input.poolMultipliers) || input.poolMultipliers.length === 0) {
      refuse(
        "INVALID_POOL_MULTIPLIERS",
        "poolMultipliers must be a non-empty array when supplied",
      );
    }
    poolMultipliers = new Map();
    for (const [index, raw] of input.poolMultipliers.entries()) {
      const label = `poolMultipliers[${index}]`;
      requireObject(raw, label);
      rejectUnknownKeys(raw, POOL_KEYS, label);
      const poolId = requireNonEmptyString(raw.poolId, `${label}.poolId`, {
        maxLength: 128,
      });
      if (poolMultipliers.has(poolId)) {
        refuse("DUPLICATE_POOL", `duplicate pool "${poolId}"`);
      }
      const multiplierBps = requireSafeInt(raw.multiplierBps, `${label}.multiplierBps`, {
        min: 0,
      });
      poolMultipliers.set(poolId, multiplierBps);
    }
  }

  const perAddressCapPoints =
    input.perAddressCapPoints === undefined
      ? null
      : requireSafeInt(input.perAddressCapPoints, "perAddressCapPoints", { min: 0 });
  const epochCapPoints =
    input.epochCapPoints === undefined
      ? null
      : requireSafeInt(input.epochCapPoints, "epochCapPoints", { min: 0 });
  const minPointsThreshold = optionalSafeInt(
    input.minPointsThreshold,
    "minPointsThreshold",
    0,
    { min: 0 },
  );
  const excludeSybilFlags = new Set(requireFlagList(input.excludeSybilFlags, "excludeSybilFlags"));

  // Case-ambiguity guard shared by flags and events.
  const caseSeen = new Map();
  function registerAddress(address) {
    const lower = address.toLowerCase();
    const prior = caseSeen.get(lower);
    if (prior !== undefined && prior !== address) {
      refuse(
        "DUPLICATE_ADDRESS",
        `addresses "${prior}" and "${address}" differ only by case`,
      );
    }
    caseSeen.set(lower, address);
  }

  // Address-level sybil flags.
  const flagsByAddress = new Map();
  if (input.addressFlags !== undefined) {
    if (!Array.isArray(input.addressFlags)) {
      refuse("INVALID_ADDRESS_FLAGS", "addressFlags must be an array");
    }
    for (const [index, raw] of input.addressFlags.entries()) {
      const label = `addressFlags[${index}]`;
      requireObject(raw, label);
      rejectUnknownKeys(raw, ADDRESS_FLAG_KEYS, label);
      const address = requireAddress(raw.address, `${label}.address`);
      registerAddress(address);
      if (flagsByAddress.has(address)) {
        refuse("DUPLICATE_ADDRESS", `duplicate addressFlags entry for "${address}"`);
      }
      flagsByAddress.set(address, requireFlagList(raw.sybilFlags, `${label}.sybilFlags`));
    }
  }

  // Events.
  if (!Array.isArray(input.events) || input.events.length === 0) {
    refuse("INVALID_EVENTS", "events must be a non-empty array");
  }
  const seenEventIds = new Set();
  const events = input.events.map((raw, index) => {
    const label = `events[${index}]`;
    requireObject(raw, label);
    rejectUnknownKeys(raw, EVENT_KEYS, label);

    const eventId = requireNonEmptyString(raw.eventId, `${label}.eventId`, {
      maxLength: 128,
    });
    if (seenEventIds.has(eventId)) {
      refuse("DUPLICATE_EVENT", `duplicate event id "${eventId}"`);
    }
    seenEventIds.add(eventId);

    const address = requireAddress(raw.address, `${label}.address`);
    registerAddress(address);

    const eventType = requireNonEmptyString(raw.eventType, `${label}.eventType`, {
      maxLength: 64,
    });
    if (!weights.has(eventType)) {
      refuse("UNKNOWN_EVENT_TYPE", `${label}.eventType "${eventType}" has no weight`);
    }
    const poolId = requireNonEmptyString(raw.poolId, `${label}.poolId`, {
      maxLength: 128,
    });
    if (poolMultipliers !== null && !poolMultipliers.has(poolId)) {
      refuse("UNKNOWN_POOL", `${label}.poolId "${poolId}" is not in poolMultipliers`);
    }
    const units = requireSafeInt(raw.units, `${label}.units`, { min: 1 });
    const occurredAtMs = requireIsoTimeMs(raw.occurredAtIso, `${label}.occurredAtIso`);
    const sybilFlags = requireFlagList(raw.sybilFlags, `${label}.sybilFlags`);
    return { eventId, address, eventType, poolId, units, occurredAtMs, sybilFlags };
  });

  // Deterministic processing order: eventId ascending.
  const orderedEvents = [...events].sort((a, b) => compareStrings(a.eventId, b.eventId));

  const excludedEvents = [];
  const excludedAddressSet = new Set();
  const flaggedByAddress = new Map();
  const perAddress = new Map(); // address -> { raw, cappedByType, eventCount }
  const perTypePoints = new Map(); // `${address}\n${eventType}` -> BigInt counted so far
  let countedEventCount = 0;
  let zeroPointEventCount = 0;

  function noteFlags(address, flags) {
    const kept = flags.filter((f) => !excludeSybilFlags.has(f));
    if (kept.length === 0) return;
    const existing = flaggedByAddress.get(address) ?? new Set();
    for (const flag of kept) existing.add(flag);
    flaggedByAddress.set(address, existing);
  }

  for (const event of orderedEvents) {
    const addressFlags = flagsByAddress.get(event.address) ?? [];
    noteFlags(event.address, addressFlags);
    noteFlags(event.address, event.sybilFlags);

    let exclusion = null;
    if (addressFlags.some((f) => excludeSybilFlags.has(f))) {
      exclusion = "SYBIL_EXCLUDED_ADDRESS";
      excludedAddressSet.add(event.address);
    } else if (event.sybilFlags.some((f) => excludeSybilFlags.has(f))) {
      exclusion = "SYBIL_EXCLUDED_EVENT";
    } else if (event.occurredAtMs < epochStartMs || event.occurredAtMs >= epochEndMs) {
      exclusion = "OUTSIDE_EPOCH_WINDOW";
    }
    if (exclusion !== null) {
      excludedEvents.push({
        eventId: event.eventId,
        address: event.address,
        reason: exclusion,
      });
      continue;
    }

    const weight = weights.get(event.eventType);
    const multiplierBps = poolMultipliers === null ? 10000 : poolMultipliers.get(event.poolId);
    const rawPoints =
      (BigInt(event.units) * BigInt(weight.pointsPerUnit)) / BigInt(weight.unitDivisor);
    let adjusted = (rawPoints * BigInt(multiplierBps)) / 10000n;

    const typeKey = `${event.address}\n${event.eventType}`;
    const typeSoFar = perTypePoints.get(typeKey) ?? 0n;
    let cappedByType = 0n;
    if (weight.capPointsPerAddress !== null) {
      const cap = BigInt(weight.capPointsPerAddress);
      if (typeSoFar + adjusted > cap) {
        cappedByType = typeSoFar + adjusted - cap;
        adjusted = cap > typeSoFar ? cap - typeSoFar : 0n;
      }
    }
    perTypePoints.set(typeKey, typeSoFar + adjusted);

    const record = perAddress.get(event.address) ?? {
      rawBeforeCaps: 0n,
      cappedByType: 0n,
      pointsAfterTypeCaps: 0n,
      eventCount: 0,
    };
    record.rawBeforeCaps += (rawPoints * BigInt(multiplierBps)) / 10000n;
    record.cappedByType += cappedByType;
    record.pointsAfterTypeCaps += adjusted;
    record.eventCount += 1;
    perAddress.set(event.address, record);

    countedEventCount += 1;
    if (adjusted === 0n) zeroPointEventCount += 1;
  }

  // Per-address epoch cap, then the epoch cap (fail-closed, never scaled).
  const accruals = [];
  let totalAccrued = 0n;
  for (const [address, record] of perAddress.entries()) {
    let points = record.pointsAfterTypeCaps;
    let cappedByAddressCap = 0n;
    if (perAddressCapPoints !== null && points > BigInt(perAddressCapPoints)) {
      cappedByAddressCap = points - BigInt(perAddressCapPoints);
      points = BigInt(perAddressCapPoints);
    }
    totalAccrued += points;
    const cappedPoints = record.cappedByType + cappedByAddressCap;
    const pointsNumber = toSafeNumber(points, `points for ${address}`);
    let eligibleForDistribution = true;
    let exclusionReason = null;
    if (pointsNumber === 0) {
      eligibleForDistribution = false;
      exclusionReason = "ZERO_POINTS";
    } else if (pointsNumber < minPointsThreshold) {
      eligibleForDistribution = false;
      exclusionReason = "BELOW_MIN_POINTS";
    }
    accruals.push({
      address,
      points: pointsNumber,
      rawPointsBeforeCaps: toSafeNumber(record.rawBeforeCaps, `raw points for ${address}`),
      cappedPoints: toSafeNumber(cappedPoints, `capped points for ${address}`),
      capped: cappedPoints > 0n,
      eventCount: record.eventCount,
      eligibleForDistribution,
      exclusionReason,
    });
  }
  accruals.sort((a, b) => compareStrings(a.address, b.address));

  if (epochCapPoints !== null && totalAccrued > BigInt(epochCapPoints)) {
    refuse(
      "CAP_BREACH",
      `epoch ${epochId} accrued ${totalAccrued} points, exceeding epochCapPoints ${epochCapPoints}`,
    );
  }

  const eligible = accruals.filter((a) => a.eligibleForDistribution);
  const totalEligiblePoints = eligible.reduce((sum, a) => sum + a.points, 0);

  const excludedAddresses = [...excludedAddressSet]
    .sort(compareStrings)
    .map((address) => ({ address, reason: "SYBIL_EXCLUDED_ADDRESS" }));
  const flaggedAddresses = [...flaggedByAddress.entries()]
    .filter(([address]) => !excludedAddressSet.has(address))
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([address, flags]) => ({ address, flags: [...flags].sort(compareStrings) }));
  excludedEvents.sort((a, b) => compareStrings(a.eventId, b.eventId));

  return {
    status: "PAPER_ONLY",
    kind: "ELIXIR_POINTS_ACCRUAL_PLAN",
    tech: "Elixir",
    entitlementClaim: "NONE",
    transfers: "NONE",
    signing: "NONE",
    pointsValueClaim: "NONE_POINTS_ARE_NOT_TOKENS",
    epochId,
    epochStartIso: isoFromMs(epochStartMs),
    epochEndIso: isoFromMs(epochEndMs),
    epochDurationMs: epochEndMs - epochStartMs,
    epochAgeMs,
    eventCount: events.length,
    countedEventCount,
    zeroPointEventCount,
    excludedEventCount: excludedEvents.length,
    excludedEvents,
    addressCount: accruals.length,
    eligibleAddressCount: eligible.length,
    excludedAddressCount: excludedAddresses.length,
    excludedAddresses,
    flaggedAddresses,
    perAddressCapPoints,
    epochCapPoints,
    minPointsThreshold,
    accruals,
    totalAccruedPoints: toSafeNumber(totalAccrued, "total accrued points"),
    totalEligiblePoints,
    method: "EPOCH_WINDOW_WEIGHTED_CAPPED_ACCRUAL_V1",
  };
}
