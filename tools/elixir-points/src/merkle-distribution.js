// Elixir Merkle-style distribution planner (paper-only). Original Shaddai
// code.
//
// Remake of the proven Merkle-distributor pattern (catalog candidate 6):
// an eligibility list is committed to a single root, each allocation
// carries a stable index and a paper proof, and a claim window with an
// expiry rule bounds when claims would be possible. This planner only
// produces the paper plan. It moves no tokens, signs nothing, executes no
// claim, sweeps nothing, and creates no entitlement for anyone.
//
// Paper tree construction (original, SHA-256 from the Node standard
// library; not an on-chain root and must not gate any real claim):
//   leaf = sha256("elixir-paper-leaf-v1:<epochId>:<index>:<address>:<allocationUnits>:<points>")
//   node = sha256("elixir-paper-node-v1:<leftHex>:<rightHex>")
// Leaves are ordered by address ascending and indexed in that order.
// Adjacent nodes are paired level by level; an unpaired node is promoted
// unchanged. A proof is the sibling list from leaf to root, each step
// marked LEFT or RIGHT; verifyPaperProof recomputes the root from it.
//
// Claim-window discipline is fail-closed: the window must open at or
// after the epoch closes, must end after it opens, and must not already
// be expired at the caller-supplied nowIso. An optional maxClaimDelayMs
// refuses a window that opens too long after the epoch (stale epoch).
// At expiry, unclaimed units would sweep to the caller-stated
// sweepDestinationLabel; the destination is a label for a decision owned
// elsewhere, and the plan records sweepStatus PROPOSAL_NOT_EXECUTED.

import { createHash } from "node:crypto";
import {
  refuse,
  requireObject,
  rejectUnknownKeys,
  requireSafeInt,
  optionalSafeInt,
  requireNonEmptyString,
  requireBoolean,
  requireIsoTimeMs,
  isoFromMs,
  requireAddress,
  compareStrings,
} from "./validate.js";
import { allocateCapped } from "./allocate.js";

const INPUT_KEYS = [
  "accrualPlan",
  "poolUnits",
  "claimStartIso",
  "claimEndIso",
  "nowIso",
  "maxClaimDelayMs",
  "sweepDestinationLabel",
  "perAddressCapUnits",
  "floorUnits",
  "minPoints",
];
const ACCRUAL_KEYS = [
  "address",
  "points",
  "rawPointsBeforeCaps",
  "cappedPoints",
  "capped",
  "eventCount",
  "eligibleForDistribution",
  "exclusionReason",
];

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function paperLeafHash({ epochId, index, address, allocationUnits, points }) {
  return sha256Hex(
    `elixir-paper-leaf-v1:${epochId}:${index}:${address}:${allocationUnits}:${points}`,
  );
}

function paperNodeHash(leftHex, rightHex) {
  return sha256Hex(`elixir-paper-node-v1:${leftHex}:${rightHex}`);
}

// Builds levels bottom-up and returns root, depth, and a proof per leaf.
function buildPaperTree(leafHashes) {
  const levels = [leafHashes];
  let level = leafHashes;
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) next.push(paperNodeHash(level[i], level[i + 1]));
      else next.push(level[i]); // promote unpaired node unchanged
    }
    levels.push(next);
    level = next;
  }
  const proofs = leafHashes.map((leafHex, leafIndex) => {
    const siblings = [];
    let index = leafIndex;
    for (let depth = 0; depth < levels.length - 1; depth += 1) {
      const current = levels[depth];
      if (index % 2 === 1) {
        siblings.push({ position: "LEFT", hashHex: current[index - 1] });
      } else if (index + 1 < current.length) {
        siblings.push({ position: "RIGHT", hashHex: current[index + 1] });
      }
      // An unpaired promoted node contributes no sibling at this level.
      index = Math.floor(index / 2);
    }
    return { leafHex, siblings };
  });
  return { rootHex: level[0], depth: levels.length - 1, proofs };
}

const HEX64 = /^[0-9a-f]{64}$/;

