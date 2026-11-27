// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";

import {TroyGate} from "../src/TroyGate.sol";
import {TroyHedgeHook} from "../src/TroyHedgeHook.sol";
import {MockElysiumCore} from "../src/mocks/MockElysiumCore.sol";
import {IElysiumCoreWriter, ICoreRead} from "../src/interfaces/IElysiumCore.sol";

contract TroyHedgeHookTest is Test, Deployers {
    MockElysiumCore core;
    TroyGate gate;
    TroyHedgeHook hook;

    address owner = address(this);
    address account = address(0xACC7);
    uint32 constant HYPE = 159;

    // beforeAddLiquidity(11) | afterAddLiquidity(10) | afterRemoveLiquidity(8) | afterSwap(6)
    uint160 constant FLAGS = uint160((1 << 11) | (1 << 10) | (1 << 8) | (1 << 6));

    function setUp() public {
        deployFreshManagerAndRouters();
        (currency0, currency1) = deployMintAndApprove2Currencies();

        core = new MockElysiumCore();
        core.setMark(HYPE, 1e8); // pool starts at price 1:1, so mark = $1 keeps units simple
        core.setValue(account, 1_000_000e6);
        gate = new TroyGate(IElysiumCoreWriter(address(core)), ICoreRead(address(core)), address(0x5161), address(0xB11D), 5);

        address hookAddr = address(FLAGS | uint160(0x7707 << 16));
        deployCodeTo(
            "TroyHedgeHook.sol:TroyHedgeHook",
            abi.encode(manager, gate, HYPE, true, uint8(18), owner),
            hookAddr
        );
        hook = TroyHedgeHook(hookAddr);

        uint32[] memory assets = new uint32[](1);
        assets[0] = HYPE;
        vm.prank(account);
        gate.setAccountManager(address(this), true);
        gate.setMandate(address(hook), account, 10_000e8, 10_000e8, type(uint64).max, 2_000, uint40(block.timestamp + 365 days), assets);

        (key,) = initPool(currency0, currency1, IHooks(hookAddr), 3000, SQRT_PRICE_1_1);
        vm.prank(owner);
        hook.setPool(key);
    }

    function _full() internal view returns (int24 lo, int24 hi) {
        lo = TickMath.minUsableTick(key.tickSpacing);
        hi = TickMath.maxUsableTick(key.tickSpacing);
    }

    function _addFullRange(int256 liq) internal {
        (int24 lo, int24 hi) = _full();
        modifyLiquidityRouter.modifyLiquidity(key, ModifyLiquidityParams(lo, hi, liq, 0), "");
    }

    function _swap(bool zeroForOne, int256 amount) internal {
        swapRouter.swap(
            key,
            SwapParams({zeroForOne: zeroForOne, amountSpecified: amount, sqrtPriceLimitX96: zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    function test_rejectsConcentratedLiquidity() public {
        vm.expectRevert();
        modifyLiquidityRouter.modifyLiquidity(key, ModifyLiquidityParams(-120, 120, 1e18, 0), "");
    }

    function test_addLiquidity_opensShortMatchingPoolHype() public {
        _addFullRange(100e18); // L=100e18 at price 1 => ~100 HYPE in the pool
        (int64 target,) = hook.quote(key);
        assertApproxEqRel(int256(target), -100e8, 0.001e18, "target short ~100 HYPE");
        assertEq(hook.pending(), target, "order in flight for the whole gap");
        (, uint32 a,,) = gate.orders(1);
        assertEq(a, HYPE);
    }

    function test_fill_movesPendingIntoHedge() public {
        _addFullRange(100e18);
        int64 want = hook.pending();
        core.fill(1, true, uint64(-want));
        assertEq(hook.pending(), 0);
        assertEq(hook.hedge(), want);
        assertEq(gate.filledPosition(address(hook), HYPE), want);
    }

    function test_swapSellingHype_growsShort() public {
        _addFullRange(100e18);
        core.fill(1, true, uint64(-hook.pending()));
        int64 before = hook.hedge();
        vm.warp(block.timestamp + 10);
        _swap(true, -10e18); // trader sells 10 HYPE into the pool
        (int64 target,) = hook.quote(key);
        assertLt(target, before, "pool holds more HYPE, target short is bigger");
        assertEq(hook.pending(), target - before, "sell order for the difference");
    }

    function test_swapBuyingHype_shrinksShort_reduceOnly() public {
        _addFullRange(100e18);
        core.fill(1, true, uint64(-hook.pending()));
        vm.warp(block.timestamp + 10);
        _swap(false, -10e18); // trader buys HYPE out of the pool
        assertGt(hook.pending(), 0, "buy order covers part of the short");
        (,, bool isBuy,) = gate.orders(2);
        assertTrue(isBuy);
    }

    function test_smallDrift_belowThreshold_noOrder() public {
        _addFullRange(100e18);
        core.fill(1, true, uint64(-hook.pending()));
        vm.warp(block.timestamp + 10);
        _swap(true, -0.5e18); // ~0.5% drift < 2% threshold
        assertEq(hook.pending(), 0);
    }

    function test_cooldown_blocksBurst_pokeLater() public {
        _addFullRange(100e18);
        core.fill(1, true, uint64(-hook.pending()));
        vm.warp(block.timestamp + 10);
        _swap(true, -10e18);
        core.fill(2, true, uint64(-hook.pending()));
        _swap(true, -10e18); // same second: cooldown
        assertEq(hook.pending(), 0, "skipped during cooldown");
        vm.warp(block.timestamp + 3);
        hook.rebalance(key);
        assertLt(hook.pending(), 0, "poke catches up");
    }

    function test_mandateBreach_neverBlocksTrading() public {
        _addFullRange(100e18);
        gate.revoke(address(hook));
        vm.warp(block.timestamp + 10);
        _swap(true, -10e18); // must succeed even though the gate refuses
        assertLt(hook.pending(), 0, "only the first, pre-revoke order is in flight");
    }

    function test_missedFill_isRetried() public {
        _addFullRange(100e18);
        core.fill(1, true, 0); // IOC missed
        assertEq(hook.pending(), 0);
        assertEq(hook.hedge(), 0);
        vm.warp(block.timestamp + 3);
        hook.rebalance(key);
        assertLt(hook.pending(), 0, "retried");
    }

    function test_removeLiquidity_shrinksShort() public {
        _addFullRange(100e18);
        core.fill(1, true, uint64(-hook.pending()));
        vm.warp(block.timestamp + 10);
        _addFullRange(-50e18);
        assertGt(hook.pending(), 0, "buy back half the short");
    }

    function test_noMark_skips() public {
        core.setMark(HYPE, 0);
        _addFullRange(100e18);
        assertEq(hook.pending(), 0);
    }

    // ------------------------------------------------------------------ v2 fixes

    /// v1's public rebalance() took any pool key, so anyone could size the hedge off a pool of
    /// their own making.
    function test_v2_rebalanceRejectsAForeignPool() public {
        _addFullRange(100e18);
        (PoolKey memory other,) = initPool(currency0, currency1, IHooks(address(0)), 500, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(other, ModifyLiquidityParams(-887270, 887270, 5_000e18, 0), "");
        int64 pendingBefore = hook.pending();
        vm.warp(block.timestamp + 10);
        vm.expectRevert(TroyHedgeHook.WrongPool.selector);
        hook.rebalance(other);
        assertEq(hook.pending(), pendingBefore);
    }

    /// Anyone can create another pool with this hook; it must not move the hedge.
    function test_v2_aSecondPoolOnTheHook_doesNotMoveTheHedge() public {
        (PoolKey memory second,) = initPool(currency0, currency1, IHooks(address(hook)), 500, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(second, ModifyLiquidityParams(-887270, 887270, 5_000e18, 0), "");
        swapRouter.swap(second, SwapParams(true, -1e18, MIN_PRICE_LIMIT), PoolSwapTest.TestSettings(false, false), "");
        assertEq(hook.pending(), 0);
        assertEq(core.nextNonce(), 1, "no order was sent");
    }

    /// v1 read the mark with a plain call inside the liquidity callbacks: with the read down, LPs
    /// could not withdraw.
    function test_v2_readsDown_lpsCanStillWithdraw_andSwapsWork() public {
        _addFullRange(100e18);
        vm.warp(block.timestamp + 10);
        core.breakReads(true);
        _addFullRange(-50e18);
        _swap(true, -1e18);
        assertEq(core.nextNonce(), 2, "only the first hedge order went out");
    }

    function test_v2_poolIsNamedOnce_byTheOwner() public {
        vm.expectRevert(TroyHedgeHook.PoolAlreadySet.selector);
        hook.setPool(key);
        vm.prank(address(0xBEEF));
        vm.expectRevert(TroyHedgeHook.NotOwner.selector);
        hook.setPool(key);
    }

    function test_v2_paramBounds() public {
        vm.expectRevert(TroyHedgeHook.BadParams.selector);
        hook.setParams(200, 1e8, 2, 1_001); // a band above 100% used to underflow the sell price
        vm.expectRevert(TroyHedgeHook.BadParams.selector);
        hook.setParams(10_001, 1e8, 2, 50);
        hook.setParams(300, 2e8, 5, 100);
    }

    function test_v2_selfCallIsNotPublic() public {
        vm.expectRevert(TroyHedgeHook.OnlySelf.selector);
        hook.rebalanceFromHook(key);
    }
}
