# Elysium Forked-Protocol Remake Loop — Lane 1 Research Catalog

**Label:** PROPOSAL — research only. No code in this catalog is LIVE. No outreach was made. No live funds were moved.
**Date checked:** 2026-12-01
**Scope:** Proven contributor tools and protocol-fork additions Shaddai can remake for Elysium/Troy: liquidity, fees/revenue, airdrops, launchpads, agent mandates, oracle/TWAP, hooks, dashboards, analytics, safety/refusal tooling.
**Method:** Primary sources first (official docs, repos, license files, governance records). Secondary summaries are marked as leads only. Benefit claims (stars, volume, revenue) are stated only when a source in this pass supports them; otherwise the entry records technical recognition (official listing, deployment, audit mention) and says what is unverified.
**License line (standing):** Exact code only where the license clearly permits it. Restricted or copyleft capability is remade as a Shaddai original. Shipped work carries no source credits in the product surface; where a permissive license requires a copyright notice, that notice lives in the repository license file, not in user-facing copy. Original remakes avoid that tension entirely and are preferred.
**Elysium/Troy constraints applied to every verdict:** Shaddai holds no keys, signing power, or withdrawal power; mandate accounts link by address only; reads fail closed as `unknown` until contracts and ABIs are verified; live execution stays gated on verification plus Israel approval; budget is tokens only until a step truly needs budget (audits, deployments), at which point the blocker is named.

---

## Ranked remakes (build order for tokens-only work)

| Rank | Remake | License verdict | Why this order |
|---|---|---|---|
| 1 | Mandate Guard + session-key account pattern | INTEGRATE + ORIGINAL module | Unlocks Troy agent auto-trading under caps without Shaddai holding keys. Prerequisite for every revenue-routing idea. |
| 2 | Dynamic-fee hook with sandwich protection | ORIGINAL REMAKE of MIT pattern | Direct revenue lever plus MEV protection for Troy pools. |
| 3 | TWAP/TWAL oracle hook | ORIGINAL REMAKE | Mandates need a manipulation-resistant price; without it, caps cannot be checked honestly. |
| 4 | Bonding-curve launcher with graduation | ORIGINAL REMAKE ONLY | Core Pump.fun-volume thesis: creator rewards routed under mandate caps. |
| 5 | Liquidity Bootstrapping Pool (gradual weights) | ORIGINAL REMAKE | Fair-launch alternative for larger raises; anti-snipe by design. |
| 6 | Points hook + Merkle airdrop distributor | ORIGINAL REMAKE on MIT primitives | Holder airdrops done a new way; points accrue in-pool, claims verify by proof. |
| 7 | Revenue splitter (liquidity / buyback / burn / creator) | ORIGINAL REMAKE | Turns fees and creator rewards into the directed portions. Needs Ranks 1–3 first. |
| 8 | Vote-escrow lock + gauge emissions | ORIGINAL REMAKE (MIT source is Vyper) | Long-term alignment and liquidity direction. Later than launch tooling. |
| 9 | Subgraph indexer + proof dashboard | BUILD ORIGINAL | Receipt layer: volume, fees, mandate actions queryable by anyone. |
| 10 | Sentinel monitor + circuit breaker | ORIGINAL REMAKE | Safety/refusal tooling for PIKADON. Can start as read-only alerts. |

**Blocked for exact-code reuse (do not copy):** Uniswap v4 core (BUSL-1.1 until 2027-06-15), Aave V3 core (BUSL-1.1, converts to MIT by 2027-03-06 per Aave docs). Build hooks against a deployed PoolManager or write an original AMM; do not fork v4 core into production before a grant or the change date.

---

## Candidate details

### 1. Mandate Guard + session-key account (Safe modules/guards + ERC-4337 pattern)

