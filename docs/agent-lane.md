# Troy agent lane

**Status: live on Elysium mainnet since 2026-11-30. Not audited.** AgentLaneHook
`0x98e560081FE827BB718160a0fe5530E87331E0C4` (block 13,752,951). Launch pool: native HYPE / USDC,
dynamic fee, tick spacing 60, pool id `0x2743577ab78918a7e42c7a437690b5099f3c4eb00f829619cdd5467920a49844`.
Live config: base fee 0.30%, agent fee 0.15%, capture 50% of the gap beyond the base fee, calm 0.20%,
max fee 10%, guard off, Troy cut 20% of the surcharge.

The agent lane is a Uniswap v4 dynamic-fee hook. Swaps that come from a Troy Mandates account pay
a lower fee, for example 0.15% where everyone else pays 0.30%. Poseidon-style protection still
applies to everyone: a trade that closes a gap to Troy Oracle's Hyperliquid price pays the gap
surcharge, whoever sends it.

Code: `src/agentlane/AgentLaneHook.sol`. Tests: `test/agentlane/`. Scripts: `script/agentlane/`.

## Why it helps

- **Agents and their users** trade at half the pool fee. The account's onchain limits (pool and
  token allowlists, per-trade and daily caps, slippage against Troy Oracle, drawdown halt) apply
  to every trade, so this flow comes from users' mandates and not from searchers.
- **LPs** get flow that rarely carries information and that the oracle checks. Stale-price
  arbitrage still pays the full base fee plus the surcharge.
- **Projects** can point their bots at a pool where any Troy Mandates account is a first-class
  customer, with no whitelist to maintain.

## Fee rule (pips; 3000 = 0.30%)

| Situation | Fee |
|---|---|
| Oracle stale or missing | `baseFee` for everyone. No discount, no surcharge, no guard. A swap is never blocked. |
| The swap closes a gap wider than both `calmBps` and the base fee | `baseFee + captureBps x (gap - baseFee)` for everyone, capped at `maxFee` |
| Verified mandate account, any other swap | `agentFee`, except a swap that closes a gap wider than `agentFee` itself, which pays `baseFee` |
| Anyone else | `baseFee` |

Troy's cut is `cutBps` (20% at most) of the **surcharge only**, never of the base or agent fee. It
is taken in `afterSwap` from the unspecified side as ERC-6909 claims. LPs keep the rest.

Oracle guard (optional, `guardBps`, off by default): it refuses a swap that leaves the pool more
than `guardBps` from the oracle **and** further from it than before (or on the other side of it).
Swaps that bring the pool back are always allowed. Minimum 0.5%. Switching it on for a live pool
waits for the 1-day delay.

## How a mandate account is recognised

`MandateAccount` calls `PoolManager.unlock` and then `PoolManager.swap` itself, so the `sender`
the hook sees is the account contract. The hook asks the **pinned, immutable** live factory
(`0x6f043507729D617c78235dE20Bd4812b44be5E46`) `isAccount(sender)`. The factory writes that
mapping only inside `create()`, for the contract it has just deployed with `new MandateAccount`.

- A contract that only claims to be an account (same `factory()` and `owner()` views) is not in
  the mapping, so it pays the base fee (tested).
- An identical factory deployed by someone else is not the pinned one, so its accounts pay the
  base fee (tested).
- An account's owner wallet and agent wallet are not accounts either. Only swaps executed by the
  account contract qualify, and only its agent can trigger them, inside its limits.
- If the read fails (a gas-capped static call), the answer is "no" and the swap pays the normal
  fee.

Anyone can create a mandate account and name themselves as its agent, so the lane is open to
anyone willing to trade through a limited account. That is intended. The gap rule is what stops
it from becoming a cheap arbitrage route.

## Owner powers (and their limits)

| Power | Bound |
|---|---|
| `setConfig` per pool | `agentFee <= baseFee <= 1%`, `maxFee <= 10%`, `captureBps <= 90%`, `calmBps <= 5%`, guard 0 or 0.5% to 50%. Decimals are read from the tokens. On a live pool the asset, side and decimals are fixed. A change that only lowers fees or loosens the guard applies at once. Anything else waits 1 day, then anyone can apply it. `cancelConfig` drops it. |
| `setTreasury` | Troy cut <= 20% of the surcharge. It changes only the LP/Troy split, never what a swapper pays. |
| `setOwner` | Hand over, or renounce with the zero address. |
| Cannot | Change the factory or the oracle (immutable), touch funds, block swaps (apart from the opt-in guard), or charge above the hard caps. |

## Risks

- **Feed lag.** The gap is measured against Troy Oracle, which is pushed and runs up to 30 s
  behind Hyperliquid. An agent that sees a Hyperliquid move before the feed does can trade it at
  the lane fee: the profit threshold drops from 30 bps to 15 bps. This lane has no Poseidon v2
  opening charge.
- Pusher trust is the same as for Poseidon and Mandates (bounded by the feed's step and window
  caps).
- Anyone can initialise a configured pool at any price. The launch script initialises at the
  oracle price straight away.
- Not audited.

## Tests

```sh
export FOUNDRY_SRC=src/agentlane FOUNDRY_TEST=test/agentlane FOUNDRY_SCRIPT=script/agentlane
forge test --out out-lane --cache-path cache-lane --no-match-path "test/agentlane/*Fork*"
forge test --out out-lane --cache-path cache-lane --match-path test/agentlane/AgentLaneFork.t.sol \
  --fork-url https://rpc.elysium.kinetiq.xyz -vv
forge script script/agentlane/DeployAgentLaneLive.s.sol --out out-lane --cache-path cache-lane \
  --fork-url https://rpc.elysium.kinetiq.xyz --sender <owner>     # dry run
```
