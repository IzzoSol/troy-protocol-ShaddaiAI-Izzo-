# Troy price history

`src/oracle/PriceHistory.sol` — status: built and tested locally, **not deployed**.

## What it is

Elysium's EL1Read precompile will tell a contract what HyperCore says *right now*: oracle
price, mark price, funding. It keeps no history. Anything that needs an average over time
(a perp's settlement price, a funding swap, a lending market's collateral price) has to
build that history itself, and today each team does it with its own trusted keeper.

PriceHistory is that history as a shared contract. It stores Uniswap-v3-style observations
for three kinds of source:

| Feed kind | Source | Stored per observation | What you can read |
|---|---|---|---|
| `CoreOracle`, `CoreMark` | HyperCore price for an asset index, via the reader adapter | price × seconds, tick × seconds | arithmetic TWAP, geometric TWAP, latest |
| `CoreFunding` | HyperCore hourly funding rate for an asset index | rate × seconds | funding accrued since a time, average rate |
| `Pool` | a Uniswap v4 pool's current tick, read from PoolManager storage | tick × seconds | geometric TWAP, latest, basis against a HyperCore feed |

There is no owner, no admin, no upgrade and no fee. Anyone can create a feed, anyone can
`poke` it, any contract can read it. A poke carries no data: the contract reads the source
itself, so it does not matter who calls it.

Feed ids are deterministic and include every setting that changes what a feed records:

```
feedId = keccak256(abi.encode(kind, key, uint16 minInterval, uint24 maxTickMove))

key          = bytes32(uint256(assetIndex)) for HyperCore feeds, the PoolId for pool feeds
minInterval  = minimum seconds between two observations (1 = the plain feed)
maxTickMove  = pool feeds only: cap on the tick change per observation (0 = none; always 0 for HyperCore feeds)
```

`coreFeedId(kind, asset)` and `poolFeedId(poolId)` give the id of the plain feed
(`minInterval = 1`, `maxTickMove = 0`). `coreFeedIdWith(kind, asset, minInterval)` and
`poolFeedIdWith(poolId, minInterval, maxTickMove)` give the others. One asset or pool can
have several feeds side by side; they share nothing.

## The two per-feed guards

Both are chosen when a feed is created, are part of its id, and can never be changed. The
plain feed has neither. Nobody decides for you: pick the feed whose trade-off you want, or
create it.

**`minInterval` (1 to 3,600 seconds).** A poke that arrives sooner than this after the
newest observation writes nothing.

- What it buys: the buffer always reaches back at least `(cardinality - 1) × minInterval`
  seconds, whoever pokes. On the plain feed someone poking every second leaves only
  `cardinality` seconds, so a guaranteed one-hour window costs 3,601 slots (about 80M gas);
  with `minInterval = 15` it costs 241 slots.
- What it costs: you cannot force a fresh sample. Poke-then-read can return a sample up to
  `minInterval - 1` seconds old, and whoever pokes first in an interval picks the moment
  that gets recorded. Set `maxAge >= minInterval` or every read will revert as stale.
- On a pool feed it also guarantees a pushed sample (limit 3 below) that many seconds of
  weight, because nobody can overwrite it sooner. Use it on pool feeds only together with
  `maxTickMove`.

**`maxTickMove` (pool feeds, 1 to 887,272 ticks; 100 ticks is about 1%).** The recorded tick
moves at most this far from the previous recorded tick per observation.

- What it buys: swap, poke, swap back in one transaction moves the record by `maxTickMove`
  at most, instead of by whatever the attacker can afford to push. Pushing the record
  further needs the false price held across several observations, which exposes the
  attacker to arbitrage like any TWAP attack.
- What it costs: a real move larger than the cap is recorded over several pokes
  (`move / maxTickMove` of them). Until then the feed is fresh by `maxAge` but behind the
  pool. `isTruncated(feedId)` is true while that is the case; check it if a lagging price
  can hurt you. `latest` on such a feed is the recorded tick, not the pool's.
- The first sample, at creation, has nothing to be capped against. A feed created while
  the pool is pushed starts wrong and needs `error / maxTickMove` pokes to converge. Create
  the feed in a quiet moment (or in the transaction that initializes the pool) and check
  `isTruncated` before the first use.

Suggested starting points, not rules: HyperCore feeds `minInterval` 1 to 15; pool feeds for
pricing `maxTickMove` 50 to 500 with `minInterval` 1; the plain pool feed for analytics and
for anything already wrapped in `twapGuarded`.

## Integrating

```solidity
import {PriceHistory} from "troy/src/oracle/PriceHistory.sol";

contract MyPerp {
    PriceHistory immutable history;
    bytes32 immutable btcOracle;   // history.coreFeedId(PriceHistory.Kind.CoreOracle, BTC_INDEX)
    bytes32 immutable btcFunding;  // history.coreFeedId(PriceHistory.Kind.CoreFunding, BTC_INDEX)

    function settlementPrice() public returns (uint256 px1e8) {
        history.poke(btcOracle);                      // optional: refresh it yourself, ~26k gas; never reverts on a bad source
        return history.twapFresh(btcOracle, 15 minutes, 60); // reverts Stale if last poke > 60s ago
    }

    function fundingOwed(uint32 openedAt, int256 notional) public view returns (int256) {
        history.checkFresh(btcFunding, 120);
        // 1e18 = 100% of notional; positive = longs pay
        return notional * history.fundingSince(btcFunding, openedAt) / 1e18;
    }
}
```

