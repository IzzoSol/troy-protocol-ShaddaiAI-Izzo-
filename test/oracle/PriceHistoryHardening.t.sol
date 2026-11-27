// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";

import {PriceHistory} from "../../src/oracle/PriceHistory.sol";
import {IHyperCoreReader} from "../../src/oracle/IHyperCoreReader.sol";
import {MockHyperCoreReader} from "../../src/oracle/MockHyperCoreReader.sol";

/// @dev Answers any selector with a configured word in a configured way. Stands in for a
///      misbehaving reader and for a misbehaving token's decimals().
contract RawResponder {
    struct Answer {
        uint256 word;
        uint8 mode; // 0 word, 1 revert, 2 short (31 bytes), 3 word + 200 kB of padding, 4 burn all gas
    }

    mapping(bytes4 => Answer) public answers;

    function set(bytes4 sel, uint256 word, uint8 mode) external {
        answers[sel] = Answer(word, mode);
    }

    fallback() external {
        Answer memory a = answers[msg.sig];
        uint256 w = a.word;
        uint8 m = a.mode;
        assembly {
            if eq(m, 1) { revert(0, 0) }
            if eq(m, 4) { invalid() }
            mstore(0, w)
            if eq(m, 2) { return(0, 31) }
            if eq(m, 3) { return(0, 200000) }
            return(0, 32)
        }
    }
}

