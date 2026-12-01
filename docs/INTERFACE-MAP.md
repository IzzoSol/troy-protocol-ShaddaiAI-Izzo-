# Troy / Elysium interface map

Status labels: **PROVEN** means evidence ran; **LOCAL/SIM** means local logic or injected data only; **FAIL-CLOSED** means the surface returns `unknown`/blocked until stronger proof exists.

| Shaddai component | Troy/Elysium interface | Connection | Proof state |
|---|---|---|---|
| `troy-bridge.verifyConfig` | Required config: oracle address, mandate factory, lane hook, ABIs, MCP endpoint, explorer check | Gate for every bridge read | PROVEN fail-closed in `test:troy` |
| `troy-bridge.oraclePrice` | PoseidonFeed `oraclePx/markPx/fresh/ticks` (MIT interface) | Bridge still injected-feed; verifier proves live read | PROVEN round-trip 2026-12-01 (block 14794725); bridge wiring still SIM |
| `troy-bridge.twap` | PriceHistory `coreFeedId/getFeed/latestPrice/twap` | Bridge still injected points; verifier proves live read | PROVEN round-trip 2026-12-01; bridge wiring still SIM |
| `troy-bridge.mandateStatus` | MandateFactory + MandateAccount reads | Supplied mandate record only | FAIL-CLOSED; factory linkage proven, zero mandate accounts exist onchain |
| `troy-bridge.laneQuote` | AgentLaneHook `configs/isMandateAccount` | Claim-based quote in bridge; verifier reads onchain config | PROVEN config read 2026-12-01 (1500 vs 3000 pips); bridge wiring still SIM |
| `troy-bridge.checkMandate` | Mandate controls: revoke, expiry, pool allowlist, caps, slippage, drawdown, no withdrawal | Pure checks over supplied records | PROVEN locally in `test:troy` |
| `troy-bridge.prepareIntent` | Mandate execution boundary | Prepares unsigned intent + receipt draft only | PROVEN prepare-only in `test:troy` |
| `zerox-troy-paper.marketRead` | Oracle + TWAP + mandate + lane quote | Fails closed if any read is unknown | PROVEN fail-closed + SIM classification in `test:troy` |
| `zerox-troy-paper.paperIntent` | Paper desk over mandate checks | Paper-only; blocked on unknown reads | PROVEN paper-only in `test:troy` |
| `shaddai-mandate-health.assessMandateHealth` | Mandate record + oracle freshness | New original Scout/Laws extension | PROVEN locally: 12/12 mandate-health tests |
| `shaddai-mandate-health.assessPaperIntentReadiness` | Mandate record + paper intent + oracle | Adds completeness/freshness/cap-order checks before paper readiness | PROVEN locally; agrees with bridge on clean intent |
| `shaddai-mandate-health.validateAddressBook` | Elysium chain 99901 + Troy address book | Static consistency check | PROVEN locally against bridge constants and verified record |
| `shaddai-connection-proof` | Elysium RPC `eth_chainId`, `eth_getCode` | Read-only RPC proof | PROVEN 2026-12-01: chain 99901; bytecode present for 4 checked addresses |
| `shaddai-read-roundtrip` | PoseidonFeed, PoseidonFeedReader, PriceHistory, MandateFactory, AgentLaneHook via `eth_call`/`eth_getLogs` | Block-pinned ABI round-trips, fail-closed per link | PROVEN 2026-12-01: oracle, PriceHistory/TWAP, lane; mandate account unknown (none exist) |

## Address book

Source: `~/workspace/troy-elysium-fork-2026-12-01/verified-addresses.json`, read from `troy-protocol/troy-protocol` README on 2026-12-01.

- Chain: Elysium, chain ID 99901, RPC `https://rpc.elysium.kinetiq.xyz`.
- Bytecode-checked by `eth_getCode`: HermesHook, MandateFactory, AgentLaneHook, PriceHistory.
- Repo-published but not bytecode-checked in the base pass: PoseidonFeed, PoseidonHook, WallsLocker, PoseidonFeedReader, Uniswap v4 PoolManager.

## Missing proof before any LIVE label

1. ~~Verified ABIs for oracle, PriceHistory, mandate, and lane reads.~~ Done 2026-12-01 from Troy's MIT interface files and documented read surface.
2. ~~One oracle price round-trip against chain state.~~ Done 2026-12-01 (block 14794725).
3. ~~One TWAP/PriceHistory method round-trip.~~ Done 2026-12-01 (discovered CoreOracle feed, minInterval 15).
4. One mandate account read round-trip — blocked on existence: zero `AccountCreated` logs; no mandate account exists to read.
5. ~~One agent-lane quote round-trip.~~ Done 2026-12-01 (onchain pool config read; gap surcharge not quoted).
6. Bridge wiring: production reads stay SIM until `troy-bridge` consumes these proven reads behind its config gate.
7. Audit/operator/jurisdiction review for any live step.
