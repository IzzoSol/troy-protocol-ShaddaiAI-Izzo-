// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";

import {HermesHook} from "../src/HermesHook.sol";

contract HermesHookTest is Test, Deployers {
    using StateLibrary for IPoolManager;
    using CurrencyLibrary for Currency;

    HermesHook hook;
    PoolKey mainKey;   // the meme's existing pool (no hook, 1% fee like a pad)
    PoolKey sisterKey; // our pool, 0.3%
    address treasury = address(0x7EA5);
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 7) | (1 << 6));

    function setUp() public {
        deployFreshManagerAndRouters();
        (currency0, currency1) = deployMintAndApprove2Currencies();
        address a = address(FLAGS | uint160(0x4E4E << 16));
        deployCodeTo("HermesHook.sol:HermesHook", abi.encode(manager, address(this), treasury), a);
        hook = HermesHook(a);
        mainKey = PoolKey(currency0, currency1, 10_000, 200, IHooks(address(0)));
        manager.initialize(mainKey, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(mainKey, ModifyLiquidityParams(-60_000, 60_000, 1_000e18, 0), "");
    }

    function _sister(bool quoteIs0, uint24 fee) internal returns (PoolKey memory k) {
        k = PoolKey(currency0, currency1, fee, 60, IHooks(address(hook)));
        hook.register(k, mainKey, quoteIs0);
        manager.initialize(k, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(k, ModifyLiquidityParams(-60_000, 60_000, 300e18, 0), "");
    }

    function _swap(PoolKey memory k, bool zeroForOne, int256 amount) internal {
        swapRouter.swap(k, SwapParams(zeroForOne, amount, zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
    }

    function _sqrt(PoolKey memory k) internal view returns (uint160 s) {
        (s,,,) = manager.getSlot0(k.toId());
    }

    // ---------------------------------------------------------- registration

    function test_register_rules() public {
        PoolKey memory k = PoolKey(currency0, currency1, 3000, 60, IHooks(address(hook)));
        // main pool not live
        PoolKey memory deadMain = PoolKey(currency0, currency1, 500, 10, IHooks(address(0)));
        vm.expectRevert(HermesHook.BadSister.selector);
        hook.register(k, deadMain, false);
        // main pool cannot be a Hermes pool
        vm.expectRevert(HermesHook.BadSister.selector);
        hook.register(k, k, false);
        // works once
        hook.register(k, mainKey, false);
        vm.expectRevert(HermesHook.BadSister.selector);
        hook.register(k, mainKey, false);
    }

    function test_unregisteredPoolCannotInitialise() public {
        PoolKey memory k = PoolKey(currency0, currency1, 3000, 60, IHooks(address(hook)));
        vm.expectRevert();
        manager.initialize(k, SQRT_PRICE_1_1);
    }

    function test_anyoneCanRegister() public {
        PoolKey memory k = PoolKey(currency0, currency1, 3000, 60, IHooks(address(hook)));
        vm.prank(address(0xBEEF));
        hook.register(k, mainKey, false);
        (, , bool set) = hook.sisters(k.toId());
        assertTrue(set);
    }

    // ------------------------------------------------------------- capture

    function test_noGap_noCapture() public {
        sisterKey = _sister(false, 3000);
        _swap(sisterKey, true, -1e15);
        assertEq(hook.totalCaptured(currency1), 0);
    }

    function test_mainPoolMove_capturedBeforeNextSisterSwap() public {
        sisterKey = _sister(false, 3000);
        _swap(mainKey, false, -30e18); // a buyer pumps the token (c0) in the pad pool by ~6%
        uint160 mainBefore = _sqrt(mainKey);
        (uint256 fg0Before, uint256 fg1Before) = manager.getFeeGrowthGlobals(sisterKey.toId());
        fg0Before;
        _swap(sisterKey, true, -1e14); // any tiny trade in the sister pool triggers Hermes
        uint256 cap = hook.totalCaptured(currency1);
        assertGt(cap, 0, "arbitrage captured in the quote token");
        assertGt(manager.balanceOf(treasury, currency1.toId()), 0, "Troy claims");
        assertGt(manager.balanceOf(tx.origin, currency1.toId()), 0, "cashback to the trader");
        (uint128 pending,) = hook.drips(sisterKey.toId());
        assertEq(pending, hook.totalToLPs(currency1), "LP share held, not donated in the same block");
        assertGt(pending, 0, "LP share waiting in the drip, released over 10 minutes");
        vm.warp(block.timestamp + 600);
        _swap(sisterKey, true, -1e14); // next trade after the drip window pays it all out
        (, uint256 fg1After) = manager.getFeeGrowthGlobals(sisterKey.toId());
        assertGt(fg1After, fg1Before, "LP share donated as fees after the drip");
        uint256 firstShare = pending;
        (pending,) = hook.drips(sisterKey.toId());
        assertEq(pending, hook.totalToLPs(currency1) - firstShare, "first share fully paid; only a new capture's share waits");
        assertLt(_sqrt(mainKey), mainBefore, "Hermes sold the token back into the pad pool");
        // split adds up
        assertEq(hook.totalToLPs(currency1) + hook.totalToTroy(currency1) + hook.totalCashback(currency1), hook.totalCaptured(currency1));
    }

    function test_afterArb_pricesWithinTheFeeBand() public {
        sisterKey = _sister(false, 3000);
        _swap(mainKey, false, -30e18);
        _swap(sisterKey, true, -1e14);
        uint256 sM = _sqrt(mainKey);
        uint256 sS = _sqrt(sisterKey);
        uint256 hi = sM > sS ? sM : sS;
        uint256 lo = sM > sS ? sS : sM;
        // price ratio = (hi/lo)^2 must be inside the two fees (1% + 0.3%) plus a margin for the 90% sizing
        assertLt(hi * 1e6 / lo, 1_000_000 + 9_000, "gap closed to inside the fees");
    }

    function test_sisterSwapGap_capturedAfterIt() public {
        sisterKey = _sister(false, 3000);
        _swap(sisterKey, true, -20e18); // big sell in the sister pool opens a gap against the pad pool
        assertGt(hook.totalCaptured(currency1), 0);
    }

    function test_smallGapInsideFees_noCapture() public {
        sisterKey = _sister(false, 3000);
        _swap(mainKey, false, -1e18); // ~0.2% move, below the 1.3% of combined fees
        _swap(sisterKey, true, -1e14);
        assertEq(hook.totalCaptured(currency1), 0);
    }

    function test_emptyMainPool_swapStillWorks() public {
        PoolKey memory emptyMain = PoolKey(currency0, currency1, 500, 10, IHooks(address(0)));
        manager.initialize(emptyMain, SQRT_PRICE_1_1);
        PoolKey memory k = PoolKey(currency0, currency1, 3000, 60, IHooks(address(hook)));
        hook.register(k, emptyMain, false);
        manager.initialize(k, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(k, ModifyLiquidityParams(-60_000, 60_000, 300e18, 0), "");
        _swap(k, true, -1e18);
        assertEq(hook.totalCaptured(currency1), 0);
    }

    function test_tokenIsCurrency1_quoteIsCurrency0() public {
        sisterKey = _sister(true, 3000); // quote = currency0 (like native HYPE, which sorts first)
        _swap(mainKey, true, -30e18);    // sell c0 into the pad pool: token (c1) gets dearer there
        _swap(sisterKey, false, -1e14);
        assertGt(hook.totalCaptured(currency0), 0, "profit in the quote, currency0");
        assertEq(hook.totalCaptured(currency1), 0);
        assertGt(manager.balanceOf(treasury, currency0.toId()), 0);
    }

    function test_repeatedMoves_keepCapturing() public {
        sisterKey = _sister(false, 3000);
        for (uint256 i; i < 4; ++i) {
            _swap(mainKey, i % 2 == 0, -20e18);
            _swap(sisterKey, true, -1e14);
        }
        assertGt(hook.totalCaptured(currency1), 0);
    }

    // ----------------------------------------------------------------- admin

    function test_split_rules() public {
        vm.expectRevert(HermesHook.BadSplit.selector);
        hook.setSplit(5000, 4000, 500); // does not add to 100%
        vm.expectRevert(HermesHook.BadSplit.selector);
        hook.setSplit(3000, 6500, 500); // Troy above 60%
        hook.setSplit(6000, 3000, 1000);
        vm.prank(address(0xBEEF));
        vm.expectRevert(HermesHook.NotOwner.selector);
        hook.setSplit(5000, 4000, 1000);
    }

    function test_captureOnlyCallableBySelf() public {
        vm.expectRevert(HermesHook.OnlySelf.selector);
        hook.capture(mainKey, mainKey, false, false, false, 0);
    }

    // ------------------------------------------------------------- review fixes

    function test_fix_thinSisterRange_swapsNeverBlocked() public {
        // reviewer's case: a sister with one narrow position far from the main price
        PoolKey memory k = PoolKey(currency0, currency1, 3000, 60, IHooks(address(hook)));
        hook.register(k, mainKey, false);
        manager.initialize(k, TickMath.getSqrtPriceAtTick(6000));
        modifyLiquidityRouter.modifyLiquidity(k, ModifyLiquidityParams(5940, 6060, 1e23, 0), "");
        _swap(k, false, -1e15); // buy
        _swap(k, true, -1e15);  // sell
    }

    function test_fix_unapprovedMainHookRejected() public {
        address fakeHook = address(uint160(0xBADBAD) << 100 | uint160(1 << 7));
        PoolKey memory badMain = PoolKey(currency0, currency1, 3000, 60, IHooks(fakeHook));
        PoolKey memory k = PoolKey(currency0, currency1, 3000, 60, IHooks(address(hook)));
        vm.expectRevert(HermesHook.BadSister.selector);
        hook.register(k, badMain, false);
    }

    function test_fix_ownerCanRepointSquattedSister() public {
        PoolKey memory k = PoolKey(currency0, currency1, 3000, 60, IHooks(address(hook)));
        vm.prank(address(0xBEEF));
        hook.register(k, mainKey, true); // squatter flips the quote side
        hook.repoint(k, mainKey, false);
        (, bool q,) = hook.sisters(k.toId());
        assertFalse(q);
        vm.prank(address(0xBEEF));
        vm.expectRevert(HermesHook.NotOwner.selector);
        hook.repoint(k, mainKey, true);
    }

    function test_fix_userPriceLimitRespected() public {
        sisterKey = _sister(false, 3000);
        _swap(mainKey, false, -30e18); // main pumps: pre-capture would raise the sister price
        uint160 cur = _sqrt(sisterKey);
        // a buyer allowing only +0.5% price movement must still get filled
        swapRouter.swap(sisterKey, SwapParams(false, -1e14, uint160(uint256(cur) * 10_025 / 10_000)),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
    }

    function test_fix_jitGetsOnlyASliver() public {
        sisterKey = _sister(false, 3000);
        _swap(mainKey, false, -30e18);
        _swap(sisterKey, true, -1e14); // capture: LP share pending
        uint256 pend = hook.totalToLPs(currency1);
        vm.warp(block.timestamp + 6); // JIT attacker shows up a few seconds later
        (, uint256 fgBefore) = manager.getFeeGrowthGlobals(sisterKey.toId());
        modifyLiquidityRouter.modifyLiquidity(sisterKey, ModifyLiquidityParams(-60, 60, 30_000e18, bytes32(uint256(7))), "");
        _swap(sisterKey, true, -1e14);
        (, uint256 fgAfter) = manager.getFeeGrowthGlobals(sisterKey.toId());
        // at most ~1% of the pending LP share can have been released 6 s into a 600 s drip
        uint256 liq = manager.getLiquidity(sisterKey.toId());
        uint256 released = (fgAfter - fgBefore) * liq / (1 << 128);
        assertLt(released, pend / 50, "JIT can only catch the drip released while it sits there");
    }

    // ------------------------------------------------------------------ v2 fixes

    /// repoint() that flips the quote side while an LP drip is pending used to leave the drip in
    /// the old currency; the next swap tried to pay it in the new one and reverted.
    function test_v2_repointFlip_paysTheDripOutFirst_swapsKeepWorking() public {
        sisterKey = _sister(false, 3000);
        _swap(mainKey, false, -30e18);
        _swap(sisterKey, true, -1e14); // capture: drip pending in currency1 claims
        (uint128 pending,) = hook.drips(sisterKey.toId());
        assertGt(pending, 0);
        (, uint256 fgBefore) = manager.getFeeGrowthGlobals(sisterKey.toId());
        hook.repoint(sisterKey, mainKey, true);
        (, uint256 fgAfter) = manager.getFeeGrowthGlobals(sisterKey.toId());
        uint256 paid = (fgAfter - fgBefore) * manager.getLiquidity(sisterKey.toId()) / (1 << 128);
        assertApproxEqAbs(paid, pending, 1e6, "the whole drip reached the LPs");
        (pending,) = hook.drips(sisterKey.toId());
        assertEq(pending, 0);
        assertEq(manager.balanceOf(address(hook), currency1.toId()), 0, "no claims stranded in the hook");
        vm.warp(block.timestamp + 60);
        _swap(sisterKey, true, -1e14);
        _swap(mainKey, true, -30e18);
        _swap(sisterKey, false, -1e14); // captures again, now with currency0 as quote
        assertGt(hook.totalCaptured(currency0), 0);
    }

    function test_v2_repointFlip_noLiquidity_dripGoesToTreasury() public {
        sisterKey = _sister(false, 3000);
        _swap(mainKey, false, -30e18);
        _swap(sisterKey, true, -1e14);
        (uint128 pending,) = hook.drips(sisterKey.toId());
        uint256 troyBefore = manager.balanceOf(treasury, currency1.toId());
        modifyLiquidityRouter.modifyLiquidity(sisterKey, ModifyLiquidityParams(-60_000, 60_000, -300e18, 0), "");
        hook.repoint(sisterKey, mainKey, true);
        assertEq(manager.balanceOf(treasury, currency1.toId()) - troyBefore, pending);
    }

    function test_v2_repointSameSide_leavesTheDripAlone() public {
        sisterKey = _sister(false, 3000);
        _swap(mainKey, false, -30e18);
        _swap(sisterKey, true, -1e14);
        (uint128 pending,) = hook.drips(sisterKey.toId());
        hook.repoint(sisterKey, mainKey, false);
        (uint128 afterRepoint,) = hook.drips(sisterKey.toId());
        assertEq(afterRepoint, pending);
    }

    function test_v2_unlockCallbackOnlyFromThePoolManager() public {
        vm.expectRevert();
        hook.unlockCallback(abi.encode(sisterKey, true));
    }

    /// A minProfit above int256's range used to wrap to a negative number and let a losing
    /// arbitrage through, which then reverted the trader's swap.
    function test_v2_hugeMinProfit_neverBlocksSwaps() public {
        sisterKey = _sister(false, 3000);
        hook.setParams(treasury, uint256(1) << 255);
        _swap(mainKey, false, -30e18);
        _swap(sisterKey, true, -1e14);
        assertEq(hook.totalCaptured(currency1), 0, "nothing can meet that minimum");
    }
}
