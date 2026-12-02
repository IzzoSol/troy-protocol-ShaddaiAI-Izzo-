# Lane 3 — Revenue Share + Holder Airdrops (Paper-Only Planners)

Elysium remake loop, lane 3. Original Shaddai code, zero dependencies
(Node standard library only).

**Status labels**

- Planner code: **LIVE** (local, runs today; see test evidence in `RECEIPT.md`).
- Any distribution described by a plan: **PROPOSAL / PAPER ONLY**. These
  planners move no tokens, sign nothing, and create no entitlement for
  anyone. A plan is arithmetic over stated inputs, nothing more.

## What is here

| File | Purpose |
| --- | --- |
| `src/revenue-share.js` | `planRevenueShare` — allocate a stated revenue pool across named buckets |
| `src/holder-airdrop.js` | `planHolderAirdrop` — deterministic paper distribution over a holder snapshot |
| `src/merkle-placeholder.js` | Local Merkle-style root placeholder over a plan's positive allocations |
| `src/allocate.js` | Shared capped proportional allocator (floors, water-filling caps, largest-remainder dust) |
| `src/validate.js` | Fail-closed validation helpers and `PlannerRefusal` |
| `test/` | `node:test` suites with exact assertions |
| `examples/example.js` | Runnable example printing both plans |

## Revenue-share planner

```js
import { planRevenueShare } from "./src/index.js";

const plan = planRevenueShare({
  poolUnits: 100000,              // integer minor units, >= 0
  buckets: [
    { id: "liquidity", weight: 40 },
    { id: "buyback", weight: 25, capUnits: 20000 },
    { id: "operations", weight: 10, floorUnits: 5000 },
  ],
});
```

Rules:

- All amounts are safe integers in minor units. Floats, negatives, zero or
  fractional weights, duplicate bucket ids, and unknown fields are refused.
- Floors are paid first. The remainder is shared in proportion to weight.
- A bucket whose proportional share would exceed its cap is pinned at the
  cap and the remainder is re-shared among the rest (water-filling).
- Integer rounding dust is assigned by the largest-remainder rule: leftover
  units go one each to the largest fractional remainders, ties broken by
  bucket id ascending. `residualDustUnits` is therefore always 0 and
  `dustRecipients` lists exactly who received dust units, in order.
- Refusals (thrown as `PlannerRefusal` with a stable `code`): `FLOOR_BREACH`
  (floors above the pool), `CAP_BREACH` (caps below the pool),
  `CAP_BELOW_FLOOR`, `DUPLICATE_BUCKET`, `UNKNOWN_FIELD`,
  `INVALID_INTEGER`, `INTEGER_OUT_OF_RANGE`, `INVALID_BUCKETS`.

Output allocations are sorted by bucket id and always sum to `poolUnits`.

## Holder-airdrop planner

```js
import { planHolderAirdrop } from "./src/index.js";

const plan = planHolderAirdrop({
  snapshotId: "snap-001",
  takenAtIso: "2026-12-01T12:00:00.000Z",
  nowIso: "2026-12-01T12:10:00.000Z",   // caller-supplied; no wall clock
  maxAgeMs: 3600000,                     // explicit staleness policy
  poolUnits: 50000,
  floorUnits: 100,                       // optional per-holder minimum
  perHolderCapUnits: 20000,              // optional per-holder maximum
  minBalanceUnits: 10,                   // optional eligibility threshold
  holders: [
    { address: "holder-alpha", balanceUnits: 5000, eligible: true },
    { address: "holder-beta", balanceUnits: 9000, eligible: true, excluded: true },
  ],
});
```

Rules:

- Snapshot shape per holder: `address` (string, no whitespace),
  `balanceUnits` (safe integer ≥ 0), `eligible` (boolean, required),
  `excluded` (boolean, optional). Unknown fields are refused.
- Refusals: `STALE_SNAPSHOT` (age above `maxAgeMs`), `FUTURE_SNAPSHOT`
  (snapshot dated after `nowIso`), `DUPLICATE_ADDRESS` (case-insensitive),
  `NO_ELIGIBLE_HOLDERS`, `FLOOR_BREACH` (eligible × floor above pool),
  `CAP_BREACH` (eligible × cap below pool), `CAP_BELOW_FLOOR`, plus the
  shared shape refusals.
- Exclusion reasons, in priority order: `EXCLUDED_FLAG`, `NOT_ELIGIBLE`,
  `BELOW_MIN_BALANCE`. Excluded holders receive nothing and are listed in
  `excludedHolders`.
- Eligible holders receive the floor first; the remainder is shared in
  proportion to balance with the same capped largest-remainder allocator
  as the revenue planner. If eligible balances sum to zero, weights fall
  back to equal (`weighting: "EQUAL_ZERO_BALANCE"`). A zero-balance holder
  beside positive-balance holders receives the floor only.
- Output is deterministic: allocations are sorted by address ascending and
  do not depend on input holder order.
- Every plan carries `status: "PAPER_ONLY"`, `entitlementClaim: "NONE"`,
  and `transfers: "NONE"`.

## Merkle-style root placeholder

`merklePlaceholder` commits to the plan's positive allocations for planning
comparison only:

- leaf = `sha256("shaddai-paper-leaf-v1:<address>:<allocationUnits>")`
- node = `sha256("shaddai-paper-node-v1:<leftHex>:<rightHex>")`
- leaves ordered by address ascending; adjacent pairs hashed level by
  level; an unpaired node is promoted unchanged.

This is an original local construction over the standard SHA-256 primitive.
It is **not** an on-chain Merkle root, proves no entitlement, and must not
be used to gate a claim or transfer (`usage:
"PAPER_PLACEHOLDER_ONLY_NOT_FOR_ONCHAIN_USE"`).

## Run it

```sh
node --test test/*.test.js  # test suites
node examples/example.js   # print both example plans
```

No installs needed; Node ≥ 20 standard library only.

## Hard limits (by design)

- No token transfers, no signing, no key handling, no network calls.
- No claim that any holder is entitled to anything.
- Amounts are unit counts supplied by the caller; the planners neither
  fetch balances nor verify that a snapshot matches any real ledger.
  Snapshot truth is the caller's responsibility; the planners only enforce
  shape, freshness against the caller's stated clock, and arithmetic.
