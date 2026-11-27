// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {PriceHistory} from "../../src/oracle/PriceHistory.sol";
import {MockHyperCoreReader} from "../../src/oracle/MockHyperCoreReader.sol";

contract NoDecimals {}

contract PriceHistoryPoolTest is Deployers {
    using StateLibrary for IPoolManager;

    MockHyperCoreReader core;
    PriceHistory ph;
    PoolId poolId;
    bytes32 id;
    uint32 constant T0 = 1_800_000_000;
    uint32 constant ASSET = 5;

    function setUp() public {
        vm.warp(T0);
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        (key, poolId) = initPoolAndAddLiquidity(currency0, currency1, IHooks(address(0)), 3000, SQRT_PRICE_1_1);
        // wide liquidity so swaps move the price in a controlled way
        modifyLiquidityRouter.modifyLiquidity(key, ModifyLiquidityParams(-12000, 12000, 1000e18, 0), ZERO_BYTES);

        core = new MockHyperCoreReader();
        ph = new PriceHistory(core, manager, 60);
        id = ph.createPoolFeed(key, 16);
    }

    function _poolTick() internal view returns (int24 tick) {
        (, tick,,) = manager.getSlot0(poolId);
    }

    function _floorAvg(int256 sum, int256 w) internal pure returns (int24 avg) {
        avg = int24(sum / w);
        if (sum < 0 && sum % w != 0) --avg;
    }

    function test_poolFeedId() public view {
        assertEq(id, keccak256(abi.encode(PriceHistory.Kind.Pool, PoolId.unwrap(poolId), uint16(1), uint24(0))));
        assertEq(id, ph.poolFeedId(poolId));
        assertEq(id, ph.poolFeedIdWith(poolId, 1, 0));
        assertTrue(id != ph.poolFeedIdWith(poolId, 1, 100));
        assertTrue(id != ph.poolFeedIdWith(poolId, 15, 0));
        assertEq(PoolId.unwrap(ph.poolOf(id)), PoolId.unwrap(poolId));
        PriceHistory.Feed memory f = ph.getFeed(id);
        assertEq(f.decimals0, 18);
        assertEq(f.decimals1, 18);
        assertEq(uint8(f.kind), uint8(PriceHistory.Kind.Pool));
    }

    function test_createIsIdempotent() public {
        vm.prank(address(0xA11CE));
        assertEq(ph.createPoolFeed(key, 4), id);
        assertEq(ph.getFeed(id).cardinalityNext, 16);
    }

    function test_uninitializedPoolReverts() public {
        PoolKey memory k = key;
        k.fee = 500;
        k.tickSpacing = 10;
        vm.expectRevert(PriceHistory.PoolNotInitialized.selector);
        ph.createPoolFeed(k, 4);
    }

    function test_tokenWithoutDecimalsReverts() public {
        PoolKey memory k = key;
        k.currency1 = Currency.wrap(address(new NoDecimals()));
        vm.expectRevert(PriceHistory.DecimalsUnavailable.selector);
        ph.createPoolFeed(k, 4);
        k.currency1 = Currency.wrap(address(0xdead)); // no code
        vm.expectRevert(PriceHistory.DecimalsUnavailable.selector);
        ph.createPoolFeed(k, 4);
    }

    function test_readsThePoolNotTheCaller() public {
        (uint256 p,) = ph.latestPrice(id);
        assertEq(p, 1e18);
        swap(key, true, -10e18, ZERO_BYTES); // sell currency0: price falls
        skip(12);
        assertTrue(ph.poke(id));
        (int256 v, int24 tick, uint32 ts) = ph.latest(id);
        assertEq(v, 0);
        assertEq(tick, _poolTick());
        assertLt(tick, -150);
        assertEq(ts, T0 + 12);
        (p,) = ph.latestPrice(id);
        assertLt(p, 0.99e18);
    }

    function test_geometricTwapOverSwaps() public {
        int24 t0 = _poolTick(); // in force 0..30
        swap(key, true, -10e18, ZERO_BYTES);
        skip(30);
        ph.poke(id);
        int24 t1 = _poolTick(); // in force 30..90
        swap(key, false, -25e18, ZERO_BYTES);
        skip(60);
        ph.poke(id);
        int24 t2 = _poolTick(); // in force 90..100
        skip(10);
        assertTrue(t1 < t0 && t2 > t0);

        int24 avg = _floorAvg(int256(t0) * 30 + int256(t1) * 60 + int256(t2) * 10, 100);
        assertEq(ph.twapTick(id, 100), avg);
        assertEq(ph.twapTick(id, 10), t2);
        assertEq(ph.twapTick(id, 70), _floorAvg(int256(t1) * 60 + int256(t2) * 10, 70));
        assertEq(ph.twapTick(id, 85), _floorAvg(int256(t0) * 15 + int256(t1) * 60 + int256(t2) * 10, 85));

        // 18/18 decimals: price = 1.0001^tick, 1e18
        uint160 s = TickMath.getSqrtPriceAtTick(avg);
        uint256 expected = FullMath.mulDiv(uint256(s) * s, 1e18, 1 << 192);
        assertApproxEqRel(ph.twap(id, 100), expected, 1e9);
        assertEq(ph.twap(id, 100), ph.geoTwap(id, 100));
    }

    function test_swapsBetweenPokesAreInvisible() public {
        // The limit of a sampled oracle: only the price at poke time is recorded.
        skip(10);
        swap(key, true, -10e18, ZERO_BYTES);
        swap(key, false, -10e18, ZERO_BYTES);
        swap(key, true, -1e15, ZERO_BYTES);
        skip(10);
        ph.poke(id);
        skip(10);
        assertApproxEqAbs(ph.twapTick(id, 30), 0, 2);
    }

    // ------------------------------------------------------------- decimals

    function _stablePool(uint8 baseDec, uint8 quoteDec, uint256 usdPrice)
        internal
        returns (bytes32 feed, bool baseIsCurrency1)
    {
        MockERC20 base = new MockERC20("BASE", "BASE", baseDec);
        MockERC20 quote = new MockERC20("USD", "USD", quoteDec);
        baseIsCurrency1 = address(base) > address(quote);
        // raw price = currency1 units per currency0 unit
        uint256 num = usdPrice * 10 ** quoteDec;
        uint256 den = 10 ** baseDec;
        if (baseIsCurrency1) (num, den) = (den, num);
        uint160 sqrtP = uint160(Math.sqrt(FullMath.mulDiv(num, 1 << 192, den)));
        (Currency c0, Currency c1) = baseIsCurrency1
            ? (Currency.wrap(address(quote)), Currency.wrap(address(base)))
            : (Currency.wrap(address(base)), Currency.wrap(address(quote)));
        (PoolKey memory k,) = initPool(c0, c1, IHooks(address(0)), 3000, sqrtP);
        feed = ph.createPoolFeed(k, 4);
    }

    function _checkDecimals(uint8 baseDec, uint8 quoteDec, uint256 usdPrice) internal {
        (bytes32 feed, bool inv) = _stablePool(baseDec, quoteDec, usdPrice);
        core.setOracle(ASSET, uint64(usdPrice * 1e8));
        bytes32 coreFeed = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ASSET, 4);
        skip(100);
        uint256 p = ph.twap(feed, 100);
        if (inv) p = 1e36 / p;
        assertApproxEqRel(p, usdPrice * 1e18, 2e14); // within 2 bp: tick resolution
        (int256 bps, uint256 poolPx, uint256 corePx) = ph.basis(feed, coreFeed, 100, inv);
        assertApproxEqAbs(bps, 0, 2);
        assertApproxEqRel(poolPx, usdPrice * 1e18, 2e14);
        assertApproxEqRel(corePx, usdPrice * 1e18, 2e14);
        ph.twapGuarded(feed, coreFeed, 100, inv, 5);
    }

    function test_decimals_18_6() public {
        _checkDecimals(18, 6, 2_000);
    }

    function test_decimals_8_6() public {
        _checkDecimals(8, 6, 100_000);
    }

    function test_decimals_6_18() public {
        _checkDecimals(6, 18, 3);
    }

    function test_decimals_0_18() public {
        _checkDecimals(0, 18, 250);
    }

    // ---------------------------------------------------------------- basis

    function test_basisAndGuard() public {
        core.setOracle(ASSET, 1e8); // HyperCore says 1.00
        bytes32 coreFeed = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ASSET, 16);
        skip(60);
        (int256 bps,,) = ph.basis(id, coreFeed, 60, false);
        assertApproxEqAbs(bps, 0, 1);
        assertApproxEqRel(ph.twapGuarded(id, coreFeed, 60, false, 10), 1e18, 2e14);

        // pool drifts ~2% below HyperCore and stays there
        swap(key, true, -10e18, ZERO_BYTES);
        ph.poke(id);
        ph.poke(coreFeed);
        skip(60);
        (bps,,) = ph.basis(id, coreFeed, 60, false);
        assertLt(bps, -150);
        assertGt(bps, -250);
        (int256 inverted,,) = ph.basis(id, coreFeed, 60, true);
        assertGt(inverted, 150);
        vm.expectRevert(abi.encodeWithSelector(PriceHistory.BasisTooWide.selector, bps));
        ph.twapGuarded(id, coreFeed, 60, false, 100);
        ph.twapGuarded(id, coreFeed, 60, false, 300);
    }

    /// @notice Documents the known weakness and the guard that catches it: a swap, a poke and
    ///         the reverse swap in one transaction leave a false sample in force until the
    ///         next poke.
    function test_flashSampleHoldsUntilNextPoke_guardCatchesIt() public {
        core.setOracle(ASSET, 1e8);
        bytes32 coreFeed = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ASSET, 16);
        skip(600);
        ph.poke(id);
        ph.poke(coreFeed);

        skip(12);
        // attacker, one transaction: push, poke, restore
        swap(key, true, -40e18, ZERO_BYTES);
        ph.poke(id);
        swap(key, false, -39.76e18, ZERO_BYTES);
        assertApproxEqAbs(_poolTick(), 0, 40); // pool is back
        (, int24 recorded,) = ph.latest(id);
        assertLt(recorded, -700); // the oracle is not

        // nobody pokes for 60s: the false sample owns the whole window
        skip(60);
        assertLt(ph.twapTick(id, 60), -700);
        vm.expectRevert();
        ph.twapGuarded(id, coreFeed, 60, false, 100);

        // an honest poke in the very next second would have capped the damage at 1s of weight
        ph.poke(id);
        skip(600);
        assertApproxEqAbs(ph.twapTick(id, 600), 0, 40);
        ph.twapGuarded(id, coreFeed, 600, false, 100);
    }

    function test_nativeCurrencyDecimals() public {
        MockERC20 t = new MockERC20("T", "T", 6);
        (PoolKey memory k,) =
            initPool(Currency.wrap(address(0)), Currency.wrap(address(t)), IHooks(address(0)), 3000, SQRT_PRICE_1_1);
        bytes32 feed = ph.createPoolFeed(k, 1);
        PriceHistory.Feed memory f = ph.getFeed(feed);
        assertEq(f.decimals0, 18);
        assertEq(f.decimals1, 6);
        // raw 1:1 means 1e-18 native costs 1e-6 token: 1 native = 1e12 tokens
        (uint256 p,) = ph.latestPrice(feed);
        assertEq(p, 1e30);
    }

    function test_extremeTicks() public {
        MockERC20 a = new MockERC20("A", "A", 18);
        MockERC20 b = new MockERC20("B", "B", 18);
        (Currency c0, Currency c1) = address(a) < address(b)
            ? (Currency.wrap(address(a)), Currency.wrap(address(b)))
            : (Currency.wrap(address(b)), Currency.wrap(address(a)));
        (PoolKey memory lo,) = initPool(c0, c1, IHooks(address(0)), 3000, TickMath.MIN_SQRT_PRICE);
        (PoolKey memory hi,) = initPool(c0, c1, IHooks(address(0)), 500, TickMath.MAX_SQRT_PRICE - 1);
        bytes32 fLo = ph.createPoolFeed(lo, 2);
        bytes32 fHi = ph.createPoolFeed(hi, 2);
        skip(1000);
        ph.poke(fLo);
        ph.poke(fHi);
        skip(1000);
        // tick history never overflows or reverts at the bounds
        assertEq(ph.twapTick(fLo, 2000), TickMath.MIN_TICK);
        assertEq(ph.twapTick(fHi, 2000), TickMath.MAX_TICK - 1);
        // the 1e18 price helper rounds to 0 at the bottom and still fits at the top
        assertEq(ph.twap(fLo, 2000), 0);
        assertGt(ph.twap(fHi, 2000), 1e56);
    }
}