// Recomputes the root from a paper proof. Returns false on any mismatch;
// refuses only on malformed input shapes.
export function verifyPaperProof(input) {
  requireObject(input, "input");
  rejectUnknownKeys(
    input,
    ["epochId", "index", "address", "allocationUnits", "points", "proof", "rootHex"],
    "input",
  );
  const epochId = requireNonEmptyString(input.epochId, "epochId", { maxLength: 128 });
  const index = requireSafeInt(input.index, "index", { min: 0 });
  const address = requireAddress(input.address, "address");
  const allocationUnits = requireSafeInt(input.allocationUnits, "allocationUnits", { min: 0 });
  const points = requireSafeInt(input.points, "points", { min: 0 });
  const rootHex = requireNonEmptyString(input.rootHex, "rootHex", { maxLength: 64 });
  if (!HEX64.test(rootHex)) refuse("INVALID_PROOF", "rootHex must be 64 lowercase hex");

  requireObject(input.proof, "proof");
  rejectUnknownKeys(input.proof, ["leafHex", "siblings"], "proof");
  const leafHex = requireNonEmptyString(input.proof.leafHex, "proof.leafHex", {
    maxLength: 64,
  });
  if (!HEX64.test(leafHex)) refuse("INVALID_PROOF", "proof.leafHex must be 64 lowercase hex");
  if (!Array.isArray(input.proof.siblings)) {
    refuse("INVALID_PROOF", "proof.siblings must be an array");
  }

  const expectedLeaf = paperLeafHash({ epochId, index, address, allocationUnits, points });
  if (expectedLeaf !== leafHex) return false;

  let current = leafHex;
  for (const [i, sibling] of input.proof.siblings.entries()) {
    requireObject(sibling, `proof.siblings[${i}]`);
    rejectUnknownKeys(sibling, ["position", "hashHex"], `proof.siblings[${i}]`);
    if (sibling.position !== "LEFT" && sibling.position !== "RIGHT") {
      refuse("INVALID_PROOF", `proof.siblings[${i}].position must be LEFT or RIGHT`);
    }
    const hashHex = requireNonEmptyString(sibling.hashHex, `proof.siblings[${i}].hashHex`, {
      maxLength: 64,
    });
    if (!HEX64.test(hashHex)) {
      refuse("INVALID_PROOF", `proof.siblings[${i}].hashHex must be 64 lowercase hex`);
    }
    current =
      sibling.position === "LEFT"
        ? paperNodeHash(hashHex, current)
        : paperNodeHash(current, hashHex);
  }
  return current === rootHex;
}

function validateAccrualPlan(accrualPlan) {
  requireObject(accrualPlan, "accrualPlan");
  if (accrualPlan.status !== "PAPER_ONLY" || accrualPlan.kind !== "ELIXIR_POINTS_ACCRUAL_PLAN") {
    refuse(
      "INVALID_ACCRUAL_PLAN",
      "accrualPlan must be an ELIXIR_POINTS_ACCRUAL_PLAN with status PAPER_ONLY",
    );
  }
  const epochId = requireNonEmptyString(accrualPlan.epochId, "accrualPlan.epochId", {
    maxLength: 128,
  });
  const epochEndMs = requireIsoTimeMs(accrualPlan.epochEndIso, "accrualPlan.epochEndIso");
  if (!Array.isArray(accrualPlan.accruals) || accrualPlan.accruals.length === 0) {
    refuse("INVALID_ACCRUAL_PLAN", "accrualPlan.accruals must be a non-empty array");
  }
  const seen = new Map();
  const accruals = accrualPlan.accruals.map((raw, index) => {
    const label = `accrualPlan.accruals[${index}]`;
    requireObject(raw, label);
    rejectUnknownKeys(raw, ACCRUAL_KEYS, label);
    const address = requireAddress(raw.address, `${label}.address`);
    const lower = address.toLowerCase();
    if (seen.has(lower)) {
      refuse("DUPLICATE_ADDRESS", `duplicate accrual address "${address}"`);
    }
    seen.set(lower, address);
    const points = requireSafeInt(raw.points, `${label}.points`, { min: 0 });
    const eligibleForDistribution = requireBoolean(
      raw.eligibleForDistribution,
      `${label}.eligibleForDistribution`,
    );
    return { address, points, eligibleForDistribution };
  });
  return { epochId, epochEndMs, accruals };
}