- **Exact capability:** A smart account where a human owner keeps majority control, an agent can only propose or execute inside a written mandate (allowlisted targets, per-trade and daily caps, expiry, price-deviation bound), and every execution is checkable before signing. Two proven shapes combine here: Safe multi-signature with modules/guards, and ERC-4337 `UserOperation` validation with session keys and paymasters.
- **Source protocol/repo:** Safe Smart Account; ERC-4337 standard.
- **Primary sources:**
  - https://docs.safefoundation.org/smart-account/overview
  - https://docs.safe.global/home/ai-agent-quickstarts/multi-agent-setup
  - https://github.com/safe-fndn/safe-smart-account
  - https://docs.erc4337.io/core-standards/erc-4337.html
  - https://docs.openzeppelin.com/contracts/5.x/account-abstraction
- **License:** Safe smart contracts LGPL-3.0 (repo states all smart contracts released under LGPL-3.0). ERC-4337 is a public standard; OpenZeppelin account-abstraction components are part of OpenZeppelin Contracts under MIT (see Candidate 2 license source).
- **License verdict:** INTEGRATE + ORIGINAL module. Deploy Safe unmodified or link it as a library under LGPL terms; write the Troy mandate guard/module as original code. Do not fork and relicense Safe core.
- **Evidence of benefit (date checked 2026-12-01):** Official Safe docs describe multi-signature authorization, modules for alternative execution patterns, guards, and batched transactions. The official multi-agent guide demonstrates a 2-of-4 setup where one agent proposes and another checks before execution, with human signers recommended. That is direct recognition of the agent-mandate use case. No volume or revenue figure is claimed here; none was sourced from a primary record in this pass.
- **Elysium/Troy fit:** Highest. Matches the standing posture exactly: mandate accounts link by address only, Shaddai holds no keys, the user keeps an override path, and the agent operates only inside caps. The guard is where creator-reward routing, buyback portions, and auto-trading limits are enforced.
- **Remake path:** Original `TroyMandateGuard` (allowlist, caps, expiry, TWAP deviation check via Candidate 3, refusal log) plus a session-key validator design following the ERC-4337 validation flow. Simulation first; no live signing until ABIs and EntryPoint trust are verified.
- **Blockers:** EntryPoint version trust must be pinned and verified; bundler/paymaster economics need a budget decision before any live use; audit required before production (budget blocker, named).

### 2. Dynamic-fee hook with sandwich protection (OpenZeppelin Uniswap Hooks pattern)

- **Exact capability:** A Uniswap v4 hook that updates the LP fee programmatically and protects swaps against sandwich patterns by anchoring to block-start state. OpenZeppelin provides `BaseDynamicFee` for runtime fee updates and ready-to-use hooks including sandwich protection, plus base contracts for custom accounting, async swaps, and custom curves.
- **Source protocol/repo:** OpenZeppelin `uniswap-hooks` library for Uniswap v4; listed as community tooling in Uniswap developer docs.
- **Primary sources:**
  - https://developers.uniswap.org/docs/community/tooling/openzeppelin
  - https://github.com/OpenZeppelin/uniswap-hooks/blob/master/src/base/BaseAsyncSwap.sol
  - https://developers.uniswap.org/docs/protocols/v4/concepts/hooks
