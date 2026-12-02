// Merkle-style root placeholder (paper-only). Original Shaddai code.
//
// This is a local commitment digest over a paper distribution plan, built
// from the SHA-256 primitive in the Node standard library with an original
// tree construction:
//   leaf  = sha256("shaddai-paper-leaf-v1:<address>:<allocationUnits>")
//   node  = sha256("shaddai-paper-node-v1:<leftHex>:<rightHex>")
// Leaves are ordered by address ascending. Adjacent leaves are paired level
// by level; an unpaired node is promoted unchanged to the next level.
// The result is a placeholder for planning and comparison only. It is not
// an on-chain Merkle root, proves no entitlement, and must not be used to
// gate a claim or transfer.

import { createHash } from "node:crypto";
import { refuse, requireSafeInt, requireNonEmptyString, compareStrings } from "./validate.js";

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function paperLeafHash(address, allocationUnits) {
  return sha256Hex(`shaddai-paper-leaf-v1:${address}:${allocationUnits}`);
}

export function merkleRootPlaceholder(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    refuse("EMPTY_LEAF_SET", "merkle placeholder needs at least one entry");
  }
  const seen = new Set();
  const normalized = entries.map((entry, index) => {
    const label = `entries[${index}]`;
    if (entry === null || typeof entry !== "object") {
      refuse("INVALID_ENTRY", `${label} must be an object`);
    }
    const address = requireNonEmptyString(entry.address, `${label}.address`, {
      maxLength: 256,
    });
    const allocationUnits = requireSafeInt(
      entry.allocationUnits,
      `${label}.allocationUnits`,
      { min: 0 },
    );
    const dedupeKey = address.toLowerCase();
    if (seen.has(dedupeKey)) {
      refuse("DUPLICATE_ADDRESS", `duplicate address "${address}" in leaf set`);
    }
    seen.add(dedupeKey);
    return { address, allocationUnits };
  });

  const sorted = [...normalized].sort((a, b) => compareStrings(a.address, b.address));
  let level = sorted.map((e) => paperLeafHash(e.address, e.allocationUnits));
  const leafCount = level.length;
  let depth = 0;
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) {
        next.push(sha256Hex(`shaddai-paper-node-v1:${level[i]}:${level[i + 1]}`));
      } else {
        next.push(level[i]); // promote unpaired node unchanged
      }
    }
    level = next;
    depth += 1;
  }

  return {
    rootHex: level[0],
    leafCount,
    depth,
    algorithm: "SHA256_PAIRWISE_PROMOTE_ODD_PAPER_PLACEHOLDER_V1",
    usage: "PAPER_PLACEHOLDER_ONLY_NOT_FOR_ONCHAIN_USE",
  };
}
