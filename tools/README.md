# Elixir — Shaddai tools for Troy on Elysium

**Elixir: know before you trade.** A small set of dependency-free Node tools from Shaddai that check whether a Troy mandate, a price read, and a paper intent are actually sound — and say `unknown` out loud when they cannot prove it.

No keys. No signing. No execution. Every tool is read-only or prepare-only, and every check fails closed: missing, stale, or inconsistent data blocks, it never passes quietly.

## Try it in 30 seconds

```sh
node tools/examples.js
```

No install step, no network. You will see a mandate graded, a paper intent checked against its caps, a price bundle corroborated across three sources, and a missing-data case correctly refused.

## The tools

| Tool | Question it answers |
| --- | --- |
| `shaddai-mandate-health.js` | Is this mandate complete, capped, unexpired, and unrevoked — and is a paper intent inside its limits? |
| `shaddai-oracle-freshness.js` | Is this price fresh, block-anchored, and in agreement across spot, TWAP, and a second source? |
| `shaddai-connection-proof.js` | Is the Elysium endpoint really chain 99901, and is code actually deployed at the Troy addresses? |
| `shaddai-read-roundtrip.js` | Do the oracle, price-history, and agent-lane reads survive a block-pinned round-trip against live chain state? |
| `shaddai-lane-quote.js` | What does the mandate lane actually save versus the public fee on this trade size? |
| `shaddai-builder-fee.js` | Is this builder eligible to earn a fee, and is the requested fee inside every cap? |
| `shaddai-mandate-risk.js` | How much leverage is really on, how far is liquidation, and is today's budget spent? |
| `shaddai-twap-planner.js` | How should this order be sliced over time so no slice moves the market too far? |
| `shaddai-dynamic-fee.js` | What directional fee would this pool quote after the recent price moves? |
| `shaddai-feed-monitor.js` | Is this oracle feed live — fresh heartbeat, tight deviation, tight confidence? |
| `shaddai-hook-registry.js` | Is this hook registry entry structurally valid for Elysium? (Valid is not the same as safe.) |
| `shaddai-lane-eligibility.js` | May this mandate account use the agent lane for this action, inside its remaining budget? |
| `shaddai-alert-router.js` | Which of these blockers should page, at what severity, and which repeats should cool down? |
| `shaddai-launcher-liquidity.js` | Is this launcher depth mandate paper-ready — capital, range, IL budget, exit cost all proven? |
| `shaddai-buyback-burn-planner.js` | How does this budget split across liquidity/buyback/burn without breaching a cap or claiming price support? |
| `shaddai-launchpad-readiness.js` | Is this launchpad integration actually ready — pool, fees, mandates, oracle, disclosure, license? |
| `shaddai-revenue-airdrop/` | How does this revenue pool split, and what would a holder airdrop plan look like — paper only? |
| `shaddai-pump-rewards/` | Can already-received Pump.fun rewards route into a Troy mandate plan under the Laws — paper only? |
| `elixir-mandate-guard/` | Is this session-key mandate guard config safe — scoped, capped, expiring, revocable? |
| `elixir-points/` | What points accrued this epoch, and what would the Merkle distribution plan be — paper only? |
| `elixir-launch-curves/` | How would this bonding-curve graduation or LBP weight path behave — simulated, never launched? |
| `shaddai-lane-fee-compare.js` | How does the mandate-lane saving scale across trade sizes, and which proven pool is cheapest? |
| `shaddai-twap-window.js` | Is this TWAP window actually covered — anchored, gap-checked, and fresh — before its average is quoted? |
| `shaddai-code-presence.js` | Is code really deployed at these addresses on chain 99901, at the sizes that were verified? |
| `shaddai-freshness-grade.js` | What is the honest grade for this bundle of reads, and which read is closest to going stale? |

## Live proof, not promises

The read-roundtrip verifier was run against live Elysium state at block 14794725 (2026-12-01):

- Oracle price — **proven**: HYPE spot read fresh, second reader in agreement.
- Price history / TWAP — **proven**: 3600s TWAP within 5 bps of the live oracle.
- Agent-lane pricing — **proven** as a config read: mandate fee 1500 pips vs public 3000 pips.
- Mandate account — **unknown, on purpose**: no mandate account exists onchain yet, so the tool refuses to claim the read instead of inventing one.

That last line is the point of this toolkit: a failed check reads `unknown`, never `safe`.

## Run the tests

```sh
node tools/shaddai-mandate-health.test.js     # 12 checks
node tools/shaddai-oracle-freshness.test.js   # 12 checks
node tools/shaddai-read-roundtrip.test.js     # 15 checks
node tools/shaddai-lane-quote.test.js         # 10 checks
node tools/shaddai-builder-fee.test.js        # 14 checks
node tools/shaddai-mandate-risk.test.js       # 11 checks
node tools/shaddai-twap-planner.test.js       # 12 checks
node tools/shaddai-dynamic-fee.test.js        # 8 checks
node tools/shaddai-feed-monitor.test.js       # 8 checks
node tools/shaddai-hook-registry.test.js      # 10 checks
node tools/shaddai-lane-eligibility.test.js   # 10 checks
node tools/shaddai-alert-router.test.js       # 8 checks
node tools/shaddai-launcher-liquidity.test.js # 27 checks
node tools/shaddai-buyback-burn-planner.test.js # 21 checks
node tools/shaddai-launchpad-readiness.test.js # 19 checks
node --test tools/shaddai-revenue-airdrop/test/*.test.js # 37 checks
node --test tools/shaddai-pump-rewards/test/*.test.js # 18 checks
python3 -m unittest discover -s tools/elixir-mandate-guard -p 'test_*.py' # 34 checks
node --test tools/elixir-points/test/*.test.js # 44 checks
node --test tools/elixir-launch-curves/test/*.test.js # 36 checks
node tools/shaddai-lane-fee-compare.test.js   # 12 checks
node tools/shaddai-twap-window.test.js        # 13 checks
node tools/shaddai-code-presence.test.js      # 13 checks
node tools/shaddai-freshness-grade.test.js    # 13 checks
node tools/shaddai-connection-proof.js        # live, read-only RPC
```

## Safety posture

- Read-only RPC surface: chain ID, code presence, calls, and logs — nothing that moves value.
- Paper readiness is paper only. There is no order path in this code.
- Staleness, deviation, caps, expiry, and revocation are all hard gates with named blockers, so a refusal always says why.
- Labels are earned, not claimed: `LIVE` requires a block anchor and a fresh timestamp, dated evidence is `SNAPSHOT`, and local computation over caller-supplied records is `SIM`.

## License

The tools in this directory are original work contributed for use in this fork. The upstream protocol code in this repository remains under its own license terms.