One-time setup, by anyone:

```solidity
// plain feed (minInterval 1)
history.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC_INDEX, 1);
// or with a guard: at most one observation per 15s
history.createCoreFeedWith(PriceHistory.Kind.CoreOracle, BTC_INDEX, 15, 1);
// pool feed, one observation per second, record moves at most 100 ticks per observation
history.createPoolFeedWith(poolKey, 1, 100, 1);

history.grow(feedId, 3600);   // pay for the history you need; see "sizing" below
```

`grow` costs about 22k gas per slot, so a large buffer takes several transactions.

Reads:

| Call | Returns |
|---|---|
| `latest(feedId)` | last sample (value, tick, timestamp) |
| `latestPrice(feedId)` | last sample as a price |
| `twap(feedId, window)` | core feeds: arithmetic mean, 1e8. pool feeds: geometric mean, 1e18, decimals-adjusted currency1 per currency0 |
| `geoTwap(feedId, window)` | geometric mean (core: 1e8, about 1 bp resolution) |
| `twapTick(feedId, window)` | average tick, rounded down |
| `observe(feedId, secondsAgos[])` | raw cumulatives, for custom windows |
| `fundingSince(feedId, t)`, `avgFunding(feedId, window)` | funding accrued / average hourly rate, 1e18 |
| `age`, `isStale`, `checkFresh(feedId, maxAge)`, `twapFresh(feedId, window, maxAge)` | staleness |
| `isTruncated(feedId)` | capped pool feeds: the latest sample was capped and is not the pool's tick |
| `getFeed(feedId)` | the feed's settings (`minInterval`, `maxTickMove`, decimals) and latest sample |
| `basis(poolFeed, coreFeed, window, invert)` | pool TWAP against HyperCore TWAP, in bps (accurate to about 2 bps) |
| `twapGuarded(poolFeed, coreFeed, window, invert, maxBasisBps)` | pool TWAP, reverts if the basis is too wide |
| `oldestTimestamp(feedId)` | how far back the buffer currently reaches |

## Guarantees

- **Values come from the source, never from the caller.** `poke` takes only a feed id.
- **Nobody can change or delete history**, repoint a feed, pause it or upgrade the contract.
  The reader, the PoolManager and the source-lag limit are fixed at deployment.
- **At most one observation per feed per `minInterval` seconds**, and never more than one
  per second (so also at most one per block; on Orbit chains `block.number` is the parent
  chain's, so the rule is written on time).
- **A feed's settings never change.** `minInterval`, `maxTickMove` and the frozen decimals
  are written once at creation; a poke only writes the ring position and the latest sample.
- **The math is exact for the recorded series.** Averages are checked in fuzz tests against
  a reference that keeps every sample and integrates it directly.
- **A window that reaches before the buffer's oldest observation reverts** (`TooOld`). It
  never returns a partial average.
- **Bad readings are not recorded, and they do not revert the poke.** A zero price, a
  reader call that reverts or returns too little, a value that does not fit its type, or a
  reader whose HyperCore time is more than `maxSourceLag` away from the block's time (behind
  or ahead, so a millisecond timestamp is refused too) is skipped; `poke` returns false, the
  feed ages and your `maxAge` check catches it. `poke` reverts only for an unknown feed, and
  `pokeMany` skips those as well, so one bad feed never blocks a batch.
- **No call out of the contract can change state.** The reader, the PoolManager and token
  `decimals()` are all read with static calls; there is nothing to re-enter.

## Limits — read these before you rely on it

1. **It is a sampled history.** The value read at one poke is treated as the value until the
   next poke. Whatever happened between two pokes is not in the record. Accuracy is poke
   frequency. Always pass a `maxAge`.
2. **A gap holds the last value.** If nobody pokes for ten minutes, a window covering those
   ten minutes is the old price for ten minutes. `maxAge` only checks the newest observation;
   if you need to know there were no gaps inside the window, check `observe` points or run
   your own poker.
3. **Pool feeds can be sampled at a false price.** Unlike a Uniswap v3 pool or a v4 oracle
   hook, this contract cannot see the price "before the first swap of the block". Someone
   can swap, poke and swap back in one transaction for the cost of the swap fees, and that
   false sample stays in force until the next poke. An honest poke one second later limits
   it to one second of weight; no poke for a minute means a minute of weight. So for a pool
   feed: poke densely, use long windows, and pair it with a HyperCore feed through
   `twapGuarded` wherever one exists. Do not use a thinly poked pool feed alone to price
   collateral. HyperCore feeds do not have this problem; their value is attested by the
   sequencer and the caller cannot move it. A feed created with `maxTickMove` bounds the
   false sample to that many ticks (see "The two per-feed guards"). A pool with no
   liquidity in range can be moved for free, not just for swap fees.
