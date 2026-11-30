# Troy Mandates

**Status: live on Elysium mainnet since 2026-11-30. Not audited.** MandateFactory `0x6f043507729D617c78235dE20Bd4812b44be5E46` (block 13,725,752, protocol fee 0).

Bots and agents already trade on Elysium, but today a user has two choices: hand the bot a
private key (it can take everything), or don't use it. A Troy Mandate is the third option. The
user deposits funds into an account they own and names an **agent** address. The agent can trade
the account's funds, only through Uniswap v4 pools the owner allowed, only inside limits the
contract checks on every trade. It can never withdraw. Funds leave only to the owner.

Code: `src/mandates/` (`MandateFactory`, `MandateAccount`, `IMandate`).
Tests: `test/mandates/`. Dry-run deploy: `script/mandates/DeployMandates.s.sol`.
Agent example: `server/mandates/agent_example.py`.

## Design

- **One contract per mandate.** `MandateFactory.create()` deploys a `MandateAccount` owned by
  the caller (CREATE2, salt = owner + index). A per-user contract was chosen over one shared
  contract with internal ledgers because the funds of each mandate are then physically separate:
  a bug or a bad token in one account cannot touch another, balances are the plain token
  balances (no internal accounting to get wrong), and the account can later hold its own
  HyperCore account (see the extension point below). The cost is one deployment per user
  (about 4.4M gas, a one-off).
- **The factory holds only the protocol fee**: `feeBps` (0 by default, hard cap 10 bps) and the
  `treasury`, settable by the protocol owner. The PoolManager and the oracle are immutable in
  the factory and in every account; nobody can switch the oracle under a live account.
- **Agent trades** go `account.swap(...)` or `account.swapPath(...)` -> `PoolManager.unlock` ->
  `unlockCallback` -> `PoolManager.swap` per hop -> the account pays exactly what it owes and
  takes the output to itself. No approvals are ever given (tokens are paid with
  `sync/transfer/settle`), and every `take` goes to the account itself, or the fee to the treasury.

## The limits and how each is enforced

All limits are per account and set by the owner (`setLimits`, `setToken`, `setPool`). They are
checked inside the agent's own transaction; a failed check reverts the whole trade.

| Limit | How it is enforced |
|---|---|
| Only the agent trades | `msg.sender == agent`; `revoke()` or `setAgent(0)` stops it in the same block. |
| Allowlisted tokens | Every currency on the path must be `allowed` (`setToken`). |
| Allowlisted pools | Every hop's `PoolKey` must hash to an allowlisted `PoolId` (`setPool`), so fee tier and hook are pinned. Up to 3 hops, each continuing from the last output, no currency twice. |
| Max notional per trade | USD 1e6. Notional = input at the oracle price, or output if the input has no price. Rounded up. |
| Max notional per rolling day | 24 one-hour buckets (packed in 6 slots). A trade counts for 24 hours at one-hour resolution. Whole-dollar granularity, rounded up. |
| Max slippage vs Troy Oracle | When both ends of the trade have a price (a Feed asset or a Stable): fair = amountIn x pxIn / pxOut (decimals adjusted); the account must receive at least fair x (1 - maxSlippage) **after** the protocol fee. A stale price (older than 30 s on PoseidonFeed) reverts `OracleStale`. Pool fees count inside the slippage budget. |
| Pools with no oracle price on a side | Refused unless the owner opted in for that pool (`unpricedOk`). Such trades are capped per trade (`maxUnpricedUsd`, the smallest cap on the path), still count toward the trade and daily caps, and are protected by the agent's own `minOut`. A trade with no priced end at all is refused (`NoPrice`). |
| Drawdown halt | Account value = every listed priced token at the oracle price (unpriced tokens count as zero). Before a trade: if value < high-water mark x (1 - maxDrawdown), the account is **halted** and the call returns 0 without trading, so the halt sticks. After a trade: a trade that would cross the line reverts. Anyone (a keeper, the Troy MCP) can call `checkHalt()`. Only the owner can `resetHalt()`; the mark then re-anchors at the next check. |
| High-water mark | Starts when the mandate starts (`setAgent`, or turning drawdown on), rises with value at each check, and is rescaled by value-after / value-before on owner deposits and withdrawals so moving money in or out never looks like profit or loss. If prices are stale during a withdrawal, the mark re-anchors at the next check instead. |
| Expiry | `block.timestamp > expiry` reverts. The default (0) means a fresh account cannot trade until limits are set. |
| Cooldown | Optional seconds between agent trades. |
| Deadline / minOut | The agent's own guards, checked too. |
| Pause | `setPaused(true)` stops the agent; nothing else. |

The owner can always `withdraw`, `withdrawAll` and `deposit`, also while paused, halted, expired,
or with the oracle down. Value reads in those paths use a non-reverting static call, and
`unlistToken` removes a misbehaving token without calling it.

**Worst case with a hostile agent**, inside one day: about `maxDailyUsd x maxSlippageBps` for
priced trades (it can trade at the edge of the slippage band, or sandwich itself up to that
edge), plus up to `maxUnpricedUsd` per unpriced trade if the owner opted in to such pools, and
never more than the drawdown line before it halts.

## Trust model

| Party | Can | Cannot |
|---|---|---|
| Owner | Everything: withdraw, set agent, limits, tokens, pools, pause, reset halt. Fixed at creation. | n/a |
| Agent | Exact-input swaps of the account's funds back into the account, within the limits. | Withdraw, approve, change config, call the callback, move funds anywhere else. |
| Protocol owner (factory) | Set the fee (0 to 10 bps of output) and the treasury. | Touch accounts, change the oracle or PoolManager, raise the fee above 10 bps (the account caps it again). |
| Troy Oracle (PoseidonFeed) pusher | Post prices, bounded by the feed: 5% per push, 20% per 5 min. | Anything in the account. A pusher colluding with an agent could open the slippage window by those bounds; the per-trade, daily and drawdown caps still hold. |
| Pool hooks | Whatever the owner-allowlisted pool's hook does. The account never pays more than `amountIn`, intermediate hops must not leave a debt, and priced trades still need the oracle floor. | |

