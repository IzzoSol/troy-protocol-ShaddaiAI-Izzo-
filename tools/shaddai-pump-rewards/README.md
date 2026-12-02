# Pump.fun creator rewards → Troy agent trading planner (SIM)

**Label: SIM / PROPOSAL. Not live. No funds move, no trades execute.**
Built 2026-12-01 as original Shaddai code. Zero dependencies, Node ≥ 18.
Design sources: `~/workspace/pumpfun-elysium-bridge-2026-12-01/RECEIPT.md`,
`~/workspace/elysium-tools-build-2026-12-01/claim-route/`, `mandate-paper-desk/`.

## What it does

`planPumpRewardsRoute(input)` takes **already-received** Pump.fun creator-fee
and/or callout amounts, a route quote, a destination surface, and a mandate
with a trade intent — and returns either a **paper route + unsigned intent
plan** (`paper_plan_ready`) or **all named blockers** (`blocked`) with a
refusal log. It collects every blocker, not just the first.

## Rules enforced in code

- **Received only, never forecast.** Expected/forecast rewards are blocked
  (`FORECAST_REWARDS_BLOCKED`); callout USDC counts only after it lands in
  the user's wallet (discretionary, no entitlement).
- **`sharing_config` fail-closed.** Unknown → `SHARING_CONFIG_UNKNOWN`.
  Present → Pump Fees branch (direct collect fails). Absent → bonding curve
  `collect_creator_fee_v2` / AMM `collect_coin_creator_fee`, payout in pool
  quote asset.
- **Route quote honesty.** Requires legs, `minimumReceived`, and expiry;
  stale → `STALE_QUOTE`; route input may not exceed received funds.
  Destination must be `HyperEVM` | `Elysium` | `HyperCore`.
- **Mandate Laws.** Leverage ≤ 3x (refused, never clamped), price impact
  > 5% blocked, per-trade + daily caps, asset/pool allowlists, kill switch,
  expiry/revocation, oracle freshness (30s default) + slippage cap.
- **Eligibility fails closed.** Restricted **or unknown** eligibility blocks
  planning; leverage > 1x with unknown eligibility adds
  `LEVERAGE_BLOCKED_ELIGIBILITY_UNKNOWN`. No geoblock routing, ever.
- **Cost before charge.** Lane fee + slippage cost computed and shown; the
  plan is ready only with `costAcknowledged: true`.
- **User signs every leg.** Every claim/route leg is
  `signer: user_wallet_only`, `shaddaiSigns: false`, custody `none`, no keys
  stored. Withdrawal intents are refused — the agent has no withdrawal power.

## Usage

```js
const { planPumpRewardsRoute } = require('./src/pump-rewards-planner');
const r = planPumpRewardsRoute({ sources, destinationSurface, routeQuote, mandate, intent, costAcknowledged, now });
// r.status: 'paper_plan_ready' | 'blocked'; r.plan (unsigned) or r.blockers + r.refusalLog
```

## Run

```sh
npm test       # 18 tests (node --test test/pump-rewards-planner.test.js)
npm run demo   # paper plan JSON
```

## Files

- `src/pump-rewards-planner.js` — planner, Laws, blocker codes
- `test/pump-rewards-planner.test.js` — 18 tests
- `examples/demo.js` — end-to-end paper plan

## Limits (honest)

- Fixtures only: no onchain reads, no live bridge quotes, no wallet
  connection. A live version must re-quote at signing time.
- Mandate execution on Elysium/Troy is unproven (no mandate account exists
  onchain yet per 2026-12-01 receipt); this planner never pretends otherwise.
- Elysium canonical exit ~5.5 days — surfaced in every route note.
