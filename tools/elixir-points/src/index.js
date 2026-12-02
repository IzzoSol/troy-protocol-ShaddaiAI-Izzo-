// Elixir points + Merkle distribution paper planners.
// Paper-only. No transfers, no signing, no entitlement claims.

import { refuse, requireObject, rejectUnknownKeys } from "./validate.js";
import { planPointsAccrual } from "./points-accrual.js";
import { planMerkleDistribution } from "./merkle-distribution.js";

export { planPointsAccrual } from "./points-accrual.js";
export { planMerkleDistribution, verifyPaperProof, paperLeafHash } from "./merkle-distribution.js";
export { ElixirRefusal } from "./validate.js";

// Convenience pipeline: accrue points for an epoch, then feed the accrual
// plan straight into the Merkle distribution planner.
export function planElixirPointsDistribution(input) {
  requireObject(input, "input");
  rejectUnknownKeys(input, ["accrual", "distribution"], "input");
  requireObject(input.distribution, "distribution");
  if (input.distribution.accrualPlan !== undefined) {
    refuse("UNKNOWN_FIELD", "distribution.accrualPlan is supplied by the pipeline");
  }
  const accrualPlan = planPointsAccrual(input.accrual);
  const distributionPlan = planMerkleDistribution({
    ...input.distribution,
    accrualPlan,
  });
  return { accrualPlan, distributionPlan };
}
