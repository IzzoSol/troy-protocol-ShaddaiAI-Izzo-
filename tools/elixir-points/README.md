# Elixir Refill Lane B — Points + Merkle Distributor (Paper-Only Planners)

Elysium remake loop, refill lane B, catalog candidate 6. Original Shaddai
code, zero dependencies (Node standard library only). Tech name: **Elixir**.

**Status labels**

- Planner code: **LIVE** (local, runs today; see test evidence in `RECEIPT.md`).
- Any accrual or distribution described by a plan: **PROPOSAL / PAPER ONLY**.
  These planners move no tokens, sign nothing, execute no claims, sweep
  nothing, and create no entitlement for anyone. Points are points only —
  never a token, never a promise of token value.

## Proven pattern, license, Troy fit

- **Proven pattern (catalog candidate 6, checked 2026-12-01):** two linked
  pieces — a points hook awarding points for swaps and liquidity adds (the
  canonical first-hook example in the Uniswap v4 guide, points on
  `afterSwap` / `afterAddLiquidity`), and a Merkle distributor committing an
  eligibility list to a single root with indexed claims (the UNI Merkle
  distributor pattern; Uniswap governance records describe a 12,600-account
  cohort at 400 UNI each distributed through a MerkleDistributor).
- **License verdict:** ORIGINAL REMAKE on MIT primitives. The v4 hook guide
  examples carry MIT identifiers and OpenZeppelin Merkle utilities are MIT,
  but no source code is copied here: the accrual rules, the indexed paper
  tree, and the proof format are written fresh over the SHA-256 primitive.
  This lane adds what the historical pattern lacks for Troy: epoch windows
  with staleness refusal, claim-window/expiry rules, and a sweep label that
  stays a proposal until Israel decides the destination.
- **Troy fit:** points give holders and LPs a reason to participate before
  any airdrop exists; the Merkle plan makes a later distribution cheap,
  auditable, and revocable-by-expiry. It mints no Sparks, promises no
  returns, and fits the holder-airdrop direction without pretending the
  contract solves sybil resistance — sybil policy is a separate PROPOSAL,
  and this tooling only applies caller-supplied flags deterministically.

## What is here

| File | Purpose |
| --- | --- |
| `src/points-accrual.js` | `planPointsAccrual` — epoch-window points accrual over activity events |
| `src/merkle-distribution.js` | `planMerkleDistribution`, `verifyPaperProof`, `paperLeafHash` — indexed Merkle-style paper plan with proofs and claim-window/expiry rules |
| `src/allocate.js` | Capped proportional allocator (floors, water-filling caps, largest-remainder dust) |
| `src/validate.js` | Fail-closed validation helpers and `ElixirRefusal` |
| `src/index.js` | Exports plus `planElixirPointsDistribution` pipeline |
| `test/` | `node:test` suites with exact assertions |
| `examples/example.js` | Runnable end-to-end example |

## Points accrual planner

```js
import { planPointsAccrual } from "./src/index.js";

const accrual = planPointsAccrual({
  epochId: "epoch-001",
  epochStartIso: "2026-12-01T00:00:00.000Z",
  epochEndIso: "2026-12-08T00:00:00.000Z",
  nowIso: "2026-12-08T12:00:00.000Z",   // caller-supplied; no wall clock
  maxEpochAgeMs: 604800000,              // staleness bound after close
  eventWeights: [
    { eventType: "swap", pointsPerUnit: 2 },
    { eventType: "liquidity_add", pointsPerUnit: 5, capPointsPerAddress: 1000 },
  ],
  poolMultipliers: [{ poolId: "pool-boost", multiplierBps: 15000 }],
  perAddressCapPoints: 2000,             // optional
  epochCapPoints: 10000,                 // optional; breach refuses
  minPointsThreshold: 50,                // optional eligibility floor
  excludeSybilFlags: ["SHARED_DEVICE"],  // optional flag policy
  addressFlags: [{ address: "holder-delta", sybilFlags: ["SHARED_DEVICE"] }],
  events: [
    {
      eventId: "ev-1", address: "holder-alpha", eventType: "swap",
      poolId: "pool-boost", units: 100,
      occurredAtIso: "2026-12-02T00:00:00.000Z",
    },
  ],
});
```

Rules:

- Points per event: `floor(units * pointsPerUnit / unitDivisor)`, then
  `floor(raw * multiplierBps / 10000)`. All arithmetic is BigInt; outputs
  are safe integers or the planner refuses with `POINTS_OVERFLOW`.
- Epoch discipline is fail-closed: `INVALID_EPOCH_WINDOW` (end ≤ start),
  `FUTURE_EPOCH`, `EPOCH_NOT_CLOSED`, `STALE_EPOCH` (age after close above
  `maxEpochAgeMs`). Events outside `[epochStartIso, epochEndIso)` are
  excluded and listed as `OUTSIDE_EPOCH_WINDOW`.
