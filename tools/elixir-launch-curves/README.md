# Elixir launch-curve planners — bonding curve + LBP (SIM)

**Label: SIM / PROPOSAL. Paper only. Nothing launches, deploys, signs, or moves funds.**
Built 2026-12-01 as original Shaddai code (Elixir). Zero dependencies, Node ≥ 18.
Catalog source: `~/workspace/elysium-remake-loop-2026-12-01/lanes/research/CATALOG.md`
candidates 4 (bonding-curve launcher with graduation) and 5 (Liquidity
Bootstrapping Pool).

## What it does

Two independent simulators, both fail-closed:

- `simulateBondingCurve(input)` — a constant-product curve with virtual
  reserves. Buys/sells move the price; when the real quote reserve reaches
  the graduation target, the curve closes and a **paper migration plan**
  (quote/tokens to pool, LP treatment, accrued creator fees) is reported.
  Nothing migrates.
- `simulateLbp(input)` — a two-token weighted pool whose token weight
  decays linearly over a scheduled window, so the no-trade price falls
  from its start toward equilibrium. Reports the sampled weight/price
  path plus per-trade results.

Both return `status: 'simulated'` with a price path, executed trades, and
a refusal log — or `status: 'blocked'` with **every** named blocker
collected. A refused trade never mutates state. Any request to execute a
launch (`executeLaunch: true`) is refused with `LAUNCH_EXECUTION_REFUSED`;
there is no execution path to call.

## Proven patterns and licenses

- **Bonding curve with graduation (catalog #4).** The pattern — virtual-
  reserve constant-product pricing, a reserve threshold, atomic migration
  into an AMM pool, creator fee share on curve trades — is documented by
  launchpad references (Pina launchpad docs; ONTRENCH docs, noted in the
  catalog with a name-collision warning: that "Elysium L2" is a Kinetiq
  rollup, not Israel's Elysium). **License: UNVERIFIED for those
  implementations → ORIGINAL REMAKE ONLY.** The constant-product formula
  is a mathematical pattern, not owned code; this module writes the math
  from first principles and copies no launchpad contract.
- **LBP gradual weight shift (catalog #5).** The pattern — weighted pool,
  weights interpolating linearly between start and end values, high start
  price falling to equilibrium, owner-only liquidity and swap pause — is
  Balancer's Liquidity Bootstrapping Pool, a production pool type in
  official Balancer docs. **License: Balancer V2 source is predominantly
  GPL v3 → ORIGINAL REMAKE.** The weighted-math formulas (spot price from
  balance/weight ratios, swap-out exponent formula) are reimplemented
  here from the documented math; no GPL pool code is copied.

No star counts, volume, or revenue figures are claimed for either pattern;
the catalog records technical/production recognition only.

## Troy fit

- The bonding curve is the permissionless-launch mechanism behind the
  directed thesis: Troy launchers add liquidity, creator fees accrue to
  the creator/mandate side (never Shaddai custody), and graduation seeds
  the AMM pool that the fee-hook, TWAP oracle, and revenue-splitter lanes
  then operate on.
- The LBP is the curated-launch complement for larger scheduled raises:
  the falling-price auction is anti-snipe by design. Curve for
  permissionless launches, LBP for curated raises — complements, not
  substitutes.
- Every economic number is a **PROPOSAL input**, echoed in
  `proposalInputs`: graduation target, LP treatment (burn vs lock), fee
  and creator-share bps, wallet cap, cooldown, LBP start/end weights,
  sale window, swap-pause state. Unset proposal numbers block the
  simulation (`GRADUATION_TARGET_UNSET`, `LP_TREATMENT_UNDECIDED`,
  `SWAPS_STATE_UNSET`, …) — the simulator never invents Israel's numbers.

## Anti-snipe and cooldown gates (bonding curve)

- **Early-fee decay:** an elevated early fee decays linearly to the base
  fee across the early window (`EARLY_FEE_BELOW_BASE` blocks a cheaper
  early fee).
- **Per-wallet cap:** cumulative gross buy quote per wallet is capped
  (`WALLET_CAP_EXCEEDED`); the cap is a mandatory input
  (`WALLET_CAP_UNSET` blocks).
- **Cooldown:** a wallet cannot re-trade inside `cooldownSeconds`
  (`COOLDOWN_ACTIVE`); the boundary instant is allowed.
- **Graduation integrity:** a target above the curve's maximum collectable
  quote is blocked up front (`GRADUATION_TARGET_UNREACHABLE`); trades
  after graduation are refused (`CURVE_GRADUATED`); buys beyond the
  remaining curve supply are refused (`CURVE_SUPPLY_EXHAUSTED`).

## LBP gates

- Weights must sit inside 1%–99% (`WEIGHT_OUT_OF_BOUNDS`) and the path
  must actually fall in price (`WEIGHT_PATH_NOT_FALLING_PRICE`).
- Trades outside the window are refused (`TRADE_BEFORE_START`,
  `TRADE_AFTER_END`); a paused pool refuses trades but still computes
  the price path (`SWAPS_PAUSED`).
- Optional per-wallet cap (`WALLET_CAP_EXCEEDED`) and price-impact gate
  (`PRICE_IMPACT_EXCEEDED`) are enforced when set, and validated when
  present.
- Mid-sale liquidity events are owner-only in the pattern and are refused
  rather than silently ignored (`LIQUIDITY_EVENTS_UNSUPPORTED`).

## Usage

```js
const { simulateBondingCurve, simulateLbp } = require('./src/index');

const curve = simulateBondingCurve({ config, trades });
// curve.status: 'simulated' | 'blocked'
// simulated → pricePath, executedTrades, refusalLog, graduated, graduation.migrationPlan
// blocked   → blockers[] (all named), refusalLog

const lbp = simulateLbp({ config, trades });
// simulated → weightSchedule, executedTrades, refusalLog, totalQuoteRaised
```

## Run

```sh
npm test       # 36 tests: 18 bonding-curve + 18 LBP (node --test)
npm run demo   # both simulations as JSON, incl. refusal examples
```

## Files

- `src/bonding-curve.js` — virtual-reserve curve, graduation, anti-snipe gates
- `src/lbp.js` — weight-decay path, weighted swap math, sale gates
- `src/index.js` — exports both simulators
- `test/bonding-curve.test.js` — 18 tests
- `test/lbp.test.js` — 18 tests
- `examples/demo.js` — end-to-end paper runs

## Limits (honest)

- Floating-point SIM math, not fixed-point contract math. A contract
  version needs original fixed-point exponentiation (LBP) with fuzzing
  and an independent security review (budget blocker, named in catalog).
- No MEV/adversarial-ordering model: trades apply in the order given.
  Snipe resistance beyond the fee/cap/cooldown gates is unproven until
  simulated against adversarial ordering.
- No onchain reads, no pool creation, no migration. Graduation output is
  a paper plan; LP burn/lock, fee shares, weights, and durations remain
  Israel's PROPOSAL decisions.
- LBP sells are out of scope (buy-side sale only); sell-side flow would
  need its own gate design.
