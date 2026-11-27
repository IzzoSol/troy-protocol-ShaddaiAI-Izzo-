// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";

import {PoseidonFeed} from "../src/PoseidonFeed.sol";
import {PoseidonHook} from "../src/PoseidonHook.sol";
import {ICoreRead} from "../src/interfaces/IElysiumCore.sol";

contract PoseidonFeedTest is Test, Deployers {
    PoseidonFeed feed;
    PoseidonHook hook;
    address bot = address(0xB07);
    uint32 constant HYPE = 159;
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 11) | (1 << 7) | (1 << 6) | (1 << 2));

    function setUp() public {
        feed = new PoseidonFeed(address(this), bot);
        deployFreshManagerAndRouters();
        (currency0, currency1) = deployMintAndApprove2Currencies();
        address hookAddr = address(FLAGS | uint160(0x9050 << 16));
        deployCodeTo("PoseidonHook.sol:PoseidonHook", abi.encode(manager, ICoreRead(address(feed)), address(this), address(0x7EA5), uint16(2000)), hookAddr);
        hook = PoseidonHook(hookAddr);
        key = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(hookAddr));
        hook.setConfig(key, PoseidonHook.Config({
            asset: HYPE, baseIs0: true, dec0: 18, dec1: 18, baseFee: 3000, maxFee: 100_000,
            calmBps: 20, slope: 100, depthBps: 50, imbalanceBps: 100, sampleSecs: 60, captureBps: 5000,
            openBps: 5000, source: PoseidonHook.PriceSource.Oracle
        }));
        manager.initialize(key, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(key, ModifyLiquidityParams(-6000, 6000, 1000e18, 0), "");
    }

    function test_onlyPusher() public {
        vm.expectRevert(PoseidonFeed.NotPusher.selector);
        feed.push(HYPE, 1e8, 1e8, 1, 1);
    }

    function test_freshTickServed() public {
        vm.prank(bot);
        feed.push(HYPE, 1.2e8, 1.19e8, 10e8, 30e8);
        assertEq(feed.markPx(HYPE), 1.2e8);
        (uint64 b, uint64 a) = feed.depth(HYPE, 50);
        assertEq(b, 10e8);
        assertEq(a, 30e8);
    }

    function test_staleTickReadsAsMissing() public {
        vm.prank(bot);
        feed.push(HYPE, 1e8, 1e8, 100e8, 900e8);
        vm.warp(block.timestamp + 31);
        assertEq(feed.markPx(HYPE), 0);
        (uint64 b, uint64 a) = feed.depth(HYPE, 50);
        assertEq(b + a, 0);
    }

    function test_hookUsesFeed_stormThenStaleFallsBackToBase() public {
        vm.prank(bot);
        feed.push(HYPE, 1e8, 1e8, 100e8, 900e8); // sellers stacked
        (uint24 storm,,) = hook.quoteFee(key, true);
        assertEq(storm, 9000);
        vm.warp(block.timestamp + 31); // pusher died
        (uint24 calm,,) = hook.quoteFee(key, true);
        assertEq(calm, 3000, "a dead pusher can never raise fees");
    }

    function test_pushMany() public {
        uint32[] memory as_ = new uint32[](2);
        as_[0] = HYPE;
        as_[1] = 7;
        uint64[] memory d = new uint64[](8);
        (d[0], d[1], d[2], d[3]) = (1e8, 1e8, 1, 2);
        (d[4], d[5], d[6], d[7]) = (2e8, 2e8, 3, 4);
        vm.prank(bot);
        feed.pushMany(as_, d);
        assertEq(feed.markPx(7), 2e8);
    }

    function test_adminOnlyOwner() public {
        vm.prank(bot);
        vm.expectRevert(PoseidonFeed.NotOwner.selector);
        feed.setPusher(bot, false);
    }

    // ------------------------------------------- v2: bounds on what a pusher key can do

    function _push(uint64 px) internal {
        vm.prank(bot);
        feed.push(HYPE, px, px, 1, 1);
    }

    /// v1 stored whatever a pusher sent: one push could move the price 10x.
    function test_v2_pushIsClampedToTheStepBound() public {
        _push(1e8);
        _push(10e8);
        assertEq(feed.markPx(HYPE), 1.05e8, "+5% per push at most");
        assertEq(feed.oraclePx(HYPE), 1.05e8);
        _push(0.1e8);
        assertEq(feed.markPx(HYPE), 0.9975e8, "-5% of the previous tick");
    }

    function test_v2_pushesAreClampedToTheWindowBound() public {
        _push(1e8);
        for (uint256 i; i < 10; ++i) {
            vm.warp(block.timestamp + 2);
            _push(10e8);
        }
        assertEq(feed.markPx(HYPE), 1.2e8, "+20% inside one 5-minute window, however many pushes");
        vm.warp(block.timestamp + 300); // next window anchors at the last price
        _push(10e8);
        assertEq(feed.markPx(HYPE), 1.26e8);
    }

    function test_v2_markAndOracleAreBoundedSeparately_depthIsFree() public {
        _push(1e8);
        vm.prank(bot);
        feed.push(HYPE, 1.02e8, 2e8, 5e8, 9e8);
        assertEq(feed.markPx(HYPE), 1.02e8, "inside the bound: stored as pushed");
        assertEq(feed.oraclePx(HYPE), 1.05e8, "outside: clamped");
        (uint64 b, uint64 a) = feed.depth(HYPE, 50);
        assertEq(b, 5e8);
        assertEq(a, 9e8);
    }

    function test_v2_aClampedPushCannotMaxOutPoseidon() public {
        vm.prank(bot);
        feed.push(HYPE, 1e8, 1e8, 500e8, 500e8);
        vm.prank(bot);
        feed.push(HYPE, 1e8, 0.5e8, 500e8, 500e8); // a stolen key claims the oracle halved
        (uint24 sell, int256 gap,) = hook.quoteFee(key, true);
        assertEq(gap, -500, "the hook sees a 5% move, not 50%");
        assertEq(sell, 3000 + (500 - 30) * 50);
    }

    function test_v2_zeroPricesRejected() public {
        vm.startPrank(bot);
        vm.expectRevert(PoseidonFeed.BadTick.selector);
        feed.push(HYPE, 0, 1e8, 1, 1);
        vm.expectRevert(PoseidonFeed.BadTick.selector);
        feed.push(HYPE, 1e8, 0, 1, 1); // v1 accepted a zero oracle
        vm.stopPrank();
    }

    function test_v2_ownerCanReseedWithoutBounds() public {
        _push(1e8);
        vm.prank(bot);
        vm.expectRevert(PoseidonFeed.NotOwner.selector);
        feed.reseed(HYPE, 3e8, 3e8);
        feed.reseed(HYPE, 3e8, 3e8);
        assertEq(feed.markPx(HYPE), 3e8);
        _push(4e8);
        assertEq(feed.markPx(HYPE), 3.15e8, "bounds apply again from the new anchor");
    }

    function test_v2_adminBoundsHaveHardCeilings() public {
        vm.expectRevert(PoseidonFeed.BadParams.selector);
        feed.setMaxAge(301); // v1: any value, so stale data could be made to read as fresh for ever
        vm.expectRevert(PoseidonFeed.BadParams.selector);
        feed.setMaxAge(0);
        feed.setMaxAge(60);
        vm.expectRevert(PoseidonFeed.BadParams.selector);
        feed.setBounds(2001, 5000, 300);
        vm.expectRevert(PoseidonFeed.BadParams.selector);
        feed.setBounds(500, 5001, 300);
        vm.expectRevert(PoseidonFeed.BadParams.selector);
        feed.setBounds(500, 400, 300);
        vm.expectRevert(PoseidonFeed.BadParams.selector);
        feed.setBounds(500, 2000, 59);
        vm.expectRevert(PoseidonFeed.BadParams.selector);
        feed.setBounds(0, 2000, 300);
        feed.setBounds(100, 300, 60);
        _push(1e8);
        _push(2e8);
        assertEq(feed.markPx(HYPE), 1.01e8);
    }

    function test_v2_tinyPricesCanStillMove() public {
        _push(3);
        _push(100);
        assertEq(feed.markPx(HYPE), 4, "one unit when the percentage rounds to nothing");
    }

    function test_v2_updatedAt() public {
        assertEq(feed.updatedAt(HYPE), 0);
        vm.warp(1000);
        _push(1e8);
        assertEq(feed.updatedAt(HYPE), 1000);
    }
}