Other assumptions: a `Stable` token is priced at exactly $1 (a depeg is not detected);
fee-on-transfer tokens simply fail to settle; native HYPE is `address(0)`.

## Events (audit trail for the dashboard and the Troy MCP)

`AgentSet`, `Revoked`, `LimitsSet`, `TokenSet`, `TokenUnlisted`, `PoolSet` (with the full key),
`PausedSet`, `Deposited`, `Withdrawn`, `Halted(value, highWater)`, `HaltReset`, `HighWaterSet`,
and per trade:

```
Trade(agent, tokenIn, tokenOut, amountIn, amountOut /* net */, protocolFee,
      fairOut /* 0 if unpriced */, pxIn, pxOut /* 1e8 */, notionalUsd /* 1e6 */, hops)
```

Factory: `AccountCreated(owner, account, index)`, `FeeSet`, `ProtocolOwnerSet`.

## How an agent (or the Troy MCP) uses it

1. Read state: `agent()`, `paused()`, `halted()`, `limits()`, `dailyUsedUsd()`,
   `accountValue()`, `highWater()`, `tokenCfg(token)`, `poolCfg(poolId)`.
2. Price the trade: `fairOut(tokenIn, tokenOut, amountIn)` gives the oracle-implied output.
   Set `minOut` just inside `fairOut x (1 - maxSlippage)`.
3. Simulate with `eth_call` from the agent address; a revert names the rule (`SlippageVsOracle`,
   `DailyLimit`, `OracleStale`, ...).
4. Send `swap(key, zeroForOne, amountIn, minOut, deadline)` or
   `swapPath(tokenIn, keys[], amountIn, minOut, deadline)` signed by the agent key.

Owner setup is one transaction with `multicall`: `setAgent`, `setLimits`, `setToken` for each
token (HYPE = Feed asset 159, USDC = Stable), `setPool` for each pool.

## Extension point: HyperCore orders through TroyGate

The account's agent checks are split so another venue can reuse them unchanged:

- `_agentGate(deadline)`: agent, pause, halt, expiry, deadline, cooldown;
- `_consumeDaily(usd, max)`: the one rolling daily budget, shared across venues;
- `_drawdownPre` / `_breach`: the halt rule over `accountValue()`.

After Elysium's HyperCore write upgrade, a `coreOrder(asset, isBuy, sz, limitPx, deadline)`
agent function would: run `_agentGate`, price the order at the oracle (`sz x px`), check the
per-trade cap and `_consumeDaily`, then call `TroyGate.order(...)` with **this account as the
TroyGate operator**. The owner writes the TroyGate mandate over the account's HyperCore account
(max order size, position incl. in-flight, drawdown, expiry, builder fee), so HyperCore orders
are checked twice: once here (the same daily USD budget as swaps), once by TroyGate and its
registrar. `accountValue()` would add the HyperCore account value from the read precompile
(`ICoreRead.accountValue`) so one drawdown line covers both venues. Withdrawals from HyperCore
would go to the account (never elsewhere), keeping "funds only leave to the owner". Nothing of
this is built; it changes only `MandateAccount` and needs the real HyperCore ABI.

## Tests

```sh
export FOUNDRY_SRC=src/mandates FOUNDRY_TEST=test/mandates FOUNDRY_SCRIPT=script/mandates
forge test --out out-mandates --cache-path cache-mandates --no-match-path "test/mandates/MandateFork.t.sol"
forge test --out out-mandates --cache-path cache-mandates --match-path test/mandates/MandateFork.t.sol \
  --fork-url https://rpc.elysium.kinetiq.xyz -vv
forge script script/mandates/DeployMandates.s.sol --out out-mandates --cache-path cache-mandates \
  --fork-url https://rpc.elysium.kinetiq.xyz      # dry run; refuses --broadcast
```

- `MandateAccount.t.sol`: every limit, revoke, expiry, halt and reset, owner exits while
  halted / paused / expired / with a stale oracle, the fee, the factory, gas.
- `MandateFuzz.t.sol`: a fuzz that any agent trade (random size, direction, minOut, pool pushed
  by a third wallet, oracle 55 to 75) either reverts with nothing moved or costs at most
  `maxSlippage x notional` at the oracle; a fuzz that non-owner calls move nothing; an invariant
  run where a handler mixes agent trades, attempts to take funds, pool moves and oracle moves.
- `MandateFork.t.sol`: Elysium mainnet, the hookless HYPE/USDC 0.3% pool, the live Troy Oracle:
  an accepted sell and buy, a sell refused for slippage after the oracle moves 3%, a refusal
  on a stale oracle, and the owner withdrawing everything.

## Before a mainnet launch

- External audit (the account holds user funds; the callback, path walk and drawdown logic are
  the review focus).
- Decide the fee and treasury, and the protocol owner (multisig).
- `MandateFactory` runtime is ~23.5 KB, close to the 24 KB limit: any growth in the account
  needs a clone-based factory (EIP-1167 + initializer) instead of `new`.
- Stable-coin pricing: decide whether USDC should be priced by a feed asset instead of $1.
- The oracle is a keeper-fed bridge today; plan for the native precompile (new factory).
- Website flow (create + multicall setup), a dashboard reading the events, and the MCP tool.
- Monitoring: a keeper calling `checkHalt()` on accounts whose agents are idle.
