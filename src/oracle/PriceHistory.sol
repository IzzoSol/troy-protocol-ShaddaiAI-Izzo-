// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IHyperCoreReader} from "./IHyperCoreReader.sol";

/// @title PriceHistory — the Troy price-history oracle
/// @notice A free, ownerless on-chain history for values that Elysium can only read "now":
///         HyperCore oracle/mark prices, HyperCore funding rates and Uniswap v4 pool prices.
///         Anyone creates a feed, anyone pokes it, any contract reads time-weighted averages.
///
/// @dev How it works (Uniswap v3 observation model, sampled instead of hooked):
///      - A feed keeps a ring buffer of observations (timestamp, cumulatives). `poke` reads the
///        source itself (reader adapter or PoolManager storage), never calldata, so the poker
///        is not trusted. At most one observation per feed per `minInterval` seconds (a
///        per-feed creation parameter, 1 or more), so at most one per `block.timestamp` second
///        and one per block; it stays correct on Orbit chains where `block.number` is the
///        parent chain's number.
///      - Zero-order hold: the value sampled at one poke is the value "in force" until the next
///        poke. Cumulatives at time T integrate the held value up to T. Averages are therefore
///        exact for the sampled series and only as close to the true series as pokes are dense.
///      - Two optional guards are fixed per feed at creation and are part of the feed id, so
///        every integrator picks the trade-off it wants and nobody can change it afterwards:
///        `minInterval` (history cannot be shortened by dense poking) and, for pool feeds,
///        `maxTickMove` (one observation cannot move the recorded tick further than this).
///      - A known feed's `poke` does not revert on a bad source: a reverting reader, a zero or
///        malformed reading and a lagging reader are all skipped.
///      - No owner, no admin, no upgrade path, no pause. The reader, the PoolManager and the
///        source-lag limit are immutable. If the EL1Read ABI changes, deploy a new adapter and
///        a new PriceHistory; nothing here can be repointed.
///
///      Units:
///      - CoreOracle / CoreMark: value = price, 1e8. tick = floor(log_1.0001(price_1e8)).
///      - CoreFunding: value = hourly funding rate, 1e-8, signed. No tick.
///      - Pool: tick = the pool's current tick (currency1 per currency0, raw units), clamped to
///        the feed's `maxTickMove` when that is set. No value; pool feeds are geometric-mean
///        only, as in Uniswap v3.
contract PriceHistory {
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    // ------------------------------------------------------------------ types

    /// @notice The kinds of source a feed can record. `None` marks a feed that does not exist.
    enum Kind {
        None,
        CoreOracle,
        CoreMark,
        CoreFunding,
        Pool
    }

    /// @notice A feed's configuration and its latest sample.
    /// @dev One storage slot (248 bits).
    struct Feed {
        Kind kind;
        uint16 index; // slot of the newest observation
        uint16 cardinality; // slots in use
        uint16 cardinalityNext; // slots paid for
        uint32 asset; // HyperCore asset index (core feeds)
        uint8 decimals0; // pool feeds
        uint8 decimals1; // pool feeds
        int24 tick; // latest sample, in force since the newest observation
        int72 value; // latest sample, in force since the newest observation
        uint16 minInterval; // minimum seconds between observations, 1..MAX_MIN_INTERVAL
        uint24 maxTickMove; // pool feeds: cap on the tick change per observation, 0 = no cap
        bool truncated; // pool feeds: the latest sample was capped and is not the pool's tick
    }

    /// @notice One entry of a feed's ring buffer.
    /// @dev One storage slot (256 bits). Cumulatives cannot overflow before 2106:
    ///      |tick| <= 887272 and |value| < 2^64, each times < 2^32 seconds.
    struct Observation {
        uint32 timestamp;
        int56 tickCumulative;
        int160 valueCumulative;
        bool initialized;
    }

    // ----------------------------------------------------------------- errors

    error ZeroAddress();
    error UnknownFeed();
    error WrongKind();
    error BadKind();
    error BadParams();
    error NoPrice();
    error PoolNotInitialized();
    error DecimalsUnavailable();
    error ZeroWindow();
    error TooOld(uint32 oldest, uint32 target);
    error Stale(uint32 age, uint32 maxAge);
    error FutureTimestamp();
    error BasisTooWide(int256 basisBps);

    // ----------------------------------------------------------------- events

    /// @notice A feed was created. `key` is the HyperCore asset index or the v4 PoolId.
    event FeedCreated(bytes32 indexed feedId, Kind indexed kind, bytes32 key, uint16 minInterval, uint24 maxTickMove);
    /// @notice An observation was written. `tick` is the recorded tick (after any truncation).
    event Poked(bytes32 indexed feedId, int72 value, int24 tick);
    /// @notice More observation slots were paid for.
    event CardinalityNextIncreased(bytes32 indexed feedId, uint16 cardinalityNext);

    // ----------------------------------------------------------------- config

    /// @notice Largest ring buffer a feed can grow to.
    uint16 public constant MAX_CARDINALITY = 65535;
    /// @notice `minInterval` of the plain feeds made by `createCoreFeed` / `createPoolFeed`:
    ///         one observation per second, the densest and freshest setting.
    uint16 public constant DEFAULT_MIN_INTERVAL = 1;
    /// @notice Largest `minInterval` a feed can be created with (one hour).
    uint16 public constant MAX_MIN_INTERVAL = 3600;
    /// @notice Largest `maxTickMove` a pool feed can be created with (TickMath.MAX_TICK).
    uint24 public constant MAX_TICK_MOVE_LIMIT = 887272;

    /// @notice Adapter in front of the HyperCore read precompile.
    IHyperCoreReader public immutable reader;
    /// @notice Uniswap v4 PoolManager whose pools back the pool feeds.
    IPoolManager public immutable poolManager;
    /// @notice A core sample is skipped when the reader's HyperCore time differs from the
    ///         block's by more than this many seconds, in either direction. The feed then ages
    ///         and readers' maxAge catches it. A reader that reports time in the wrong unit
    ///         (milliseconds) therefore fails loudly at feed creation instead of switching the
    ///         check off.
    uint32 public immutable maxSourceLag;

    mapping(bytes32 feedId => Feed) internal _feeds;
    /// @notice The v4 PoolId behind a pool feed (zero for core feeds).
    mapping(bytes32 feedId => PoolId) public poolOf;
    mapping(bytes32 feedId => Observation[65535]) internal _obs;

    /// @param reader_ adapter in front of the HyperCore read precompile
    /// @param poolManager_ Uniswap v4 PoolManager
    /// @param maxSourceLag_ largest accepted gap, in seconds, between the reader's HyperCore
    ///        time and block.timestamp
    constructor(IHyperCoreReader reader_, IPoolManager poolManager_, uint32 maxSourceLag_) {
        if (address(reader_) == address(0) || address(poolManager_) == address(0)) revert ZeroAddress();
        reader = reader_;
        poolManager = poolManager_;
        maxSourceLag = maxSourceLag_;
    }

    // --------------------------------------------------------------- registry

    /// @notice Feed id of the plain HyperCore feed (`minInterval` = 1).
    /// @param kind CoreOracle, CoreMark or CoreFunding
    /// @param asset HyperCore asset index
    function coreFeedId(Kind kind, uint32 asset) public pure returns (bytes32) {
        return _feedId(kind, bytes32(uint256(asset)), DEFAULT_MIN_INTERVAL, 0);
    }

    /// @notice Feed id of a HyperCore feed with a chosen `minInterval`.
    function coreFeedIdWith(Kind kind, uint32 asset, uint16 minInterval) public pure returns (bytes32) {
        return _feedId(kind, bytes32(uint256(asset)), minInterval, 0);
    }

    /// @notice Feed id of the plain pool feed (`minInterval` = 1, no tick cap).
    function poolFeedId(PoolId poolId) public pure returns (bytes32) {
        return _feedId(Kind.Pool, PoolId.unwrap(poolId), DEFAULT_MIN_INTERVAL, 0);
    }

    /// @notice Feed id of a pool feed with chosen guards.
    function poolFeedIdWith(PoolId poolId, uint16 minInterval, uint24 maxTickMove) public pure returns (bytes32) {
        return _feedId(Kind.Pool, PoolId.unwrap(poolId), minInterval, maxTickMove);
    }

    /// @notice Create the plain HyperCore feed: one observation per second at most, no other
    ///         guard. Same as `createCoreFeedWith(kind, asset, 1, cardinality)`.
    /// @param kind CoreOracle, CoreMark or CoreFunding
    /// @param asset HyperCore asset index
    /// @param cardinality observation slots to pay for now (1 = minimum; grow later with `grow`)
    /// @return feedId the feed's id, `coreFeedId(kind, asset)`
    function createCoreFeed(Kind kind, uint32 asset, uint16 cardinality) external returns (bytes32 feedId) {
        return _createCoreFeed(kind, asset, DEFAULT_MIN_INTERVAL, cardinality);
    }

    /// @notice Create a HyperCore feed. Permissionless and idempotent: if the feed exists this
    ///         only grows its buffer to `cardinality` when that is larger.
    /// @param kind CoreOracle, CoreMark or CoreFunding
    /// @param asset HyperCore asset index
    /// @param minInterval minimum seconds between two observations, 1..MAX_MIN_INTERVAL. The
    ///        buffer then always reaches back at least (cardinality - 1) * minInterval seconds,
    ///        whoever pokes. The cost: a poke inside the interval writes nothing, so the latest
    ///        sample can be up to minInterval - 1 seconds older than a poke-then-read caller
    ///        would like, and whoever pokes first chooses the moment that is sampled.
    /// @param cardinality observation slots to pay for now (1 = minimum; grow later with `grow`)
    /// @return feedId the feed's id, `coreFeedIdWith(kind, asset, minInterval)`
    function createCoreFeedWith(Kind kind, uint32 asset, uint16 minInterval, uint16 cardinality)
        external
        returns (bytes32 feedId)
    {
        return _createCoreFeed(kind, asset, minInterval, cardinality);
    }

    /// @notice Create the plain feed for an initialized Uniswap v4 pool: one observation per
    ///         second at most, raw pool tick. Same as `createPoolFeedWith(key, 1, 0, cardinality)`.
    /// @dev The plain feed records exactly what the pool said, including a price that was
    ///      pushed for one transaction. See `createPoolFeedWith` for the capped variant.
    /// @param key the pool
    /// @param cardinality observation slots to pay for now
    /// @return feedId the feed's id, `poolFeedId(key.toId())`
    function createPoolFeed(PoolKey calldata key, uint16 cardinality) external returns (bytes32 feedId) {
        return _createPoolFeed(key, DEFAULT_MIN_INTERVAL, 0, cardinality);
    }

    /// @notice Create a feed for an initialized Uniswap v4 pool. Permissionless and idempotent.
    /// @dev Token decimals are read once and frozen; they only affect the 1e18 price helpers,
    ///      never the stored ticks.
    /// @param key the pool
    /// @param minInterval minimum seconds between two observations, 1..MAX_MIN_INTERVAL (see
    ///        `createCoreFeedWith`). On a pool feed an interval above 1 also guarantees a
    ///        pushed sample that much weight, so pair it with `maxTickMove`.
    /// @param maxTickMove largest change of the recorded tick from one observation to the next,
    ///        1..MAX_TICK_MOVE_LIMIT, or 0 for no cap. With a cap, a swap-poke-swap-back in one
    ///        transaction moves the record by at most this many ticks (100 ticks is about 1%),
    ///        and a real move larger than the cap takes several observations to be recorded;
    ///        `isTruncated` is true while the record is behind the pool. The first sample, at
    ///        creation, is not capped.
    /// @param cardinality observation slots to pay for now
    /// @return feedId the feed's id, `poolFeedIdWith(key.toId(), minInterval, maxTickMove)`
    function createPoolFeedWith(PoolKey calldata key, uint16 minInterval, uint24 maxTickMove, uint16 cardinality)
        external
        returns (bytes32 feedId)
    {
        return _createPoolFeed(key, minInterval, maxTickMove, cardinality);
    }

    /// @notice Pay for more observation slots. Anyone can call; the caller pays the storage.
    ///         The buffer starts using them the next time it wraps.
    function grow(bytes32 feedId, uint16 cardinalityNext) external {
        if (_feeds[feedId].kind == Kind.None) revert UnknownFeed();
        _grow(feedId, cardinalityNext);
    }

    // ------------------------------------------------------------------- poke

    /// @notice Record the source's current value. Anyone can call, from an EOA or a contract.
    ///         Reverts only for an unknown feed; a source that cannot be read is skipped.
    /// @return written false when the feed's `minInterval` has not passed since its newest
    ///         observation or the source has no valid reading right now (zero or malformed
    ///         price, reverting or lagging reader, uninitialized pool).
    function poke(bytes32 feedId) external returns (bool written) {
        Feed memory f = _feeds[feedId];
        if (f.kind == Kind.None) revert UnknownFeed();
        return _poke(feedId, f);
    }

    /// @notice Poke several feeds. Never reverts because of one feed: unknown feeds and feeds
    ///         with nothing to write are skipped.
    /// @return written how many feeds got a new observation
    function pokeMany(bytes32[] calldata feedIds) external returns (uint256 written) {
        for (uint256 i; i < feedIds.length; ++i) {
            Feed memory f = _feeds[feedIds[i]];
            if (f.kind != Kind.None && _poke(feedIds[i], f)) ++written;
        }
    }

    // ------------------------------------------------------------------ reads

    /// @notice A feed's configuration and latest sample. All zero for an unknown feed.
    function getFeed(bytes32 feedId) external view returns (Feed memory) {
        return _feeds[feedId];
    }

    /// @notice Raw ring-buffer slot `i` of a feed (i < MAX_CARDINALITY).
    function observationAt(bytes32 feedId, uint16 i) external view returns (Observation memory) {
        return _obs[feedId][i];
    }

    /// @notice The latest sample and when it was taken.
    /// @return value price 1e8 (core price feeds), hourly funding 1e-8 (funding feeds), 0 (pool feeds)
    /// @return tick log_1.0001 of the price (0 for funding feeds)
    /// @return timestamp when the sample was taken; compare with block.timestamp or use `checkFresh`
    function latest(bytes32 feedId) public view returns (int256 value, int24 tick, uint32 timestamp) {
        Feed memory f = _feed(feedId);
        return (f.value, f.tick, _obs[feedId][f.index].timestamp);
    }

    /// @notice The latest sample as a price: 1e8 for core price feeds, 1e18 decimals-adjusted
    ///         currency1-per-currency0 for pool feeds.
    function latestPrice(bytes32 feedId) external view returns (uint256 price, uint32 timestamp) {
        Feed memory f = _feed(feedId);
        timestamp = _obs[feedId][f.index].timestamp;
        if (f.kind == Kind.Pool) price = _poolPriceX18(f.tick, f.decimals0, f.decimals1);
        else if (f.kind == Kind.CoreFunding) revert WrongKind();
        else price = uint256(int256(f.value));
    }

    /// @notice True while a capped pool feed's latest sample is not the pool's tick: the last
    ///         poke hit `maxTickMove` and the record is still catching up (or was pushed).
    ///         Always false for feeds without a cap.
    function isTruncated(bytes32 feedId) external view returns (bool) {
        return _feed(feedId).truncated;
    }

    /// @notice Seconds since the newest observation.
    function age(bytes32 feedId) public view returns (uint32) {
        Feed memory f = _feed(feedId);
        return uint32(block.timestamp) - _obs[feedId][f.index].timestamp;
    }

    /// @notice True when the newest observation is older than `maxAge` seconds.
    function isStale(bytes32 feedId, uint32 maxAge) external view returns (bool) {
        return age(feedId) > maxAge;
    }

    /// @notice Reverts with Stale when the newest observation is older than `maxAge` seconds.
    function checkFresh(bytes32 feedId, uint32 maxAge) public view {
        uint32 a = age(feedId);
        if (a > maxAge) revert Stale(a, maxAge);
    }

    /// @notice Timestamp of the oldest observation still in the buffer; the longest window
    ///         readable right now is block.timestamp minus this.
    function oldestTimestamp(bytes32 feedId) external view returns (uint32) {
        Feed memory f = _feed(feedId);
        Observation memory o = _obs[feedId][(f.index + 1) % f.cardinality];
        if (!o.initialized) o = _obs[feedId][0];
        return o.timestamp;
    }

    /// @notice Cumulatives at each `secondsAgo` (0 = now). Reverts with TooOld when a point is
    ///         before the oldest observation in the buffer.
    /// @return tickCumulatives  sum of tick * seconds
    /// @return valueCumulatives sum of value * seconds (price 1e8, or hourly funding 1e-8)
    function observe(bytes32 feedId, uint32[] calldata secondsAgos)
        external
        view
        returns (int56[] memory tickCumulatives, int160[] memory valueCumulatives)
    {
        Feed memory f = _feed(feedId);
        tickCumulatives = new int56[](secondsAgos.length);
        valueCumulatives = new int160[](secondsAgos.length);
        for (uint256 i; i < secondsAgos.length; ++i) {
            (tickCumulatives[i], valueCumulatives[i]) = _observeSingle(feedId, f, secondsAgos[i]);
        }
    }

    /// @notice Time-weighted average price over the last `window` seconds.
    ///         Core price feeds: arithmetic mean, 1e8.
    ///         Pool feeds: geometric mean, 1e18, decimals-adjusted currency1 per currency0.
    function twap(bytes32 feedId, uint32 window) public view returns (uint256) {
        Feed memory f = _feed(feedId);
        (int56 dTick, int160 dValue) = _delta(feedId, f, window);
        if (f.kind == Kind.Pool) return _poolPriceX18(_avgTick(dTick, window), f.decimals0, f.decimals1);
        if (f.kind == Kind.CoreFunding) revert WrongKind();
        return uint256(int256(dValue)) / window;
    }

    /// @notice `twap`, but reverts with Stale when the newest observation is older than `maxAge`.
    function twapFresh(bytes32 feedId, uint32 window, uint32 maxAge) external view returns (uint256) {
        checkFresh(feedId, maxAge);
        return twap(feedId, window);
    }

    /// @notice Geometric-mean price over the last `window` seconds. Core price feeds: 1e8,
    ///         accurate to about 1 bp (tick resolution). Pool feeds: same as `twap`.
    function geoTwap(bytes32 feedId, uint32 window) public view returns (uint256) {
        Feed memory f = _feed(feedId);
        if (f.kind == Kind.CoreFunding) revert WrongKind();
        (int56 dTick,) = _delta(feedId, f, window);
        int24 tick = _avgTick(dTick, window);
        if (f.kind == Kind.Pool) return _poolPriceX18(tick, f.decimals0, f.decimals1);
        uint160 s = TickMath.getSqrtPriceAtTick(tick);
        return FullMath.mulDiv(s, s, 1 << 192);
    }

    /// @notice Time-weighted average tick over the last `window` seconds, rounded down.
    function twapTick(bytes32 feedId, uint32 window) external view returns (int24) {
        Feed memory f = _feed(feedId);
        if (f.kind == Kind.CoreFunding) revert WrongKind();
        (int56 dTick,) = _delta(feedId, f, window);
        return _avgTick(dTick, window);
    }

    /// @notice Funding accrued from unix time `since` until now, as a fraction of notional
    ///         scaled 1e18 (1e18 = 100%). Positive = longs paid shorts.
    /// @dev This integrates the sampled hourly rate over time. It is not HyperCore's settled
    ///      funding ledger; see docs/oracle.md.
    function fundingSince(bytes32 feedId, uint32 since) external view returns (int256 fundingX18) {
        Feed memory f = _feed(feedId);
        if (f.kind != Kind.CoreFunding) revert WrongKind();
        uint32 nowTs = uint32(block.timestamp);
        if (since > nowTs) revert FutureTimestamp();
        if (since == nowTs) return 0;
        (, int160 dValue) = _delta(feedId, f, nowTs - since);
        return int256(dValue) * 1e10 / 3600;
    }

    /// @notice Average hourly funding rate over the last `window` seconds, scaled 1e18.
    function avgFunding(bytes32 feedId, uint32 window) external view returns (int256 hourlyRateX18) {
        Feed memory f = _feed(feedId);
        if (f.kind != Kind.CoreFunding) revert WrongKind();
        (, int160 dValue) = _delta(feedId, f, window);
        return int256(dValue) * 1e10 / int256(uint256(window));
    }

    /// @notice Basis of a pool TWAP against a HyperCore price TWAP over the same window, both
    ///         geometric means. Only meaningful when the pool's quote side is a USD stable.
    ///         Both sides round down to a tick, so read the result as accurate to about 2 bps.
    /// @param invert false: the HyperCore asset is the pool's currency0 (price = currency1 per
    ///        currency0). true: it is currency1.
    /// @return basisBps (pool - core) / core, in basis points
    /// @return poolPriceX18 pool TWAP, 1e18
    /// @return corePriceX18 HyperCore TWAP, 1e18
    function basis(bytes32 poolFeed, bytes32 coreFeed, uint32 window, bool invert)
        public
        view
        returns (int256 basisBps, uint256 poolPriceX18, uint256 corePriceX18)
    {
        if (_feeds[poolFeed].kind != Kind.Pool) revert WrongKind();
        Kind ck = _feeds[coreFeed].kind;
        if (ck != Kind.CoreOracle && ck != Kind.CoreMark) revert WrongKind();
        poolPriceX18 = twap(poolFeed, window);
        if (invert) {
            if (poolPriceX18 == 0) revert NoPrice();
            poolPriceX18 = 1e36 / poolPriceX18;
        }
        corePriceX18 = geoTwap(coreFeed, window) * 1e10;
        if (corePriceX18 == 0) revert NoPrice();
        basisBps = (int256(poolPriceX18) - int256(corePriceX18)) * 10_000 / int256(corePriceX18);
    }

    /// @notice Deviation guard: the pool TWAP (1e18), reverting with BasisTooWide when it is
    ///         more than `maxBasisBps` away from the paired HyperCore TWAP.
    function twapGuarded(bytes32 poolFeed, bytes32 coreFeed, uint32 window, bool invert, uint256 maxBasisBps)
        external
        view
        returns (uint256 poolPriceX18)
    {
        int256 b;
        (b, poolPriceX18,) = basis(poolFeed, coreFeed, window, invert);
        if ((b < 0 ? uint256(-b) : uint256(b)) > maxBasisBps) revert BasisTooWide(b);
    }

    // -------------------------------------------------------------- internals

    /// @dev Load a feed, reverting with UnknownFeed when it does not exist.
    function _feed(bytes32 feedId) internal view returns (Feed memory f) {
        f = _feeds[feedId];
        if (f.kind == Kind.None) revert UnknownFeed();
    }

    /// @dev Every creation parameter that changes what a feed records is part of its id.
    function _feedId(Kind kind, bytes32 key, uint16 minInterval, uint24 maxTickMove) internal pure returns (bytes32) {
        return keccak256(abi.encode(kind, key, minInterval, maxTickMove));
    }

    /// @dev Shared body of `createCoreFeed` and `createCoreFeedWith`.
    function _createCoreFeed(Kind kind, uint32 asset, uint16 minInterval, uint16 cardinality)
        internal
        returns (bytes32 feedId)
    {
        if (kind != Kind.CoreOracle && kind != Kind.CoreMark && kind != Kind.CoreFunding) revert BadKind();
        if (minInterval == 0 || minInterval > MAX_MIN_INTERVAL) revert BadParams();
        feedId = _feedId(kind, bytes32(uint256(asset)), minInterval, 0);
        if (_feeds[feedId].kind == Kind.None) {
            Feed memory f;
            f.kind = kind;
            f.asset = asset;
            f.minInterval = minInterval;
            (bool ok, int72 value, int24 tick) = _sample(f, feedId);
            // A funding feed has no "invalid" reading, so its asset is checked by its oracle price.
            if (ok && kind == Kind.CoreFunding) {
                (bool pxOk, uint256 px) = _staticWord(address(reader), IHyperCoreReader.oraclePx.selector, asset, 0x24);
                ok = pxOk && px != 0;
            }
            if (!ok) revert NoPrice();
            f.value = value;
            f.tick = tick;
            _init(feedId, f, bytes32(uint256(asset)));
        }
        _grow(feedId, cardinality);
    }

    /// @dev Shared body of `createPoolFeed` and `createPoolFeedWith`.
    function _createPoolFeed(PoolKey calldata key, uint16 minInterval, uint24 maxTickMove, uint16 cardinality)
        internal
        returns (bytes32 feedId)
    {
        if (minInterval == 0 || minInterval > MAX_MIN_INTERVAL || maxTickMove > MAX_TICK_MOVE_LIMIT) revert BadParams();
        PoolId poolId = key.toId();
        feedId = _feedId(Kind.Pool, PoolId.unwrap(poolId), minInterval, maxTickMove);
        if (_feeds[feedId].kind == Kind.None) {
            Feed memory f;
            f.kind = Kind.Pool;
            f.minInterval = minInterval;
            f.maxTickMove = maxTickMove;
            f.decimals0 = _decimals(key.currency0);
            f.decimals1 = _decimals(key.currency1);
            poolOf[feedId] = poolId;
            (bool ok,, int24 tick) = _sample(f, feedId);
            if (!ok) revert PoolNotInitialized();
            f.tick = tick;
            _init(feedId, f, PoolId.unwrap(poolId));
        }
        _grow(feedId, cardinality);
    }

    /// @dev Sample the source and append one observation. `f` is the feed as loaded from storage.
    ///      Makes no state-changing external call, so there is nothing to re-enter.
    function _poke(bytes32 feedId, Feed memory f) internal returns (bool) {
        Observation memory last = _obs[feedId][f.index];
        uint32 nowTs = uint32(block.timestamp);
        // minInterval >= 1, so this also covers "this second already has an observation".
        if (uint256(nowTs) < uint256(last.timestamp) + f.minInterval) return false;

        (bool ok, int72 value, int24 tick) = _sample(f, feedId);
        if (!ok) return false;

        if (f.maxTickMove != 0) {
            // maxTickMove <= 887272, so neither the cast nor the sums can overflow int24.
            int24 cap = int24(f.maxTickMove);
            int256 move = int256(tick) - f.tick;
            f.truncated = move > cap || move < -int256(cap);
            if (move > cap) tick = f.tick + cap;
            else if (move < -int256(cap)) tick = f.tick - cap;
        }

        uint32 dt = nowTs - last.timestamp;
        if (f.cardinalityNext > f.cardinality && f.index == f.cardinality - 1) f.cardinality = f.cardinalityNext;
        f.index = (f.index + 1) % f.cardinality;

        // The interval that just ended is credited to the sample that was in force during it.
        _obs[feedId][f.index] = Observation({
            timestamp: nowTs,
            tickCumulative: last.tickCumulative + int56(f.tick) * int56(uint56(dt)),
            valueCumulative: last.valueCumulative + int160(f.value) * int160(uint160(dt)),
            initialized: true
        });

        // Only the fields a poke can change are written back; the configuration is never touched.
        Feed storage fs = _feeds[feedId];
        fs.index = f.index;
        fs.cardinality = f.cardinality;
        fs.tick = tick;
        fs.value = value;
        fs.truncated = f.truncated;
        emit Poked(feedId, value, tick);
        return true;
    }

    /// @dev Store a new feed with its first sample in slot 0.
    function _init(bytes32 feedId, Feed memory f, bytes32 key) internal {
        f.cardinality = 1;
        f.cardinalityNext = 1;
        _obs[feedId][0] =
            Observation({timestamp: uint32(block.timestamp), tickCumulative: 0, valueCumulative: 0, initialized: true});
        _feeds[feedId] = f;
        emit FeedCreated(feedId, f.kind, key, f.minInterval, f.maxTickMove);
        emit Poked(feedId, f.value, f.tick);
    }

    /// @dev Raise cardinalityNext to `next` (no-op when it is not larger). Gas is linear in the
    ///      number of new slots, about 22k each; growing by more than a block can hold takes
    ///      several calls.
    function _grow(bytes32 feedId, uint16 next) internal {
        uint16 current = _feeds[feedId].cardinalityNext;
        if (next <= current) return;
        // Pre-touch the slots so pokes never pay a zero-to-nonzero store. `initialized` stays false.
        for (uint16 i = current; i < next; ++i) {
            _obs[feedId][i].timestamp = 1;
        }
        _feeds[feedId].cardinalityNext = next;
        emit CardinalityNextIncreased(feedId, next);
    }

    /// @dev Reads the source. Never takes a value from the caller and never reverts on what the
    ///      reader does: a reverting reader, a short return and an out-of-range word all give
    ///      ok = false.
    function _sample(Feed memory f, bytes32 feedId) internal view returns (bool ok, int72 value, int24 tick) {
        if (f.kind == Kind.Pool) {
            (uint160 sqrtPriceX96, int24 poolTick,,) = poolManager.getSlot0(poolOf[feedId]);
            return (sqrtPriceX96 != 0, 0, poolTick);
        }
        address r = address(reader);
        (bool tOk, uint256 coreTs) = _staticWord(r, IHyperCoreReader.coreTimestamp.selector, 0, 0x04);
        // Out of the accepted band on either side. The first test also keeps the sum from overflowing.
        if (!tOk || coreTs > block.timestamp + maxSourceLag || coreTs + maxSourceLag < block.timestamp) {
            return (false, 0, 0);
        }
        if (f.kind == Kind.CoreFunding) {
            (bool fOk, uint256 raw) = _staticWord(r, IHyperCoreReader.fundingRate.selector, f.asset, 0x24);
            int256 rate = int256(raw);
            if (!fOk || rate > type(int64).max || rate < type(int64).min) return (false, 0, 0);
            return (true, int72(rate), 0);
        }
        bytes4 sel = f.kind == Kind.CoreOracle ? IHyperCoreReader.oraclePx.selector : IHyperCoreReader.markPx.selector;
        (bool pOk, uint256 px) = _staticWord(r, sel, f.asset, 0x24);
        if (!pOk || px == 0 || px > type(uint64).max) return (false, 0, 0);
        // sqrt(px) in Q96 is within TickMath's range for every nonzero uint64.
        return (true, int72(uint72(px)), TickMath.getTickAtSqrtPrice(uint160(Math.sqrt(px << 192))));
    }

    /// @dev staticcall `target` with `selector` and one word argument (`len` = 0x04 sends the
    ///      selector alone) and return the first word of the answer. ok = false when the call
    ///      reverts or returns fewer than 32 bytes (which includes an address with no code).
    ///      Only 32 bytes are ever copied, so a large return cannot cost the caller memory.
    function _staticWord(address target, bytes4 selector, uint256 arg, uint256 len)
        internal
        view
        returns (bool ok, uint256 word)
    {
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            mstore(ptr, selector)
            mstore(add(ptr, 0x04), arg)
            ok := staticcall(gas(), target, ptr, len, 0x00, 0x20)
            ok := and(ok, gt(returndatasize(), 0x1f))
            word := mload(0x00)
        }
    }

    /// @dev Token decimals, 18 for the native currency. Reverts when the token has no usable
    ///      decimals() or reports more than 36.
    function _decimals(Currency c) internal view returns (uint8) {
        if (c.isAddressZero()) return 18;
        // bytes4(keccak256("decimals()"))
        (bool ok, uint256 d) = _staticWord(Currency.unwrap(c), 0x313ce567, 0, 0x04);
        if (!ok || d > 36) revert DecimalsUnavailable();
        return uint8(d);
    }

    /// @dev 1.0001^tick, adjusted for decimals, 1e18. Rounds to 0 for prices below 1e-18 and
    ///      can only overflow (revert) near the top ticks when decimals0 - decimals1 >= 21.
    function _poolPriceX18(int24 tick, uint8 d0, uint8 d1) internal pure returns (uint256) {
        uint160 s = TickMath.getSqrtPriceAtTick(tick);
        uint256 priceX128 = FullMath.mulDiv(s, s, 1 << 64);
        return FullMath.mulDiv(priceX128, 1e18 * 10 ** d0, (1 << 128) * 10 ** d1);
    }

    /// @dev Average tick, rounded toward negative infinity as in Uniswap v3.
    function _avgTick(int56 dTick, uint32 window) internal pure returns (int24 tick) {
        int56 w = int56(uint56(window));
        tick = int24(dTick / w);
        if (dTick < 0 && dTick % w != 0) --tick;
    }

    /// @dev Cumulative growth over the last `window` seconds.
    function _delta(bytes32 feedId, Feed memory f, uint32 window) internal view returns (int56 dTick, int160 dValue) {
        if (window == 0) revert ZeroWindow();
        (int56 t0, int160 v0) = _observeSingle(feedId, f, window);
        (int56 t1, int160 v1) = _observeSingle(feedId, f, 0);
        return (t1 - t0, v1 - v0);
    }

    /// @dev Extend an observation to `target` with the sample in force after it.
    function _extend(Observation memory o, Feed memory f, uint32 target) internal pure returns (int56, int160) {
        uint32 dt = target - o.timestamp;
        return (
            o.tickCumulative + int56(f.tick) * int56(uint56(dt)),
            o.valueCumulative + int160(f.value) * int160(uint160(dt))
        );
    }

    /// @dev Cumulatives at `secondsAgo`. Reverts with TooOld before the oldest observation.
    function _observeSingle(bytes32 feedId, Feed memory f, uint32 secondsAgo) internal view returns (int56, int160) {
        uint32 nowTs = uint32(block.timestamp);
        Observation memory newest = _obs[feedId][f.index];
        if (secondsAgo > nowTs) revert TooOld(newest.timestamp, 0);
        uint32 target = nowTs - secondsAgo;

        // At or after the newest observation: extrapolate with the latest sample.
        if (newest.timestamp <= target) return _extend(newest, f, target);

        // Logical range [lo, hi] of initialized slots, oldest to newest. Slots past `index` are
        // only uninitialized right after a grow, and then the live range is 0..index.
        Observation[65535] storage obs = _obs[feedId];
        uint256 lo = (uint256(f.index) + 1) % f.cardinality;
        Observation memory beforeOrAt = obs[lo];
        if (!beforeOrAt.initialized) {
            lo = 0;
            beforeOrAt = obs[0];
        }
        if (beforeOrAt.timestamp > target) revert TooOld(beforeOrAt.timestamp, target);
        uint256 hi = lo == 0 ? f.index : lo + f.cardinality - 1;
        Observation memory atOrAfter = newest;

        // Binary search, one storage read per step: obs[lo] <= target < obs[hi] throughout.
        while (hi - lo > 1) {
            uint256 mid = (lo + hi) / 2;
            Observation memory o = obs[mid % f.cardinality];
            if (o.timestamp <= target) (lo, beforeOrAt) = (mid, o);
            else (hi, atOrAfter) = (mid, o);
        }

        if (target == beforeOrAt.timestamp) return (beforeOrAt.tickCumulative, beforeOrAt.valueCumulative);
        // The value is constant between two observations, so these divisions are exact.
        int56 span = int56(uint56(atOrAfter.timestamp - beforeOrAt.timestamp));
        int56 into = int56(uint56(target - beforeOrAt.timestamp));
        return (
            beforeOrAt.tickCumulative + (atOrAfter.tickCumulative - beforeOrAt.tickCumulative) / span * into,
            beforeOrAt.valueCumulative
                + (atOrAfter.valueCumulative - beforeOrAt.valueCumulative) / int160(span) * int160(into)
        );
    }
}
