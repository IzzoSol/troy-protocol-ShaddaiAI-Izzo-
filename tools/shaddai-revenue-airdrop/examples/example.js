// Runnable example. Paper-only: prints plans, moves nothing.
// Run: node examples/example.js

import { planRevenueShare, planHolderAirdrop } from "../src/index.js";

const revenuePlan = planRevenueShare({
  poolUnits: 100000,
  buckets: [
    { id: "liquidity", weight: 40 },
    { id: "buyback", weight: 25, capUnits: 20000 },
    { id: "holders", weight: 25 },
    { id: "operations", weight: 10, floorUnits: 5000 },
  ],
});
console.log("REVENUE SHARE PLAN (paper-only)");
console.log(JSON.stringify(revenuePlan, null, 2));

const airdropPlan = planHolderAirdrop({
  snapshotId: "example-snap-001",
  takenAtIso: "2026-12-01T12:00:00.000Z",
  nowIso: "2026-12-01T12:10:00.000Z",
  maxAgeMs: 3600000,
  poolUnits: 50000,
  floorUnits: 100,
  perHolderCapUnits: 20000,
  minBalanceUnits: 10,
  holders: [
    { address: "holder-alpha", balanceUnits: 5000, eligible: true },
    { address: "holder-beta", balanceUnits: 2500, eligible: true },
    { address: "holder-gamma", balanceUnits: 800, eligible: true },
    { address: "holder-delta", balanceUnits: 5, eligible: true },
    { address: "holder-epsilon", balanceUnits: 9000, eligible: true, excluded: true },
  ],
});
console.log("\nHOLDER AIRDROP PLAN (paper-only, no entitlement)");
console.log(JSON.stringify(airdropPlan, null, 2));