- **License:** MIT. Source files carry the MIT SPDX identifier; the Uniswap community-tooling page shows MIT-licensed examples.
- **License verdict:** EXACT-CODE ALLOWED under MIT with notice retained in the repo, but ORIGINAL REMAKE preferred for Shaddai shipped work. The library is explicitly experimental and unaudited per its own positioning in secondary coverage; treat any reuse as untrusted until independently reviewed.
- **Evidence of benefit (date checked 2026-12-01):** Recognition: inclusion in official Uniswap developer docs as modular building blocks for v4 hooks. Secondary lead only: a repository-ranking page reported 127 stars and 60 forks with maintenance activity dated 2026-11-12 (https://reporank.net/en/repo/openzeppelin-uniswap-hooks.html). Star counts from a secondary page are not treated as proven benefit; the official-docs listing is the recognition relied on.
- **Elysium/Troy fit:** High. Dynamic fees let Troy pools price volatility, fund the revenue splitter (Candidate 7), and reward LPs without a separate fee switch. Sandwich protection protects launch flow where bots concentrate.
- **Remake path:** Original hook implementing: fee schedule by volatility band and pool age, block-start anchor for sandwich checks, fee accrual events for the splitter, and a kill-switch that fails closed to a fixed fee. Hook address mining via CREATE2 salt is required because v4 encodes permissions in the hook address.
- **Blockers:** Requires a v4 PoolManager deployment to attach to (see Blocked entry on v4 core licensing); hook permissions must match the mined address exactly; independent security review required (budget blocker).

### 3. TWAP/TWAL oracle hook (Uniswap v3 oracle concept, rebuilt for v4-style pools)

- **Exact capability:** Time-weighted average price and time-weighted average liquidity computed from cumulative tick and seconds-per-liquidity observations stored in a ring buffer. Uniswap v3 pools expose this through `observe`; v4 does not include built-in oracle functionality, so a hook must maintain observations itself.
- **Source protocol/repo:** Uniswap v3 price-oracle design; Uniswap v4 hook lifecycle for the remake.
- **Primary sources:**
  - https://developers.uniswap.org/docs/protocols/v3/concepts/price-oracles
  - https://developers.uniswap.org/docs/sdks/v3/guides/price-oracle
  - https://developers.uniswap.org/docs/protocols/v4/concepts/hooks
- **License:** Uniswap v2 is GPL-licensed and v3 core transitioned to GPL after its Business Source License period (Uniswap support and governance records describe v3 as GPL-licensed; v3 change date 2023-04-01 in secondary license summaries, consistent with governance statements). GPL code must not be copied into a permissive Shaddai core.
- **License verdict:** ORIGINAL REMAKE. Implement the accumulator math from the documented observation model; do not copy v3 core code.
- **Evidence of benefit (date checked 2026-12-01):** Official docs state that all v3 pools can serve as oracles with historical price and liquidity data, and that the large maximum observation length makes manipulation significantly more difficult because a caller can construct a TWAP over an arbitrary range. The v3 guide demonstrates computing TWAP and TWAL from `observe` output. No external volume figure is claimed.
- **Elysium/Troy fit:** High and prerequisite. Mandate guards need a price that a single block cannot move. TWAL tells the guard whether liquidity is deep enough to trade at all; thin liquidity must return `unknown` and refuse, never a simulated price.
- **Remake path:** Hook writes one observation per block at most (timestamp, tick cumulative, seconds-per-liquidity cumulative), exposes `observe(secondsAgos)`, and provides a consumer library that returns TWAP plus a staleness/liquidity verdict. Cardinality expansion is permissionless but rate-limited by gas cost design.
- **Blockers:** Observation cardinality starts small; early pools have short history and must be labelled as such. Manipulation resistance depends on real liquidity depth, which only live pools can prove.

### 4. Bonding-curve launcher with graduation to AMM

- **Exact capability:** A token launches on a constant-product curve with virtual reserves; price rises as buyers purchase; at a reserve threshold the curve closes and liquidity migrates atomically into an AMM pool, with a creator fee share on curve trades and a graduation bounty or LP share.
- **Source protocol/repo:** Pattern documented by multiple launchpad references in this pass. No single primary repo license was verified for these implementations.
- **Primary/lead sources:**
  - https://bonding-curve.pina.rs/docs/launchpads/
  - https://ontrench.fun/docs
- **License:** UNVERIFIED for the referenced implementations. The constant-product formula itself is a mathematical pattern, not owned code.
- **License verdict:** ORIGINAL REMAKE ONLY. Do not copy any launchpad contract. Write the curve, vault, and migration logic from the math.
- **Evidence of benefit (date checked 2026-12-01):** Technical recognition only: the Pina documentation defines a launchpad as an immutable configuration fixing curve, supply, fees, creator terms, and graduation terms for every token under it, which is the auditable-configuration property Troy needs. The ONTRENCH documentation describes a fair-launch curve on Elysium L2 (Chain ID: 99901) with atomic migration at a reserve target. Name-collision warning: that Elysium L2 is described as a Kinetiq Arbitrum Orbit rollup; do not assume it is Israel's Elysium. No volume or revenue figure is claimed; none was sourced from a primary record.
- **Elysium/Troy fit:** High. This is the direct mechanism for the directed thesis: Troy launchers add liquidity, creator rewards route into mandate-capped agent activity, and graduation seeds the AMM pool that Candidates 2, 3, and 7 then operate on.
- **Remake path:** Original contracts: fixed-supply token minted into the curve vault, virtual-reserve pricing, per-wallet cap during curve phase, creator fee share accrued to the mandate account (never to Shaddai custody), graduation migration that burns or locks LP per Israel's ruling, and a pre-graduation pair guard. Anti-snipe via early-window fee decay plus wallet cap, both configurable in the immutable launch config.
- **Blockers:** Graduation target, fee shares, and LP treatment are Israel decisions (undecided numbers must stay PROPOSAL). MEV and snipe resistance need simulation against adversarial ordering before any live launch.

### 5. Liquidity Bootstrapping Pool — gradual weight shift (Balancer LBP pattern)

- **Exact capability:** A weighted pool whose token weights interpolate linearly between start and end values over a scheduled window, starting at a high price that falls toward equilibrium. Only the pool owner can add liquidity or change weights; swaps can be enabled or paused by the owner.
- **Source protocol/repo:** Balancer V2 `LiquidityBootstrappingPool` in the Balancer V2 monorepo.
- **Primary sources:**
  - https://docs.balancer.fi/integration-guides/aggregators/pool-maths-and-details.html
  - https://github.com/balancer/balancer-v2-monorepo/blob/HEAD/README.md
- **License:** Most Solidity source in the Balancer V2 monorepo is GPL v3, with MIT exceptions for OpenZeppelin-derived files and `LogExpMath`; tests and other files are unlicensed.
- **License verdict:** ORIGINAL REMAKE. Weighted-math and weight-interpolation logic rewritten from the documented formulas; do not copy GPL pool code into a permissive core. If Israel later accepts a GPL-licensed contracts package, exact reuse becomes possible under GPL terms — that is his call, not assumed here.
- **Evidence of benefit (date checked 2026-12-01):** Official Balancer docs list Liquidity Bootstrapping as a supported pool type with linearly changing weights using weighted math, expose dynamic and immutable data helpers, and surface the type through the Balancer API as `LIQUIDITY_BOOTSTRAPPING`. That is production recognition of the mechanism. No raise-volume figure is claimed.
- **Elysium/Troy fit:** Medium-high. Best for larger, scheduled launches where a falling-price auction beats a bonding curve. Complements Candidate 4 rather than replacing it: curve for permissionless launches, LBP for curated raises.
- **Remake path:** Original two-token weighted pool with scheduled weights, owner-only liquidity, swap toggle, and fee routed to the splitter. Math must handle fixed-point exponentiation safely; use an MIT-licensed math base or write and fuzz original fixed-point routines.
- **Blockers:** Weighted math precision is audit-sensitive (budget blocker for production). Start/end weights and duration are Israel decisions per launch.

### 6. Points hook + Merkle airdrop distributor

- **Exact capability:** Two linked pieces. (a) A hook that awards points for swaps and liquidity adds, tracked per pool and per user. (b) A distributor that commits an entire eligibility list to a single Merkle root; claimants submit a proof to withdraw their allocation, with double-claims prevented by an index bitmap.
- **Source protocol/repo:** Uniswap v4 points-hook guide; Uniswap UNI Merkle distributor pattern.
- **Primary sources:**
  - https://developers.uniswap.org/docs/protocols/v4/guides/hooks/your-first-hook
  - https://developers.uniswap.org/docs/ecosystem/governance/technical-reference
  - https://gov.uniswap.org/t/proposal-excluded-proxy-contract-airdrop-phase-1/5811?ref=blog.defisaver.com
  - https://raw.githubusercontent.com/OpenZeppelin/openzeppelin-contracts/master/README.md
- **License:** The v4 hook guide examples carry MIT identifiers. OpenZeppelin Contracts (including Merkle proof utilities) are MIT. The historical UNI distributor deployment is referenced by address in official docs; its pattern is standard and is remade here, not copied.
- **License verdict:** ORIGINAL REMAKE on MIT primitives. Exact reuse of MIT example structure is permitted with notice, but the Shaddai distributor is written fresh to add expiry and sweep policy.
- **Evidence of benefit (date checked 2026-12-01):** The official technical reference lists the UNI merkle distributor as the contract that managed the UNI airdrop. The Uniswap governance record for the excluded-proxy phase describes a Phase One cohort of 12,600 accounts at 400 UNI each (5.04M UNI total) distributed through a MerkleDistributor — primary-source scale evidence for the pattern. The v4 guide shows points awarded on `afterSwap` and `afterAddLiquidity` as the canonical first-hook example.
- **Elysium/Troy fit:** High. Points give holders a reason to provide liquidity before any airdrop exists; the Merkle distributor makes the eventual airdrop cheap, auditable, and revocable-by-expiry. Fits the directed holder-airdrop idea without minting Sparks or promising returns.
- **Remake path:** Points hook accrues non-transferable points with per-pool multipliers; snapshot tool builds the Merkle tree off-chain and publishes the root plus the full list hash; distributor enforces claim window, then sweeps unclaimed tokens to the directed destination (treasury, liquidity, or burn — Israel decision). Sybil policy is a separate PROPOSAL; the contract must not pretend to solve it.
- **Blockers:** Eligibility criteria and sweep destination are Israel decisions. Points must be labelled as points, never as guaranteed token value.

### 7. Revenue splitter — liquidity / buyback / burn / creator portions

- **Exact capability:** A collector that receives protocol fees and creator rewards, then splits each inflow by governed basis-point portions into liquidity additions, buybacks, burns, and creator payouts, emitting a receipt event per split.
- **Source protocol/repo:** Pattern generalized from Balancer protocol-fee collection and Uniswap fee-switch concepts. No single primary implementation is copied.
- **Primary sources:**
  - https://docs.balancer.fi/integration-guides/aggregators/pool-maths-and-details.html
  - http://support.uniswap.org/hc/en-us/articles/7425482965517-Uniswap-V3-vs-V2
- **License:** Balancer V2 source is predominantly GPL v3; Uniswap v2/v3 are GPL-licensed. Neither is copied.
- **License verdict:** ORIGINAL REMAKE. Splitter logic is simple accounting written fresh; portions are configuration, not copied code.
- **Evidence of benefit (date checked 2026-12-01):** Technical recognition: Balancer docs expose static swap fee percentage and pool fee data as first-class API fields, and Uniswap support records the v2/v3 fee models as core protocol behavior. No revenue figure for any protocol is claimed in this catalog.
- **Elysium/Troy fit:** High, but sequenced after Candidates 1–3. This is where the directed portions live: creator rewards routed under mandate caps, liquidity additions, buybacks, and burns. Every split must be receipted and reproducible from events.
- **Remake path:** Pull-based splitter: inflows accumulate, anyone can trigger distribution, portions read from a governed config with timelocked changes, buyback executes only through the mandate guard with TWAP deviation checks, burn sends to a dead address or burns via token burn function. Failed legs revert the whole distribution; partial splits are forbidden.
- **Blockers:** Portions and the broader revenue-split scope remain Israel decisions (the 80/20 world-ticket direction is locked for that surface; broader scope is a leaning until he locks it). Buyback execution needs live liquidity proof before it can be called anything but SIM.

### 8. Vote-escrow lock + gauge emissions (Curve pattern)

- **Exact capability:** Users lock tokens for a chosen duration (minimum one week, maximum four years in the Curve design) and receive non-transferable voting power proportional to amount and remaining time. Gauges direct emissions to liquidity pools by vote weight; lockers can receive boosted rewards.
- **Source protocol/repo:** Curve DAO `VotingEscrow` and liquidity gauges.
- **Primary sources:**
  - https://resources.curve.finance/developer/curve-dao/voting-escrow/
  - https://raw.githubusercontent.com/curvefi/curve-dao-contracts/master/README.md
- **License:** MIT. The Curve DAO contracts README states the project is licensed under MIT; gauge contracts carry MIT license tags.
- **License verdict:** EXACT-CODE ALLOWED under MIT, but the source is Vyper. ORIGINAL REMAKE in Solidity is the practical path; the math (linear decay of voting power) is reimplemented and fuzz-tested.
- **Evidence of benefit (date checked 2026-12-01):** Official Curve docs specify the lock table (1 token locked 4 years yields 1 unit of voting power; shorter locks yield proportionally less), non-transferability, irreversibility until expiry, and the deployed Ethereum address `0x5f3b5DfEb7B28CDbD7FAba78963EE202a494e2A2`. Cross-chain oracle docs show the same voting power consumed on L2s for boost calculation. That is production recognition across chains. No TVL figure is claimed.
- **Elysium/Troy fit:** Medium. Useful once Troy has emissions to direct and holders to align. Premature before launch tooling exists; locking without a working product burns trust.
- **Remake path:** Solidity escrow with checkpointed voting power, gauge controller with weekly epochs, boost capped so small LPs are not crushed, and delegation support. Smart-contract lockers allowed from day one (Curve later removed its whitelist restriction; start open with rate limits instead).
- **Blockers:** Emission schedule and boost parameters are Israel decisions. Vote-buying dynamics must be modelled in SIM before any live gauge.

### 9. Subgraph indexer + proof dashboard (The Graph pattern; Dune-style queries)

- **Exact capability:** An indexer that extracts contract events into queryable entities (pools, swaps, fees, mandate actions, splits, claims) behind a GraphQL API, plus SQL-style analytics views for TVL, activity, and revenue tracking.
- **Source protocol/repo:** The Graph subgraphs; Dune analytics as the query-surface reference.
- **Primary sources:**
  - https://thegraph.com/docs/en/subgraphs/overview/
  - https://thegraph.com/docs/en/subgraphs/quick-start/
  - https://docs.dune.com/docs/use-cases/analytics
- **License:** Subgraph code Shaddai writes (manifest, schema, mappings) is original work. Platform terms govern hosted indexing and query billing; self-hosting a Graph Node is the budget-free path for SIM.
- **License verdict:** BUILD ORIGINAL. No protocol code is copied; schemas and mappings are authored for Troy contracts.
- **Evidence of benefit (date checked 2026-12-01):** Official Graph docs define a subgraph as a custom open API that extracts, processes, and stores blockchain data for GraphQL querying, runnable locally or published to the network. Official Dune docs list protocol metrics (TVL, user activity, revenue, ecosystem growth) as the standard analytics use case. That is recognition of the pattern as the industry proof layer.
- **Elysium/Troy fit:** High as infrastructure, sequenced after contracts exist. This is the receipt surface the Undeniable Gate requires: every fee, split, and mandate action countable by a third party.
- **Remake path:** One subgraph per contract family with a shared entity model; dashboard reads only subgraph data and labels stale indexing as STALE with block height shown. Dune-style SQL pack mirrors the same questions for public dashboards once contracts are live on a supported chain.
- **Blockers:** Hosted indexing and query fees need a budget decision for production; local Graph Node covers SIM. Dashboard numbers must show indexing height and source chain or they do not ship.

### 10. Sentinel monitor + circuit breaker (Defender/Forta pattern)

- **Exact capability:** Off-chain monitors watch contract events and function calls against conditions (admin actions, large withdrawals, role changes, mandate-cap breaches), notify operators, and can trigger a pre-authorized pause through a relayer. Forta-style bots broaden detection beyond single-contract conditions.
- **Source protocol/repo:** OpenZeppelin Defender Sentinels with Forta integration pattern.
- **Primary sources:**
  - https://forum.openzeppelin.com/t/how-to-set-up-a-forta-alert-notification-using-defender/29100
- **License:** Defender was a hosted service; no permissive license for its platform code was verified in this pass. The monitoring pattern is remade, not reused.
- **License verdict:** ORIGINAL REMAKE. Build a Shaddai monitor (event listener, condition engine, alert router, pause executor behind multisig approval). Do not depend on a hosted sentinel for safety-critical pauses.
- **Evidence of benefit (date checked 2026-12-01):** The official OpenZeppelin forum guide documents Contract Sentinels for transaction-attribute monitoring and Forta Sentinels for bot-based alerts, with notification routing and throttling. That is primary recognition of the pattern. Secondary coverage in this pass described Defender 2.0 managed monitors; platform status must be re-verified before any dependency is assumed.
- **Elysium/Troy fit:** High for PIKADON. Mandate breaches, splitter anomalies, and oracle staleness must alert and, where pre-authorized, pause. Refusals are logged as first-class records: a blocked action with a reason is a product feature, not an error to hide.
- **Remake path:** Read-only monitor first (alerts only, no keys). Pause execution added only behind the Safe threshold from Candidate 1, with every automated action receipted. Conditions start narrow: role changes, cap breaches, oracle staleness beyond bound, splitter invariant failure.
- **Blockers:** Alert fatigue and false pauses are real risks; thresholds need SIM tuning. Any relayer key is a custody decision for Israel, never assumed.

### 11. Official v4 hooks reference set (WETH/WstETH wrapper hooks) — study pattern

- **Exact capability:** Audited reference hooks that wrap and unwrap assets through a v4 pool at a 1:1 or dynamic exchange rate with zero fees, including a routing companion for quoter simulation.
- **Source protocol/repo:** Uniswap `v4-hooks-public`, the official hook contracts maintained by Uniswap Labs.
- **Primary sources:**
  - https://github.com/Uniswap/v4-hooks-public
- **License:** MIT. The repository states contracts are covered under the MIT License.
- **License verdict:** EXACT-CODE ALLOWED under MIT with notice. Value here is as a correctness reference for hook accounting, not as a Troy feature to ship unchanged.
- **Evidence of benefit (date checked 2026-12-01):** The repository lists Ethereum deployments with commit hashes and an OpenZeppelin audit dated 04/24/2025 for the WETH hook. Deployment plus named audit is primary recognition.
- **Elysium/Troy fit:** Medium. Wrapper hooks matter if Troy pools pair wrapped or staked assets. The accounting patterns (custom deltas, settlement) inform Candidates 2 and 3.
- **Remake path:** Study the accounting flow, then write original hooks with Troy-specific fee and mandate logic. Reuse MIT utility structure only with repo notice retained.
- **Blockers:** None for study. Production hooks still need independent review.

### 12. BLOCKED — Uniswap v4 core fork

- **Exact capability:** Singleton PoolManager with flash accounting and hook lifecycle. This is the substrate Candidates 2, 3, 6, and 11 attach to.
- **Primary sources:**
  - https://github.com/Uniswap/v4-core/blob/main/licenses/BUSL_LICENSE
  - https://gov.uniswap.org/t/executed-establish-uniswap-v4-licensing-process/25443/1
  - https://support.uniswap.org/hc/en-us/articles/33829751588109-Uniswap-v4-licensing
- **License:** Business Source License 1.1. Change date is the earlier of 2027-06-15 or a date set at the license-date ENS record; official governance and support records state conversion to MIT after that date. Commercial or production use before then requires an Additional Use Grant or commercial license.
- **License verdict:** BLOCKED for production fork. Permitted paths: (a) deploy hooks against an existing PoolManager deployment, (b) seek a grant through Uniswap governance (outreach — requires Israel approval, not done here), (c) wait for the change date, (d) write an original AMM with hook-like callbacks.
- **Evidence (date checked 2026-12-01):** The governance record states the licensing-process proposal passed and was executed as Proposal #85 on May 5, 2025, and that the DAO saw no reason for early MIT transition at that time. One forked license copy found in search stated a GPL change license; official records stating MIT take precedence, and the discrepancy is flagged here rather than silently resolved.
- **Elysium/Troy fit:** Substrate decision. Path (a) is fastest and license-clean. Path (d) is the sovereignty option and the largest build.
- **Blockers:** Israel decision on substrate path. No v4 core code is copied in any tokens-only work.

### 13. BLOCKED for exact code — Aave V3 risk engine pattern

- **Exact capability:** Lending-market risk parameters, isolation-style containment, and rewards control. Included because contributor forks often borrow its risk discipline; Troy is not a lending protocol today.
- **Primary sources:**
  - https://aave.com/docs/resources/code-licensing
- **License:** Aave V3 smart contracts are Business Source License 1.1 with an Additional Use Grant that excludes migrating users or funds away from the Aave ecosystem and parties that deployed a competing fork within the preceding four years; converts to MIT by March 6, 2027 per Aave docs. GHO is MIT; interfaces required for integration are MIT.
- **License verdict:** BLOCKED for exact code. Concept study only (parameter discipline, fail-closed oracles, caps). Any future Troy lending surface is an original build.
- **Evidence (date checked 2026-12-01):** Aave's own licensing page enumerates per-component licenses, which is the authoritative record relied on here.
- **Elysium/Troy fit:** Low now. Revisit only if Israel directs a lending surface.
- **Blockers:** License restriction plus product-fit gap. No action.

---

## Cross-cutting blockers and decisions owed

1. **Substrate path (Israel decision):** hooks on a deployed v4 PoolManager vs original AMM. Everything in Ranks 2–7 depends on this.
2. **Numbers that stay PROPOSAL until Israel locks them:** bonding-curve graduation target and fee shares, LBP weight schedules, revenue-split portions beyond the locked world-ticket surface, points multipliers, airdrop eligibility and sweep destination, ve-lock emission schedule.
3. **Budget blockers (named, not hidden):** independent security reviews for hooks, weighted math, and the mandate guard; hosted indexing/query fees; bundler/paymaster operations. Tokens-only work proceeds in SIM until each is funded or waived by Israel.
4. **Verification blockers:** contract addresses and ABIs must be verified before any read is trusted; unverified reads return `unknown`. Hook address mining must be proven in tests before deployment is discussed.
5. **Name-collision risk:** public Elysium L2 launchpad docs describe a Kinetiq rollup (Chain ID: 99901). Do not conflate it with Israel's Elysium in any external-facing material.
6. **License hygiene:** MIT reuse keeps notices in the repo; GPL/BUSL code is never copied into Shaddai originals; LGPL Safe is integrated, not relicensed. Every future build lane must re-check the license file at the pinned commit, not this catalog summary.

## What was not verified

- No star counts, TVL, volume, or revenue figures are asserted as proven benefit except the Merkle-distribution cohort scale from Uniswap governance records. The OpenZeppelin hooks star/fork counts are secondary leads.
- Launchpad implementation licenses (Pina, ONTRENCH) were not verified; both are treated as pattern leads only.
- Defender platform status was not re-verified against a current primary status page; the sentinel pattern is remade regardless.
- No contract was deployed, no transaction was sent, and no external party was contacted in this research pass.