/// @notice Regression tests for the adversarial review: reader failures and garbage, the
///         source-time band, batch pokes, and the two per-feed guards (minInterval, maxTickMove).
contract PriceHistoryHardeningTest is Deployers {
    using StateLibrary for IPoolManager;

    event FeedCreated(
        bytes32 indexed feedId, PriceHistory.Kind indexed kind, bytes32 key, uint16 minInterval, uint24 maxTickMove
    );

    MockHyperCoreReader core;
    RawResponder raw;
    PriceHistory ph; // mock reader
    PriceHistory rh; // raw reader
    PoolId poolId;
    bytes32 plain;
    uint32 constant T0 = 1_800_000_000;
    uint32 constant LAG = 30;
    uint32 constant BTC = 0;

    bytes4 constant TS = IHyperCoreReader.coreTimestamp.selector;
    bytes4 constant ORACLE = IHyperCoreReader.oraclePx.selector;
    bytes4 constant MARK = IHyperCoreReader.markPx.selector;
    bytes4 constant FUNDING = IHyperCoreReader.fundingRate.selector;
    bytes4 constant DECIMALS = 0x313ce567;

    function setUp() public {
        vm.warp(T0);
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        (key, poolId) = initPoolAndAddLiquidity(currency0, currency1, IHooks(address(0)), 3000, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(key, ModifyLiquidityParams(-12000, 12000, 1000e18, 0), ZERO_BYTES);

        core = new MockHyperCoreReader();
        core.setOracle(BTC, 100_000e8);
        core.setMark(BTC, 100_100e8);
        ph = new PriceHistory(core, manager, LAG);
        plain = ph.createPoolFeed(key, 16);

        raw = new RawResponder();
        raw.set(ORACLE, 100e8, 0);
        raw.set(MARK, 101e8, 0);
        raw.set(FUNDING, uint256(int256(-7)), 0);
        _time(0);
        rh = new PriceHistory(IHyperCoreReader(address(raw)), manager, LAG);
    }

    /// @dev Make the raw reader report HyperCore time = block time + offset.
    function _time(int256 offset) internal {
        raw.set(TS, uint256(int256(block.timestamp) + offset), 0);
    }

    /// @dev Next second, reader time in step.
    function _tick() internal {
        skip(1);
        _time(0);
    }

    function _poolTick() internal view returns (int24 tick) {
        (, tick,,) = manager.getSlot0(poolId);
    }

    /// @dev Swap until the pool's price is exactly at `tick`.
    function _moveTo(int24 tick) internal {
        (uint160 cur,,,) = manager.getSlot0(poolId);
        uint160 target = TickMath.getSqrtPriceAtTick(tick);
        if (target == cur) return;
        swapRouter.swap(
            key,
            SwapParams({zeroForOne: target < cur, amountSpecified: -1e30, sqrtPriceLimitX96: target}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ZERO_BYTES
        );
    }

    // ------------------------------------------------- reader failures

    function test_readerGarbageIsSkipped() public {
        bytes32 o = rh.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 8);
        bytes32 f = rh.createCoreFeed(PriceHistory.Kind.CoreFunding, BTC, 8);

        // price word that does not fit uint64
        _tick();
        raw.set(ORACLE, uint256(type(uint64).max) + 1, 0);
        assertFalse(rh.poke(o));
        raw.set(ORACLE, type(uint256).max, 0);
        assertFalse(rh.poke(o));
        // short return, revert
        raw.set(ORACLE, 100e8, 2);
        assertFalse(rh.poke(o));
        raw.set(ORACLE, 100e8, 1);
        assertFalse(rh.poke(o));
        // the largest valid price is still accepted
        raw.set(ORACLE, type(uint64).max, 0);
        assertTrue(rh.poke(o));
        (int256 v,,) = rh.latest(o);
        assertEq(v, int256(uint256(type(uint64).max)));

        // funding word outside int64, on both sides
        raw.set(FUNDING, uint256(int256(type(int64).max)) + 1, 0);
        assertFalse(rh.poke(f));
        raw.set(FUNDING, uint256(int256(type(int64).min) - 1), 0);
        assertFalse(rh.poke(f));
        raw.set(FUNDING, uint256(int256(type(int64).min)), 0);
        assertTrue(rh.poke(f));
        (v,,) = rh.latest(f);
        assertEq(v, type(int64).min);

        // nothing above left a trace: one observation each
        assertEq(rh.getFeed(o).index, 1);
        assertEq(rh.getFeed(f).index, 1);
    }

    function test_readerOversizedReturnCostsNoMemory() public {
        bytes32 o = rh.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 8);
        _tick();
        raw.set(ORACLE, 123e8, 3); // valid word followed by 200 kB
        uint256 g = gasleft();
        assertTrue(rh.poke(o));
        // the reader pays to build its own answer (~95k); the oracle copies 32 bytes of it
        assertLt(g - gasleft(), 200_000);
        (int256 v,,) = rh.latest(o);
        assertEq(v, 123e8);
    }

    function test_readerThatBurnsAllGasDoesNotRevertPoke() public {
        bytes32 o = rh.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 8);
        _tick();
        raw.set(ORACLE, 0, 4); // a failing precompile consumes everything forwarded to it
        assertFalse(rh.poke{gas: 400_000}(o));
        raw.set(TS, 0, 4);
        assertFalse(rh.poke{gas: 400_000}(o));
    }

    function test_readerWithoutCode() public {
        PriceHistory dead = new PriceHistory(IHyperCoreReader(address(0xDEAD)), manager, LAG);
        vm.expectRevert(PriceHistory.NoPrice.selector);
        dead.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 1);
        vm.expectRevert(PriceHistory.NoPrice.selector);
        dead.createCoreFeed(PriceHistory.Kind.CoreFunding, BTC, 1);
    }

    function test_createFailsOnBadReader() public {
        raw.set(ORACLE, 0, 1);
        vm.expectRevert(PriceHistory.NoPrice.selector);
        rh.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 1);
        // funding feeds are validated through the oracle price, so they fail too
        vm.expectRevert(PriceHistory.NoPrice.selector);
        rh.createCoreFeed(PriceHistory.Kind.CoreFunding, BTC, 1);
        raw.set(ORACLE, 100e8, 0);
        raw.set(FUNDING, type(uint256).max >> 1, 0);
        vm.expectRevert(PriceHistory.NoPrice.selector);
        rh.createCoreFeed(PriceHistory.Kind.CoreFunding, BTC, 1);
    }

    // ------------------------------------------------ source-time band

    /// @notice Regression: only a reader that trailed the block was rejected. One that reported
    ///         milliseconds (or any future time) passed forever, silently disabling the check,
    ///         and a huge word overflowed.
    function test_sourceTimeBandIsTwoSided() public {
        bytes32 o = rh.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 16);

        skip(1);
        _time(-int256(uint256(LAG)) - 1);
        assertFalse(rh.poke(o));
        _time(-int256(uint256(LAG)));
        assertTrue(rh.poke(o));

        skip(1);
        _time(int256(uint256(LAG)) + 1);
        assertFalse(rh.poke(o));
        _time(int256(uint256(LAG)));
        assertTrue(rh.poke(o));

        skip(1);
        raw.set(TS, block.timestamp * 1000, 0); // milliseconds
        assertFalse(rh.poke(o));
        raw.set(TS, type(uint256).max, 0);
        assertFalse(rh.poke(o));
        raw.set(TS, 0, 0);
        assertFalse(rh.poke(o));
        _time(0);
        assertTrue(rh.poke(o));
    }

    function test_millisecondReaderFailsAtCreation() public {
        raw.set(TS, block.timestamp * 1000, 0);
        vm.expectRevert(PriceHistory.NoPrice.selector);
        rh.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 1);
    }

    // ------------------------------------------------------- pokeMany

    /// @notice Regression: one reverting source or one unknown id used to revert the batch.
    function test_pokeManySurvivesBadFeeds() public {
        bytes32 o = rh.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 8);
        bytes32 m = rh.createCoreFeed(PriceHistory.Kind.CoreMark, BTC, 8);
        bytes32 p = rh.createPoolFeed(key, 8);
        _tick();
        raw.set(ORACLE, 0, 1); // the oracle call reverts; mark still answers
        bytes32[] memory ids = new bytes32[](5);
        ids[0] = o;
        ids[1] = bytes32(uint256(0xBAD)); // unknown
        ids[2] = m;
        ids[3] = m; // duplicate
        ids[4] = p;
        assertEq(rh.pokeMany(ids), 2);
        assertEq(rh.age(o), 1);
        assertEq(rh.age(m), 0);
        assertEq(rh.age(p), 0);
        // the single-feed call still names an unknown feed
        vm.expectRevert(PriceHistory.UnknownFeed.selector);
        rh.poke(bytes32(uint256(0xBAD)));
    }

    // ---------------------------------------------------- minInterval

    function test_minIntervalParams() public {
        vm.expectRevert(PriceHistory.BadParams.selector);
        ph.createCoreFeedWith(PriceHistory.Kind.CoreOracle, BTC, 0, 1);
        vm.expectRevert(PriceHistory.BadParams.selector);
        ph.createCoreFeedWith(PriceHistory.Kind.CoreOracle, BTC, 3601, 1);
        vm.expectRevert(PriceHistory.BadKind.selector);
        ph.createCoreFeedWith(PriceHistory.Kind.Pool, BTC, 15, 1);

        bytes32 expectedId = keccak256(abi.encode(PriceHistory.Kind.CoreOracle, bytes32(uint256(BTC)), uint16(15), uint24(0)));
        vm.expectEmit(true, true, false, true, address(ph));
        emit FeedCreated(expectedId, PriceHistory.Kind.CoreOracle, bytes32(uint256(BTC)), 15, 0);
        bytes32 slow = ph.createCoreFeedWith(PriceHistory.Kind.CoreOracle, BTC, 15, 4);
        assertEq(slow, expectedId);
        assertEq(slow, ph.coreFeedIdWith(PriceHistory.Kind.CoreOracle, BTC, 15));
        assertEq(ph.getFeed(slow).minInterval, 15);
        assertEq(ph.getFeed(slow).maxTickMove, 0);

        // interval 1 is the plain feed, and the same asset can have both
        bytes32 fast = ph.createCoreFeedWith(PriceHistory.Kind.CoreOracle, BTC, 1, 4);
        assertEq(fast, ph.coreFeedId(PriceHistory.Kind.CoreOracle, BTC));
        assertTrue(fast != slow);
        assertEq(ph.getFeed(fast).minInterval, 1);

        // creating again is idempotent and cannot change the interval
        assertEq(ph.createCoreFeedWith(PriceHistory.Kind.CoreOracle, BTC, 15, 2), slow);
        assertEq(ph.getFeed(slow).minInterval, 15);
        assertEq(ph.getFeed(slow).cardinalityNext, 4);
    }

    function test_minIntervalBlocksEarlyPokes() public {
        bytes32 slow = ph.createCoreFeedWith(PriceHistory.Kind.CoreOracle, BTC, 15, 8);
        for (uint256 s = 1; s < 15; ++s) {
            skip(1);
            core.setOracle(BTC, uint64(100_000e8 + s));
            assertFalse(ph.poke(slow));
        }
        skip(1);
        core.setOracle(BTC, 111_000e8);
        assertTrue(ph.poke(slow));
        assertFalse(ph.poke(slow));
        (int256 v,, uint32 ts) = ph.latest(slow);
        assertEq(v, 111_000e8);
        assertEq(ts, T0 + 15);
        // the first 15 seconds belong to the creation sample; none of the blocked pokes left a trace
        assertEq(ph.twap(slow, 15), 100_000e8);
        assertEq(ph.getFeed(slow).index, 1);
        skip(14);
        assertFalse(ph.poke(slow));
        skip(1);
        assertTrue(ph.poke(slow));
    }

    /// @notice The grief this guard exists for: on the plain feed, poking every second leaves
    ///         `cardinality` seconds of history; a throttled feed keeps (cardinality - 1) * interval.
    function test_minIntervalKeepsHistoryUnderDensePoking() public {
        bytes32 fast = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 8);
        bytes32 slow = ph.createCoreFeedWith(PriceHistory.Kind.CoreOracle, BTC, 15, 8);
        bytes32[] memory ids = new bytes32[](2);
        ids[0] = fast;
        ids[1] = slow;
        uint256 slowWrites;
        for (uint256 s = 1; s <= 300; ++s) {
            skip(1);
            core.setOracle(BTC, uint64(100_000e8 + s * 1e8));
            uint256 n = ph.pokeMany(ids);
            assertGe(n, 1);
            slowWrites += n - 1;
        }
        assertEq(slowWrites, 20);
        assertEq(uint32(block.timestamp) - ph.oldestTimestamp(fast), 7);
        assertEq(uint32(block.timestamp) - ph.oldestTimestamp(slow), 7 * 15);
        vm.expectRevert();
        ph.twap(fast, 60);
        // samples at T0+195..T0+285 held 15s each, then T0+300 held 0s: prices 100_195 .. 100_285 step 15
        uint256 sum;
        for (uint256 k = 195; k <= 285; k += 15) sum += (100_000e8 + k * 1e8) * 15;
        assertEq(ph.twap(slow, 105), sum / 105);
    }

    // ---------------------------------------------------- maxTickMove

    function test_maxTickMoveParams() public {
        vm.expectRevert(PriceHistory.BadParams.selector);
        ph.createPoolFeedWith(key, 0, 100, 1);
        vm.expectRevert(PriceHistory.BadParams.selector);
        ph.createPoolFeedWith(key, 3601, 100, 1);
        vm.expectRevert(PriceHistory.BadParams.selector);
        ph.createPoolFeedWith(key, 1, 887273, 1);

        bytes32 expectedId = keccak256(abi.encode(PriceHistory.Kind.Pool, PoolId.unwrap(poolId), uint16(15), uint24(100)));
        vm.expectEmit(true, true, false, true, address(ph));
        emit FeedCreated(expectedId, PriceHistory.Kind.Pool, PoolId.unwrap(poolId), 15, 100);
        bytes32 capped = ph.createPoolFeedWith(key, 15, 100, 4);
        assertEq(capped, expectedId);
        assertEq(capped, ph.poolFeedIdWith(poolId, 15, 100));
        assertTrue(capped != plain);
        assertEq(PoolId.unwrap(ph.poolOf(capped)), PoolId.unwrap(poolId));
        PriceHistory.Feed memory f = ph.getFeed(capped);
        assertEq(f.minInterval, 15);
        assertEq(f.maxTickMove, 100);
        assertFalse(f.truncated);
        assertEq(ph.createPoolFeedWith(key, 1, 0, 1), plain);
        ph.createPoolFeedWith(key, 1, 887272, 1); // the loosest cap is accepted
    }

    /// @notice The attack the cap is for: swap, poke, swap back in one transaction.
    function test_maxTickMoveCapsAFlashSample() public {
        bytes32 capped = ph.createPoolFeedWith(key, 1, 100, 16);
        skip(12);
        ph.poke(capped);
        ph.poke(plain);

        skip(12);
        _moveTo(-5000); // about -39%
        ph.poke(capped);
        ph.poke(plain);
        _moveTo(0);

        (, int24 rawTick,) = ph.latest(plain);
        (, int24 cappedTick,) = ph.latest(capped);
        assertEq(rawTick, -5000);
        assertEq(cappedTick, -100);
        assertTrue(ph.isTruncated(capped));
        assertFalse(ph.isTruncated(plain));

        // nobody pokes for a minute: the plain feed is 39% off, the capped one 1%
        skip(60);
        assertEq(ph.twapTick(plain, 60), -5000);
        assertEq(ph.twapTick(capped, 60), -100);

        // the next honest poke brings the record home
        ph.poke(capped);
        (, cappedTick,) = ph.latest(capped);
        assertEq(cappedTick, _poolTick());
        assertFalse(ph.isTruncated(capped));
    }

    function test_maxTickMoveExactBoundary() public {
        // start away from tick 0, where a downward swap lands one tick lower (a v4 word boundary)
        _moveTo(1000);
        assertEq(_poolTick(), 1000);
        bytes32 capped = ph.createPoolFeedWith(key, 1, 100, 16);
        // exactly the cap: recorded as is, in both directions
        skip(1);
        _moveTo(1100);
        assertEq(_poolTick(), 1100);
        ph.poke(capped);
        (, int24 t,) = ph.latest(capped);
        assertEq(t, 1100);
        assertFalse(ph.isTruncated(capped));
        skip(1);
        _moveTo(1000);
        assertEq(_poolTick(), 1000);
        ph.poke(capped);
        (, t,) = ph.latest(capped);
        assertEq(t, 1000);
        assertFalse(ph.isTruncated(capped));
        // one tick more: capped
        skip(1);
        _moveTo(1101);
        assertEq(_poolTick(), 1101);
        ph.poke(capped);
        (, t,) = ph.latest(capped);
        assertEq(t, 1100);
        assertTrue(ph.isTruncated(capped));
        skip(1);
        _moveTo(999);
        assertEq(_poolTick(), 999);
        ph.poke(capped);
        (, t,) = ph.latest(capped);
        assertEq(t, 1000);
        assertTrue(ph.isTruncated(capped));
    }

    /// @notice The price the cap costs: a real move larger than the cap is recorded over
    ///         several observations, and `isTruncated` says so until it has caught up.
    function test_maxTickMoveCatchesUpWithARealMove() public {
        bytes32 capped = ph.createPoolFeedWith(key, 1, 100, 16);
        skip(1);
        _moveTo(730);
        for (uint256 i = 1; i <= 7; ++i) {
            assertTrue(ph.poke(capped));
            (, int24 t,) = ph.latest(capped);
            assertEq(t, int24(int256(i * 100)));
            assertTrue(ph.isTruncated(capped));
            skip(1);
        }
        assertTrue(ph.poke(capped));
        (, int24 done,) = ph.latest(capped);
        assertEq(done, 730);
        assertFalse(ph.isTruncated(capped));
        // cumulative uses the recorded ticks: 0 for 1s, then 100..700 for 1s each
        skip(1);
        assertEq(ph.twapTick(capped, 9), int24((int256(2800) + 730) / 9));
    }

    /// @notice Documents a limit: the first sample has nothing to be capped against, so a feed
    ///         created while the pool is pushed starts wrong and needs |error| / cap pokes.
    function test_maxTickMoveSeedIsNotCapped() public {
        _moveTo(-5000);
        bytes32 capped = ph.createPoolFeedWith(key, 1, 250, 32);
        _moveTo(0);
        (, int24 t,) = ph.latest(capped);
        assertEq(t, -5000);
        assertFalse(ph.isTruncated(capped)); // not known yet: nothing has been compared
        for (uint256 i = 1; i < 20; ++i) {
            skip(1);
            ph.poke(capped);
            assertTrue(ph.isTruncated(capped));
        }
        skip(1);
        ph.poke(capped);
        (, t,) = ph.latest(capped);
        assertEq(t, 0);
        assertFalse(ph.isTruncated(capped));
    }

    /// @notice A throttled pool feed gives a pushed sample the whole interval. With the cap the
    ///         damage is bounded (cap * interval); without it, it is not.
    function test_minIntervalOnPoolFeedLocksTheSample() public {
        bytes32 slowRaw = ph.createPoolFeedWith(key, 15, 0, 8);
        bytes32 slowCapped = ph.createPoolFeedWith(key, 15, 100, 8);
        skip(15);
        _moveTo(-5000);
        assertTrue(ph.poke(slowRaw));
        assertTrue(ph.poke(slowCapped));
        _moveTo(0);
        skip(14);
        assertFalse(ph.poke(slowRaw)); // an honest poker cannot correct it yet
        assertFalse(ph.poke(slowCapped));
        skip(1);
        assertTrue(ph.poke(slowRaw));
        assertTrue(ph.poke(slowCapped));
        assertEq(ph.twapTick(slowRaw, 15), -5000);
        assertEq(ph.twapTick(slowCapped, 15), -100);
    }

    function testFuzz_truncationMatchesReference(int16[12] memory targets, uint8[12] memory dts, uint16 capSeed)
        public
    {
        uint24 cap = uint24(bound(capSeed, 1, 3000));
        bytes32 capped = ph.createPoolFeedWith(key, 1, cap, 16);
        int256 rec = _poolTick();
        int256 sum;
        uint256 total;
        uint256 pending; // seconds since the newest observation
        for (uint256 i; i < 12; ++i) {
            uint256 dt = dts[i] % 40;
            skip(dt);
            pending += dt;
            _moveTo(int24(bound(targets[i], -11000, 11000)));
            bool wrote = ph.poke(capped);
            assertEq(wrote, pending != 0);
            if (!wrote) continue;
            sum += rec * int256(pending);
            total += pending;
            pending = 0;
            int256 pool = _poolTick();
            int256 next = pool > rec + int256(uint256(cap))
                ? rec + int256(uint256(cap))
                : pool < rec - int256(uint256(cap)) ? rec - int256(uint256(cap)) : pool;
            (, int24 got,) = ph.latest(capped);
            assertEq(got, next, "recorded tick");
            assertEq(ph.isTruncated(capped), next != pool, "truncated flag");
            rec = next;
        }
        skip(7);
        sum += rec * 7;
        total += 7 + pending;
        sum += rec * int256(pending);
        int256 avg = sum / int256(total);
        if (sum < 0 && sum % int256(total) != 0) --avg;
        assertEq(ph.twapTick(capped, uint32(total)), avg, "twap of the recorded series");
    }

    // ------------------------------------------------------- decimals

    function _poolWith(address token) internal returns (PoolKey memory k) {
        (Currency a, Currency b) = token < Currency.unwrap(currency1)
            ? (Currency.wrap(token), currency1)
            : (currency1, Currency.wrap(token));
        (k,) = initPool(a, b, IHooks(address(0)), 3000, SQRT_PRICE_1_1);
    }

    function test_decimalsGarbage() public {
        RawResponder token = new RawResponder();
        PoolKey memory k = _poolWith(address(token));

        token.set(DECIMALS, 37, 0);
        vm.expectRevert(PriceHistory.DecimalsUnavailable.selector);
        ph.createPoolFeed(k, 1);
        token.set(DECIMALS, type(uint256).max, 0);
        vm.expectRevert(PriceHistory.DecimalsUnavailable.selector);
        ph.createPoolFeed(k, 1);
        token.set(DECIMALS, 18, 1);
        vm.expectRevert(PriceHistory.DecimalsUnavailable.selector);
        ph.createPoolFeed(k, 1);
        token.set(DECIMALS, 18, 2);
        vm.expectRevert(PriceHistory.DecimalsUnavailable.selector);
        ph.createPoolFeed(k, 1);

        // a 200 kB answer is read as its first word and costs the creator no memory
        token.set(DECIMALS, 36, 3);
        uint256 g = gasleft();
        bytes32 feed = ph.createPoolFeed(k, 1);
        assertLt(g - gasleft(), 300_000);
        PriceHistory.Feed memory f = ph.getFeed(feed);
        assertEq(address(token) < Currency.unwrap(currency1) ? f.decimals0 : f.decimals1, 36);
    }
}