export function planMerkleDistribution(input) {
  requireObject(input, "input");
  rejectUnknownKeys(input, INPUT_KEYS, "input");

  const { epochId, epochEndMs, accruals } = validateAccrualPlan(input.accrualPlan);

  const poolUnits = requireSafeInt(input.poolUnits, "poolUnits", { min: 1 });
  const claimStartMs = requireIsoTimeMs(input.claimStartIso, "claimStartIso");
  const claimEndMs = requireIsoTimeMs(input.claimEndIso, "claimEndIso");
  const nowMs = requireIsoTimeMs(input.nowIso, "nowIso");
  const sweepDestinationLabel = requireNonEmptyString(
    input.sweepDestinationLabel,
    "sweepDestinationLabel",
    { maxLength: 128 },
  );
  const floorUnits = optionalSafeInt(input.floorUnits, "floorUnits", 0, { min: 0 });
  const minPoints = optionalSafeInt(input.minPoints, "minPoints", 0, { min: 0 });
  const perAddressCapUnits =
    input.perAddressCapUnits === undefined
      ? null
      : requireSafeInt(input.perAddressCapUnits, "perAddressCapUnits", { min: 0 });
  const maxClaimDelayMs =
    input.maxClaimDelayMs === undefined
      ? null
      : requireSafeInt(input.maxClaimDelayMs, "maxClaimDelayMs", { min: 0 });

  if (perAddressCapUnits !== null && perAddressCapUnits < floorUnits) {
    refuse(
      "CAP_BELOW_FLOOR",
      `perAddressCapUnits ${perAddressCapUnits} is below floorUnits ${floorUnits}`,
    );
  }
  if (claimEndMs <= claimStartMs) {
    refuse("INVALID_CLAIM_WINDOW", "claim window must end after it opens");
  }
  if (claimStartMs < epochEndMs) {
    refuse(
      "CLAIM_BEFORE_EPOCH_CLOSE",
      `claim window opens before epoch ${epochId} closes`,
    );
  }
  if (maxClaimDelayMs !== null && claimStartMs - epochEndMs > maxClaimDelayMs) {
    refuse(
      "STALE_EPOCH",
      `claim window opens ${claimStartMs - epochEndMs}ms after epoch ${epochId} closed, exceeding maxClaimDelayMs ${maxClaimDelayMs}`,
    );
  }
  if (nowMs >= claimEndMs) {
    refuse("CLAIM_WINDOW_EXPIRED", `claim window for epoch ${epochId} expired at claimEndIso`);
  }

  const eligible = [];
  const excludedAddresses = [];
  for (const accrual of accruals) {
    let reason = null;
    if (!accrual.eligibleForDistribution) reason = "NOT_ELIGIBLE_FROM_ACCRUAL";
    else if (accrual.points === 0) reason = "ZERO_POINTS";
    else if (accrual.points < minPoints) reason = "BELOW_MIN_POINTS";
    if (reason === null) eligible.push(accrual);
    else excludedAddresses.push({ address: accrual.address, reason });
  }
  excludedAddresses.sort((a, b) => compareStrings(a.address, b.address));

  if (eligible.length === 0) {
    refuse("NO_ELIGIBLE_ADDRESSES", `epoch ${epochId} has no addresses eligible to distribute`);
  }

  const pool = BigInt(poolUnits);
  const eligibleCount = BigInt(eligible.length);
  if (eligibleCount * BigInt(floorUnits) > pool) {
    refuse(
      "FLOOR_BREACH",
      `${eligible.length} eligible addresses at floor ${floorUnits} exceed pool ${poolUnits}`,
    );
  }
  if (perAddressCapUnits !== null && eligibleCount * BigInt(perAddressCapUnits) < pool) {
    refuse(
      "CAP_BREACH",
      `${eligible.length} eligible addresses capped at ${perAddressCapUnits} cannot absorb pool ${poolUnits}`,
    );
  }

  const entries = eligible.map((accrual) => ({
    key: accrual.address,
    weight: BigInt(accrual.points),
    floor: BigInt(floorUnits),
    cap: perAddressCapUnits === null ? null : BigInt(perAddressCapUnits),
  }));
  const { alloc, dustRecipients, cappedKeys } = allocateCapped(entries, pool);

  const sortedEligible = [...eligible].sort((a, b) => compareStrings(a.address, b.address));
  const leafHashes = sortedEligible.map((accrual, index) =>
    paperLeafHash({
      epochId,
      index,
      address: accrual.address,
      allocationUnits: Number(alloc.get(accrual.address)),
      points: accrual.points,
    }),
  );
  const tree = buildPaperTree(leafHashes);

  const windowStatus = nowMs < claimStartMs ? "SCHEDULED" : "OPEN";
  const allocations = sortedEligible.map((accrual, index) => ({
    index,
    address: accrual.address,
    points: accrual.points,
    allocationUnits: Number(alloc.get(accrual.address)),
    capped: cappedKeys.has(accrual.address),
    claimStatus: windowStatus === "OPEN" ? "PAPER_CLAIMABLE_IN_WINDOW" : "PAPER_SCHEDULED",
    proof: tree.proofs[index],
  }));

  const totalAllocated = allocations.reduce((sum, a) => sum + a.allocationUnits, 0);
  if (totalAllocated !== poolUnits) {
    refuse("ALLOCATION_MISMATCH", `allocated ${totalAllocated} but pool is ${poolUnits}`);
  }
  const totalEligiblePoints = sortedEligible.reduce((sum, a) => sum + a.points, 0);

  return {
    status: "PAPER_ONLY",
    kind: "ELIXIR_MERKLE_DISTRIBUTION_PLAN",
    tech: "Elixir",
    entitlementClaim: "NONE",
    transfers: "NONE",
    signing: "NONE",
    claimsExecuted: "NONE",
    epochId,
    poolUnits,
    eligibleCount: eligible.length,
    excludedCount: excludedAddresses.length,
    excludedAddresses,
    floorUnits,
    perAddressCapUnits,
    minPoints,
    totalEligiblePoints,
    allocations,
    totalAllocated,
    residualDustUnits: poolUnits - totalAllocated,
    dustUnitsDistributed: dustRecipients.length,
    dustRecipients,
    claimWindow: {
      claimStartIso: isoFromMs(claimStartMs),
      claimEndIso: isoFromMs(claimEndMs),
      windowMs: claimEndMs - claimStartMs,
      status: windowStatus,
      msUntilStart: windowStatus === "SCHEDULED" ? claimStartMs - nowMs : 0,
      msUntilExpiry: claimEndMs - nowMs,
    },
    expiry: {
      expiresAtIso: isoFromMs(claimEndMs),
      sweepDestinationLabel,
      sweepStatus: "PROPOSAL_NOT_EXECUTED",
      sweepUnitsPaper: poolUnits,
      sweepNote:
        "Paper plan only: no claims execute here, so the full pool is the paper sweep amount at expiry. Any real sweep destination is a separate decision.",
    },
    merkle: {
      rootHex: tree.rootHex,
      leafCount: leafHashes.length,
      depth: tree.depth,
      algorithm: "SHA256_INDEXED_PAIRWISE_PROMOTE_ODD_PAPER_V1",
      usage: "PAPER_PLACEHOLDER_ONLY_NOT_FOR_ONCHAIN_USE",
    },
    method: "POINTS_WEIGHTED_CAPPED_LARGEST_REMAINDER_WITH_PAPER_PROOFS_V1",
  };
}
