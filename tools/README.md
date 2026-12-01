# Shaddai read-only tools for Troy on Elysium

**Know before you trade.** A small set of dependency-free Node tools that check whether a Troy mandate, a price read, and a paper intent are actually sound — and say `unknown` out loud when they cannot prove it.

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
node tools/shaddai-connection-proof.js        # live, read-only RPC
```

## Safety posture

- Read-only RPC surface: chain ID, code presence, calls, and logs — nothing that moves value.
- Paper readiness is paper only. There is no order path in this code.
- Staleness, deviation, caps, expiry, and revocation are all hard gates with named blockers, so a refusal always says why.

## License

The tools in this directory are original work contributed for use in this fork. The upstream protocol code in this repository remains under its own license terms.