4. **History is a number of observations, not a length of time.** Someone poking every
   second fills the ring in `cardinality` seconds. Sizing: to be sure a window of W seconds
   is always readable on the plain feed, grow it to at least W + 1 slots. The cap is 65,535
   slots, about 18 hours at one poke per second. A feed created with `minInterval = m` needs
   only W / m + 1 slots for the same guarantee.
5. **Funding is the time integral of the sampled rate**, not HyperCore's settled funding
   ledger. HyperCore settles hourly; this accrues continuously from whatever rate was read
   at each poke. Expect small differences from actual payments.
6. **Geometric values have tick resolution** (1 bp) and round down. Pool prices are
   geometric only; an arithmetic mean of a pool price depends on which token you quote in.
7. **A pool feed says nothing about which pool it is.** Feed creation is open, so check
   the PoolKey (tokens, fee, hook) behind a `PoolId` yourself. Token decimals are read once
   at creation and only affect the 1e18 price helpers; ticks are raw.
8. **`basis` assumes the pool's quote token is worth one dollar**, and both of its sides
   round down to a tick, so treat it as accurate to about 2 bps. `twapGuarded` does not
   check freshness; call `checkFresh` on both feeds as well.
9. **The HyperCore reader is an adapter over an ABI that is not published yet.** See below.
10. Timestamps are 32-bit (good until 2106).
11. **A reader that fails by burning gas costs the poker that gas.** A failing precompile
    usually consumes everything forwarded to it. The poke still returns false instead of
    reverting, but in a `pokeMany` the feeds after it get what is left (1/64). Drop such a
    feed from your batch until it reads again.
12. **Tokens without a working `decimals()`** (or with more than 36) cannot have a pool feed.
    Decimals are frozen at creation, so a token that later changes them gets wrong 1e18
    prices; `twapTick` is unaffected.
13. **The 1e18 pool price reverts on overflow** only near the top ticks when
    `decimals0 - decimals1 >= 21`, and rounds to 0 below 1e-18.

## The reader adapter and EL1Read

PriceHistory talks to `IHyperCoreReader` (`oraclePx`, `markPx`, `fundingRate`,
`coreTimestamp`), not to the precompile. `EL1ReadAdapter` maps that interface onto the
precompile. Today it is written against the same model as `src/interfaces/IElysiumCore.sol`:
prices 1e8, funding per hour in 1e-8, no timestamp (it returns `block.timestamp`, which
switches the source-lag check off).

`coreTimestamp` must be in seconds. PriceHistory accepts a sample only when it is within
`maxSourceLag` of `block.timestamp` on either side, so an adapter that passes HyperCore's
millisecond time through makes feed creation fail with `NoPrice` on day one instead of
quietly disabling the check. `maxSourceLag` is immutable: set it wider than any clock
difference you expect between the Elysium sequencer and HyperCore, because a wider gap
stops every HyperCore feed until it closes.

When the real ABI ships: rewrite the adapter, re-run the tests, then deploy. Because nothing
is upgradeable, an adapter mistake found after deployment means a new PriceHistory at a new
address. That is the price of having no admin key.

## Poking: who and what it costs

Measured execution gas (`forge test --match-path 'test/oracle/PriceHistoryGas.t.sol' -vv`;
core numbers use a mock precompile, the real one may cost more or less):

| Action | Gas |
|---|---|
| poke, HyperCore price feed, first touch | ~32,800 (+21,000 if it is its own transaction) |
| poke, funding feed | ~29,800 |
| poke, pool feed | ~28,300 |
| poke, pool feed with `maxTickMove` | ~28,800 |
| `pokeMany` of 3 feeds | ~80,500 total |
| poke from a contract that already read the feed in the same tx | ~22,000–26,400 |
| poke that writes nothing (same second, or inside `minInterval`) | ~8,700 |
| `latest` / `checkFresh` | ~8,800 cold, ~2,300 warm |
| `twap` over a full 1,024-slot ring | ~42,600 cold, ~14,100 warm |
| `observe`, 3 points | ~72,800 cold |
| `basis` (two TWAPs) | ~86,400 cold |
| create a feed | ~70,300 |
| grow, per slot | ~22,400 |

Read cost grows with log2(cardinality): about 2,100 gas per doubling when cold.

Nobody is paid to poke. It works because the cost falls on whoever needs the data:

- A protocol that needs a fresh value calls `poke` inside its own transaction, just before
  it reads. Its users pay ~22–26k gas extra, and every other reader of that feed gets the
  observation for free.
- A protocol that needs dense history runs one small bot calling `pokeMany` on a timer. The
  bot needs no key the oracle trusts. Cost per day is roughly
  `86,400 / interval × (21,000 + ~27,000 × feeds) × gas price`.
- When several protocols poke the same feed, the second caller in a second (or inside the
  feed's `minInterval`) pays ~9k and writes nothing.

If a feed has no reader who cares, it goes stale, and `maxAge` tells the next reader so.