- Caps: per-(address, eventType) caps and the per-address epoch cap pin
  accruals, with the pinned excess reported as `cappedPoints`. The epoch
  cap is different by design: if total accrued points exceed
  `epochCapPoints` the planner refuses with `CAP_BREACH` instead of
  silently scaling anyone down.
- Anti-sybil flags: callers supply flag codes per address and/or per event
  plus `excludeSybilFlags`. Excluding address flags exclude the whole
  address (`SYBIL_EXCLUDED_ADDRESS`); excluding event flags exclude that
  event (`SYBIL_EXCLUDED_EVENT`). Non-excluding flags are reported in
  `flaggedAddresses` and points still accrue. The planner detects nothing;
  it applies a stated policy.
- Refusals also include `DUPLICATE_EVENT`, `DUPLICATE_ADDRESS` (duplicate
  flag entries and addresses differing only by case),
  `DUPLICATE_EVENT_TYPE`, `DUPLICATE_POOL`, `UNKNOWN_EVENT_TYPE`,
  `UNKNOWN_POOL` (when a multiplier table is supplied), `INVALID_INTEGER`,
  and `UNKNOWN_FIELD`.
- Output accruals are sorted by address and do not depend on input event
  order. Below-threshold and zero-point addresses stay visible with
  `eligibleForDistribution: false` and a reason.

## Merkle distribution planner

```js
import { planMerkleDistribution, verifyPaperProof } from "./src/index.js";

const plan = planMerkleDistribution({
  accrualPlan: accrual,
  poolUnits: 50000,
  claimStartIso: "2026-12-09T00:00:00.000Z",
  claimEndIso: "2026-12-23T00:00:00.000Z",
  nowIso: "2026-12-08T12:00:00.000Z",
  maxClaimDelayMs: 604800000,                 // optional stale-epoch bound
  sweepDestinationLabel: "UNDECIDED_ISRAEL_DECISION",
  perAddressCapUnits: 40000,                  // optional
});
```

Rules:

- The accrual plan is re-validated: it must be a paper Elixir accrual plan;
  duplicate addresses (case-insensitive) refuse with `DUPLICATE_ADDRESS`.
- Allocation is points-weighted with the same capped largest-remainder
  allocator as the revenue-airdrop lane: optional floor first, cap
  water-filling, dust by largest remainder with address tie-breaks.
  `FLOOR_BREACH` and `CAP_BREACH` refuse; `residualDustUnits` is always 0.
- Claim-window rules are fail-closed: `INVALID_CLAIM_WINDOW` (end ≤
  start), `CLAIM_BEFORE_EPOCH_CLOSE`, `STALE_EPOCH` (window opens more
  than `maxClaimDelayMs` after the epoch closed), and
  `CLAIM_WINDOW_EXPIRED` (planning at or after expiry). Window status is
  `SCHEDULED` before opening and `OPEN` inside the window.
- Expiry: at `claimEndIso` unclaimed units would sweep to
  `sweepDestinationLabel`. The label is required input — the destination
  is Israel's decision, not this planner's — and the plan records
  `sweepStatus: "PROPOSAL_NOT_EXECUTED"`. No sweep ever executes here.
- Paper Merkle commitment: leaves are address-sorted and indexed;
  `leaf = sha256("elixir-paper-leaf-v1:<epochId>:<index>:<address>:<allocationUnits>:<points>")`,
  `node = sha256("elixir-paper-node-v1:<leftHex>:<rightHex>")`, unpaired
  nodes promote unchanged. Each allocation carries a paper proof;
  `verifyPaperProof` recomputes the root from it. This is an original
  local construction, **not** an on-chain Merkle root, and must not gate
  any real claim or transfer (`usage:
  "PAPER_PLACEHOLDER_ONLY_NOT_FOR_ONCHAIN_USE"`).
- Every plan carries `status: "PAPER_ONLY"`, `entitlementClaim: "NONE"`,
  `transfers: "NONE"`, `signing: "NONE"`, and `claimsExecuted: "NONE"`.

## Pipeline

`planElixirPointsDistribution({ accrual, distribution })` runs accrual and
feeds the result into the distribution planner, returning both plans.

## Run it

```sh
node --test test/*.test.js  # test suites
node examples/example.js   # print the example plans and a proof check
```

No installs needed; Node ≥ 20 standard library only.

## Hard limits (by design)

- No token transfers, no signing, no key handling, no network calls, no
  claim execution, no sweep execution.
- No claim that any address is entitled to anything; points carry no
  stated or implied token value.
- Event truth is the caller's responsibility: the planners enforce shape,
  epoch/window discipline against the caller's stated clock, flag policy,
  and arithmetic. They do not fetch chain state or verify that events
  happened.
- Sybil flags are inputs, not detection. A clean plan means the stated
  policy was applied consistently, not that the epoch is sybil-free.
