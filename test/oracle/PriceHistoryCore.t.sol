// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PriceHistory} from "../../src/oracle/PriceHistory.sol";
import {EL1ReadAdapter} from "../../src/oracle/EL1ReadAdapter.sol";
import {IHyperCoreReader} from "../../src/oracle/IHyperCoreReader.sol";
import {MockHyperCoreReader} from "../../src/oracle/MockHyperCoreReader.sol";

contract PriceHistoryCoreTest is Test {
    MockHyperCoreReader core;
    PriceHistory ph;
    uint32 constant BTC = 0;
    uint32 constant ETH = 1;
    uint32 constant T0 = 1_800_000_000;
    uint32 constant LAG = 30;
    bytes32 id;

    function setUp() public {
        vm.warp(T0);
        core = new MockHyperCoreReader();
        // PoolManager is unused by core feeds; any nonzero address will do.
        ph = new PriceHistory(core, IPoolManager(address(0xBEEF)), LAG);
        core.setOracle(BTC, 100_000e8);
        core.setMark(BTC, 100_100e8);
        id = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 16);
    }

    function _step(uint32 dt, uint64 px) internal {
        skip(dt);
        vm.roll(block.number + 1);
        core.setOracle(BTC, px);
        assertTrue(ph.poke(id));
    }

    // ------------------------------------------------------------ registry

    function test_feedIdIsDeterministic() public view {
        // id = keccak256(abi.encode(kind, key, minInterval, maxTickMove)); the plain feed is (1, 0)
        assertEq(id, keccak256(abi.encode(PriceHistory.Kind.CoreOracle, bytes32(uint256(BTC)), uint16(1), uint24(0))));
        assertEq(id, ph.coreFeedId(PriceHistory.Kind.CoreOracle, BTC));
        assertEq(id, ph.coreFeedIdWith(PriceHistory.Kind.CoreOracle, BTC, 1));
        assertTrue(id != ph.coreFeedIdWith(PriceHistory.Kind.CoreOracle, BTC, 15));
        assertTrue(id != ph.coreFeedId(PriceHistory.Kind.CoreMark, BTC));
        assertTrue(id != ph.coreFeedId(PriceHistory.Kind.CoreOracle, ETH));
    }

    function test_createIsPermissionlessAndIdempotent() public {
        _step(10, 101_000e8);
        vm.prank(address(0xA11CE));
        bytes32 again = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 4);
        assertEq(again, id);
        PriceHistory.Feed memory f = ph.getFeed(id);
        assertEq(f.cardinalityNext, 16); // not shrunk
        assertEq(f.index, 1); // history untouched
        ph.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 32);
        assertEq(ph.getFeed(id).cardinalityNext, 32);
    }

    function test_createRejectsBadKindAndMissingPrice() public {
        vm.expectRevert(PriceHistory.BadKind.selector);
        ph.createCoreFeed(PriceHistory.Kind.Pool, BTC, 1);
        vm.expectRevert(PriceHistory.BadKind.selector);
        ph.createCoreFeed(PriceHistory.Kind.None, BTC, 1);
        vm.expectRevert(PriceHistory.NoPrice.selector);
        ph.createCoreFeed(PriceHistory.Kind.CoreOracle, 77, 1);
        vm.expectRevert(PriceHistory.NoPrice.selector);
        ph.createCoreFeed(PriceHistory.Kind.CoreFunding, 77, 1);
    }

    function test_unknownFeedReverts() public {
        bytes32 nope = bytes32(uint256(1));
        vm.expectRevert(PriceHistory.UnknownFeed.selector);
        ph.poke(nope);
        vm.expectRevert(PriceHistory.UnknownFeed.selector);
        ph.twap(nope, 10);
        vm.expectRevert(PriceHistory.UnknownFeed.selector);
        ph.latest(nope);
        vm.expectRevert(PriceHistory.UnknownFeed.selector);
        ph.grow(nope, 10);
        vm.expectRevert(PriceHistory.UnknownFeed.selector);
        ph.age(nope);
    }

    function test_constructorRejectsZero() public {
        vm.expectRevert(PriceHistory.ZeroAddress.selector);
        new PriceHistory(IHyperCoreReader(address(0)), IPoolManager(address(1)), 0);
        vm.expectRevert(PriceHistory.ZeroAddress.selector);
        new PriceHistory(core, IPoolManager(address(0)), 0);
    }

    // ---------------------------------------------------------------- poke

    function test_onePokePerSecond() public {
        skip(5);
        core.setOracle(BTC, 101_000e8);
        assertTrue(ph.poke(id));
        core.setOracle(BTC, 999_000e8); // same second, even in a later block
        vm.roll(block.number + 1);
        assertFalse(ph.poke(id));
        (int256 v,, uint32 ts) = ph.latest(id);
        assertEq(v, 101_000e8);
        assertEq(ts, T0 + 5);
        assertEq(ph.getFeed(id).index, 1);
    }

    function test_pokeInCreationSecondIsNoop() public {
        assertFalse(ph.poke(id));
    }

    function test_pokerIsNotTrusted() public {
        // Any address pokes; the value comes from the reader, there is nothing to pass in.
        skip(7);
        core.setOracle(BTC, 123_456e8);
        vm.prank(address(0xBAD));
        ph.poke(id);
        (int256 v,,) = ph.latest(id);
        assertEq(v, 123_456e8);
    }

    function test_zeroPriceIsSkipped() public {
        _step(10, 110_000e8);
        skip(10);
        core.setOracle(BTC, 0);
        assertFalse(ph.poke(id));
        (int256 v,, uint32 ts) = ph.latest(id);
        assertEq(v, 110_000e8);
        assertEq(ts, T0 + 10);
        assertEq(ph.age(id), 10);
    }

    function test_laggingSourceIsSkipped() public {
        skip(10);
        core.setLag(LAG + 1);
        assertFalse(ph.poke(id));
        core.setLag(LAG);
        assertTrue(ph.poke(id));
    }

    /// @notice Regression: a reverting reader used to revert `poke` (and with it a whole
    ///         `pokeMany` batch and any integrator that pokes before it reads).
    function test_readerRevertIsSkippedNotBubbled() public {
        skip(10);
        core.setBroken(true);
        assertFalse(ph.poke(id));
        assertEq(ph.age(id), 10);
        vm.expectRevert(PriceHistory.NoPrice.selector);
        ph.createCoreFeed(PriceHistory.Kind.CoreMark, BTC, 1);
        core.setBroken(false);
        assertTrue(ph.poke(id));
    }

    function test_pokeMany() public {
        bytes32 mark = ph.createCoreFeed(PriceHistory.Kind.CoreMark, BTC, 4);
        bytes32[] memory ids = new bytes32[](2);
        ids[0] = id;
        ids[1] = mark;
        assertEq(ph.pokeMany(ids), 0);
        skip(3);
        assertEq(ph.pokeMany(ids), 2);
        assertEq(ph.pokeMany(ids), 0);
        (int256 v,,) = ph.latest(mark);
        assertEq(v, 100_100e8);
    }

    // ---------------------------------------------------------------- twap

    function test_twapMultiBlockSequence() public {
        // 100k held 60s, 110k held 30s, 90k held 10s (then extrapolated).
        _step(60, 110_000e8);
        _step(30, 90_000e8);
        skip(10);
        uint256 expected = (uint256(100_000e8) * 60 + uint256(110_000e8) * 30 + uint256(90_000e8) * 10) / 100;
        assertEq(ph.twap(id, 100), expected);
        assertEq(ph.twap(id, 10), 90_000e8);
        assertEq(ph.twap(id, 40), (uint256(110_000e8) * 30 + uint256(90_000e8) * 10) / 40);
        // window that starts mid-interval (interpolation)
        assertEq(ph.twap(id, 55), (uint256(100_000e8) * 15 + uint256(110_000e8) * 30 + uint256(90_000e8) * 10) / 55);
    }

    function test_twapMatchesPerSecondBruteForce() public {
        uint64[6] memory px = [uint64(99_000e8), 101_500e8, 98_250e8, 120_000e8, 60_000e8, 100_001e8];
        uint32[6] memory dts = [uint32(7), 13, 1, 40, 3, 29];
        uint256[] memory perSecond = new uint256[](200);
        uint256 n;
        uint64 inForce = 100_000e8;
        for (uint256 i; i < 6; ++i) {
            for (uint256 s; s < dts[i]; ++s) perSecond[n++] = inForce;
            _step(dts[i], px[i]);
            inForce = px[i];
        }
        for (uint256 s; s < 11; ++s) perSecond[n++] = inForce;
        skip(11);
        for (uint32 w = 1; w <= n; ++w) {
            uint256 sum;
            for (uint256 s = n - w; s < n; ++s) sum += perSecond[s];
            assertEq(ph.twap(id, w), sum / w, "window");
        }
    }

    function test_observe() public {
        _step(60, 110_000e8);
        skip(40);
        uint32[] memory ago = new uint32[](4);
        ago[0] = 100;
        ago[1] = 70;
        ago[2] = 40;
        ago[3] = 0;
        (int56[] memory tc, int160[] memory vc) = ph.observe(id, ago);
        assertEq(vc[0], 0);
        assertEq(vc[1], int160(uint160(100_000e8)) * 30);
        assertEq(vc[2], int160(uint160(100_000e8)) * 60);
        assertEq(vc[3], int160(uint160(100_000e8)) * 60 + int160(uint160(110_000e8)) * 40);
        (, int24 tickNow,) = ph.latest(id);
        assertEq(tc[3] - tc[2], int56(tickNow) * 40);
        assertGt(tc[1], tc[0]);
    }

    function test_windowBeyondHistoryReverts() public {
        _step(60, 110_000e8);
        assertEq(ph.oldestTimestamp(id), T0);
        ph.twap(id, 60);
        vm.expectRevert(abi.encodeWithSelector(PriceHistory.TooOld.selector, T0, T0 - 1));
        ph.twap(id, 61);
    }

    function test_zeroWindowReverts() public {
        vm.expectRevert(PriceHistory.ZeroWindow.selector);
        ph.twap(id, 0);
    }

    function test_cardinalityOneOnlyExtrapolates() public {
        core.setOracle(ETH, 4_000e8);
        bytes32 e = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ETH, 1);
        skip(10);
        assertEq(ph.twap(e, 10), 4_000e8);
        core.setOracle(ETH, 5_000e8);
        ph.poke(e); // overwrites the only slot
        skip(5);
        assertEq(ph.twap(e, 5), 5_000e8);
        vm.expectRevert();
        ph.twap(e, 6);
    }

    // ----------------------------------------------------------- staleness

    function test_staleness() public {
        _step(10, 101_000e8);
        skip(120);
        assertEq(ph.age(id), 120);
        assertFalse(ph.isStale(id, 120));
        assertTrue(ph.isStale(id, 119));
        ph.checkFresh(id, 120);
        assertEq(ph.twapFresh(id, 60, 120), 101_000e8);
        vm.expectRevert(abi.encodeWithSelector(PriceHistory.Stale.selector, uint32(120), uint32(119)));
        ph.checkFresh(id, 119);
        vm.expectRevert(abi.encodeWithSelector(PriceHistory.Stale.selector, uint32(120), uint32(60)));
        ph.twapFresh(id, 60, 60);
        ph.poke(id);
        assertEq(ph.age(id), 0);
        ph.twapFresh(id, 60, 0);
    }

    // --------------------------------------------------------- ring buffer

    function test_ringWrapsAndForgets() public {
        core.setOracle(ETH, 1_000e8);
        bytes32 e = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ETH, 5);
        // 13 pokes, 10s apart, price = 1000 + i
        for (uint64 i = 1; i <= 13; ++i) {
            skip(10);
            core.setOracle(ETH, (1_000 + i) * 1e8);
            ph.poke(e);
        }
        PriceHistory.Feed memory f = ph.getFeed(e);
        assertEq(f.cardinality, 5);
        assertEq(f.index, 13 % 5);
        // 5 slots hold pokes 9..13, so the oldest is poke 9 at T0+90.
        assertEq(ph.oldestTimestamp(e), T0 + 90);
        skip(4);
        // prices in force: 1009 for 10s, 1010, 1011, 1012 for 10s each, 1013 for 4s
        uint256 expected = (uint256(1_009e8 + 1_010e8 + 1_011e8 + 1_012e8) * 10 + uint256(1_013e8) * 4) / 44;
        assertEq(ph.twap(e, 44), expected);
        assertEq(ph.twap(e, 14), (uint256(1_012e8) * 10 + uint256(1_013e8) * 4) / 14);
        vm.expectRevert(abi.encodeWithSelector(PriceHistory.TooOld.selector, T0 + 90, T0 + 89));
        ph.twap(e, 45);
    }

    function test_growTakesEffectAtWrap() public {
        core.setOracle(ETH, 1_000e8);
        bytes32 e = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ETH, 3);
        for (uint64 i = 1; i <= 4; ++i) {
            skip(10);
            core.setOracle(ETH, (1_000 + i) * 1e8);
            ph.poke(e);
        }
        // index is 1 after 4 pokes on 3 slots
        assertEq(ph.getFeed(e).index, 1);
        vm.prank(address(0xCAFE));
        ph.grow(e, 6);
        assertEq(ph.getFeed(e).cardinality, 3);
        assertEq(ph.getFeed(e).cardinalityNext, 6);
        assertFalse(ph.observationAt(e, 4).initialized);
        for (uint64 i = 5; i <= 9; ++i) {
            skip(10);
            core.setOracle(ETH, (1_000 + i) * 1e8);
            ph.poke(e);
            // every retained window stays exact while the buffer is half-grown
            uint32 span = uint32(block.timestamp) - ph.oldestTimestamp(e);
            uint256 sum;
            for (uint64 k = 0; k < span / 10; ++k) sum += uint256((1_000 + i - 1 - k) * 1e8) * 10;
            assertEq(ph.twap(e, span), sum / span);
        }
        PriceHistory.Feed memory f = ph.getFeed(e);
        assertEq(f.cardinality, 6);
        // pokes 5,6 -> slots 2,3 (grow kicked in at slot 2), 7,8 -> 4,5, 9 -> 0
        assertEq(f.index, 0);
        assertEq(ph.oldestTimestamp(e), T0 + 40);
        ph.grow(e, 2); // shrinking is a no-op
        assertEq(ph.getFeed(e).cardinalityNext, 6);
    }

    /// @notice Documents a limit: history spans `cardinality` observations, not a fixed time.
    ///         Someone poking every second shrinks the readable window to `cardinality` seconds.
    function test_densePokesShortenHistory() public {
        core.setOracle(ETH, 1_000e8);
        bytes32 e = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ETH, 8);
        for (uint256 i; i < 20; ++i) {
            skip(60);
            ph.poke(e);
        }
        assertEq(uint32(block.timestamp) - ph.oldestTimestamp(e), 7 * 60);
        for (uint256 i; i < 8; ++i) {
            skip(1);
            ph.poke(e);
        }
        assertEq(uint32(block.timestamp) - ph.oldestTimestamp(e), 7);
        vm.expectRevert();
        ph.twap(e, 60);
    }

    function test_maxCardinality() public {
        core.setOracle(ETH, 1_000e8);
        bytes32 e = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ETH, 1);
        vm.pauseGasMetering();
        ph.grow(e, ph.MAX_CARDINALITY());
        vm.resumeGasMetering();
        assertEq(ph.getFeed(e).cardinalityNext, 65535);
        skip(1);
        ph.poke(e);
        skip(1);
        ph.poke(e);
        assertEq(ph.getFeed(e).cardinality, 65535);
        assertEq(ph.getFeed(e).index, 2);
        assertEq(ph.twap(e, 2), 1_000e8);
    }

    // ------------------------------------------------------ extreme prices

    function test_extremePrices() public {
        core.setOracle(ETH, 1);
        bytes32 e = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ETH, 8);
        (int256 v, int24 tick,) = ph.latest(e);
        assertEq(v, 1);
        assertEq(tick, 0);
        skip(1000);
        core.setOracle(ETH, type(uint64).max);
        ph.poke(e);
        (v, tick,) = ph.latest(e);
        assertEq(v, int256(uint256(type(uint64).max)));
        assertEq(tick, 443_636); // floor(log_1.0001(2^64 - 1))
        skip(1000);
        assertEq(ph.twap(e, 1000), type(uint64).max);
        assertEq(ph.twap(e, 2000), (uint256(type(uint64).max) * 1000 + 1000) / 2000);
        assertEq(ph.twapTick(e, 2000), 443_636 / 2);
        assertEq(ph.geoTwap(e, 1000) / 1e16, uint256(type(uint64).max) / 1e16);
        (uint256 p,) = ph.latestPrice(e);
        assertEq(p, type(uint64).max);
    }

    function testFuzz_tickBracketsPrice(uint64 px) public {
        px = uint64(bound(px, 1e4, type(uint64).max));
        core.setOracle(ETH, px);
        bytes32 e = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, ETH, 1);
        skip(100);
        // constant price: geometric mean is the price, to tick resolution (1 bp) from below
        uint256 g = ph.geoTwap(e, 100);
        assertLe(g, px);
        assertGe(g, uint256(px) * 9_998 / 10_000);
        assertEq(ph.twap(e, 100), px);
    }

    // ------------------------------------------------------- mark + funding

    function test_markFeedIsSeparate() public {
        bytes32 mark = ph.createCoreFeed(PriceHistory.Kind.CoreMark, BTC, 4);
        skip(10);
        assertEq(ph.twap(mark, 10), 100_100e8);
        assertEq(ph.twap(id, 10), 100_000e8);
    }

    function test_funding() public {
        core.setFunding(BTC, 1250); // 0.00125% per hour
        bytes32 f = ph.createCoreFeed(PriceHistory.Kind.CoreFunding, BTC, 8);
        skip(3600);
        core.setFunding(BTC, -5000); // shorts pay 0.005% per hour
        ph.poke(f);
        skip(1800);
        // one hour at +1250e-8, half an hour at -5000e-8
        int256 expected = int256(1250) * 1e10 - int256(5000) * 1e10 / 2;
        assertEq(ph.fundingSince(f, T0), expected);
        assertEq(ph.fundingSince(f, T0 + 3600), -int256(5000) * 1e10 / 2);
        assertEq(ph.fundingSince(f, T0 + 1800), int256(1250) * 1e10 / 2 - int256(5000) * 1e10 / 2);
        assertEq(ph.fundingSince(f, uint32(block.timestamp)), 0);
        assertEq(ph.avgFunding(f, 1800), -int256(5000) * 1e10);
        assertEq(ph.avgFunding(f, 5400), (int256(1250) * 3600 - int256(5000) * 1800) * 1e10 / 5400);
        (int256 v, int24 tick,) = ph.latest(f);
        assertEq(v, -5000);
        assertEq(tick, 0);

        vm.expectRevert(PriceHistory.FutureTimestamp.selector);
        ph.fundingSince(f, uint32(block.timestamp) + 1);
        vm.expectRevert(abi.encodeWithSelector(PriceHistory.TooOld.selector, T0, T0 - 1));
        ph.fundingSince(f, T0 - 1);
    }

    function test_fundingExtremes() public {
        core.setFunding(BTC, type(int64).min);
        bytes32 f = ph.createCoreFeed(PriceHistory.Kind.CoreFunding, BTC, 4);
        skip(7200);
        assertEq(ph.fundingSince(f, T0), int256(type(int64).min) * 2 * 1e10);
        core.setFunding(BTC, type(int64).max);
        ph.poke(f);
        skip(7200);
        assertEq(ph.avgFunding(f, 7200), int256(type(int64).max) * 1e10);
        assertEq(ph.avgFunding(f, 14400), (int256(type(int64).max) + int256(type(int64).min)) * 1e10 / 2);
    }

    function test_kindChecks() public {
        bytes32 f = ph.createCoreFeed(PriceHistory.Kind.CoreFunding, BTC, 4);
        skip(10);
        vm.expectRevert(PriceHistory.WrongKind.selector);
        ph.twap(f, 10);
        vm.expectRevert(PriceHistory.WrongKind.selector);
        ph.geoTwap(f, 10);
        vm.expectRevert(PriceHistory.WrongKind.selector);
        ph.twapTick(f, 10);
        vm.expectRevert(PriceHistory.WrongKind.selector);
        ph.latestPrice(f);
        vm.expectRevert(PriceHistory.WrongKind.selector);
        ph.fundingSince(id, T0);
        vm.expectRevert(PriceHistory.WrongKind.selector);
        ph.avgFunding(id, 10);
        vm.expectRevert(PriceHistory.WrongKind.selector);
        ph.basis(id, id, 10, false);
    }

    // -------------------------------------------------------------- adapter

    function test_adapterPassesThrough() public {
        // The mock stands in for the precompile; the adapter stands in front of it.
        EL1ReadAdapter adapter = new EL1ReadAdapter(address(core));
        PriceHistory viaAdapter = new PriceHistory(adapter, IPoolManager(address(0xBEEF)), LAG);
        core.setFunding(BTC, -42);
        bytes32 o = viaAdapter.createCoreFeed(PriceHistory.Kind.CoreOracle, BTC, 2);
        bytes32 m = viaAdapter.createCoreFeed(PriceHistory.Kind.CoreMark, BTC, 2);
        bytes32 f = viaAdapter.createCoreFeed(PriceHistory.Kind.CoreFunding, BTC, 2);
        (int256 v,,) = viaAdapter.latest(o);
        assertEq(v, 100_000e8);
        (v,,) = viaAdapter.latest(m);
        assertEq(v, 100_100e8);
        (v,,) = viaAdapter.latest(f);
        assertEq(v, -42);
        assertEq(adapter.coreTimestamp(), block.timestamp);
        vm.expectRevert(EL1ReadAdapter.ZeroAddress.selector);
        new EL1ReadAdapter(address(0));
    }
}
