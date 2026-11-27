// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {TroyGate} from "../src/TroyGate.sol";
import {TroyTwap} from "../src/TroyTwap.sol";
import {MockElysiumCore} from "../src/mocks/MockElysiumCore.sol";
import {IElysiumCoreWriter, ICoreRead, ICoreBridge} from "../src/interfaces/IElysiumCore.sol";

/// base = currency0 (HYPE), quote = currency1 (USD), both 18 decimals; pool starts at $1.
contract TroyTwapTest is Test, Deployers {
    using StateLibrary for IPoolManager;
    MockElysiumCore core;
    TroyGate gate;
    TroyTwap twap;
    address whale = makeAddr("whale");
    address account = address(0xACC7);
    uint32 constant HYPE = 10159; // spot asset id form (10000 + index)

    MockERC20 baseT;
    MockERC20 quoteT;

    function setUp() public {
        deployFreshManagerAndRouters();
        (currency0, currency1) = deployMintAndApprove2Currencies();
        baseT = MockERC20(Currency.unwrap(currency0));
        quoteT = MockERC20(Currency.unwrap(currency1));

        (key,) = initPool(currency0, currency1, IHooks(address(0)), 3000, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(key, ModifyLiquidityParams(-600, 600, 1000e18, 0), "");

        core = new MockElysiumCore();
        core.setMark(HYPE, 1e8);
        core.setImpact(HYPE, 1e8);
        core.setValue(account, 1_000_000e6);
        gate = new TroyGate(IElysiumCoreWriter(address(core)), ICoreRead(address(core)), address(0x5161), address(0xB11D), 5);
        twap = new TroyTwap(manager, gate, ICoreBridge(address(core)), key, HYPE, true, 18, 18);

        uint32[] memory assets = new uint32[](1);
        assets[0] = HYPE;
        vm.prank(account);
        gate.setAccountManager(address(this), true);
        gate.setMandate(address(twap), account, 1_000_000e8, type(uint64).max, type(uint64).max, 0, uint40(block.timestamp + 365 days), assets);

        // HyperCore inventory the mock pays out from
        baseT.transfer(address(core), 1_000_000e18);
        quoteT.transfer(address(core), 1_000_000e18);
        baseT.transfer(whale, 1_000e18);
        quoteT.transfer(whale, 1_000e18);
        vm.startPrank(whale);
        baseT.approve(address(twap), type(uint256).max);
        quoteT.approve(address(twap), type(uint256).max);
        vm.stopPrank();
    }

    function _create(bool buy, uint128 amt, uint32 slices, uint64 limit) internal returns (uint64 id) {
        vm.prank(whale);
        id = twap.create(buy, amt, slices, 60, limit);
    }

    function _order(uint64 id) internal view returns (TroyTwap.Order memory) {
        return twap.getOrder(id);
    }

    // ------------------------------------------------------------------ math

    function test_sqrtPriceAt_dollarIsOneToOne() public view {
        assertApproxEqRel(uint256(twap.sqrtPriceAt(1e8)), uint256(SQRT_PRICE_1_1), 1e9);
    }

    // ------------------------------------------------------------ pool only

    function test_poolCheaper_wholeSliceFillsInPool() public {
        core.setImpact(HYPE, 1.10e8); // HyperCore 10% more expensive
        uint64 id = _create(true, 10e18, 2, 1.2e8);
        uint256 b0 = baseT.balanceOf(whale);
        twap.execute(id);
        TroyTwap.Order memory o = _order(id);
        assertEq(o.remainingIn, 5e18, "half sliced, all in the pool");
        assertEq(o.inFlight, 0);
        assertEq(core.nextNonce(), 1, "nothing sent to HyperCore");
        assertGt(baseT.balanceOf(whale) - b0, 4.9e18, "HYPE delivered in the same tx");
    }

    // ---------------------------------------------------------- the split

    function test_coreCheaper_poolFillsToCorePrice_restGoesToCore() public {
        core.setImpact(HYPE, 1.001e8); // HyperCore at $1.001 (+5 bp costs = $1.0015 all in)
        uint64 id = _create(true, 100e18, 1, 1.05e8);
        twap.execute(id);
        TroyTwap.Order memory o = _order(id);
        assertGt(o.outPool, 0, "pool took the cheap part");
        assertGt(o.inFlight, 0, "rest on HyperCore");
        assertEq(core.nextNonce(), 2, "one IOC order emitted");
        (uint160 cur,,,) = manager.getSlot0(key.toId());
        assertApproxEqRel(uint256(cur), uint256(twap.sqrtPriceAt(1.0015e8)), 1e14, "pool stopped at HyperCore's all-in price");
        // the pool was walked up to about HyperCore's all-in price, not past it
        (uint64 oid, uint128 amountIn, uint64 sz, uint64 px) = twap.pending(1);
        assertEq(oid, id);
        assertEq(px, 1.05e8 < uint64(1.001e8 * 10_030 / 10_000) ? 1.05e8 : uint64(1.001e8 * 10_030 / 10_000), "IOC band");
        assertGt(sz, 0);

        // keeper fills everything at $1.001
        uint256 b0 = baseT.balanceOf(whale);
        uint256 q0 = quoteT.balanceOf(whale);
        core.fillAt(1, true, sz, 1.001e8);
        assertEq(baseT.balanceOf(whale) - b0, uint256(sz) * 1e10, "HYPE from HyperCore");
        uint256 spent = uint256(sz) * 1.001e8 * 1e18 / 1e16;
        assertEq(quoteT.balanceOf(whale) - q0, amountIn - spent, "order closed, leftover refunded to owner");
        assertEq(_order(id).inFlight, 0);
    }

    function test_partialCoreFill_refundReturnsToOrder() public {
        core.setImpact(HYPE, 1.001e8);
        uint64 id = _create(true, 200e18, 2, 1.05e8);
        twap.execute(id);
        (, uint128 amountIn, uint64 sz,) = twap.pending(1);
        uint128 before = _order(id).remainingIn;
        core.fillAt(1, true, sz / 2, 1.001e8);
        TroyTwap.Order memory o = _order(id);
        uint256 spent = uint256(sz / 2) * 1.001e8 * 1e18 / 1e16;
        assertEq(o.remainingIn, before + (amountIn - spent), "unfilled half back in the order");
        assertEq(o.outCore, uint256(sz / 2) * 1e10);
    }

    function test_coreMiss_fullRefund() public {
        core.setImpact(HYPE, 1.001e8);
        uint64 id = _create(true, 200e18, 2, 1.05e8);
        twap.execute(id);
        (, uint128 amountIn,,) = twap.pending(1);
        uint128 before = _order(id).remainingIn;
        core.fill(1, false, 0);
        assertEq(_order(id).remainingIn, before + amountIn);
        assertEq(_order(id).inFlight, 0);
    }

    // --------------------------------------------------------------- limits

    function test_limitBelowBothVenues_nothingTrades_refundAtEnd() public {
        core.setImpact(HYPE, 1e8);
        uint64 id = _create(true, 10e18, 1, 0.99e8); // pool at $1, HyperCore at $1.0005 all in
        uint256 q0 = quoteT.balanceOf(whale);
        twap.execute(id);
        assertEq(core.nextNonce(), 1);
        assertEq(baseT.balanceOf(whale), 1_000e18, "no HYPE bought");
        assertEq(quoteT.balanceOf(whale) - q0, 10e18, "all refunded on the last slice");
        assertFalse(_order(id).open);
    }

    function test_tooEarly() public {
        core.setImpact(HYPE, 1.10e8);
        uint64 id = _create(true, 10e18, 2, 1.2e8);
        twap.execute(id);
        vm.expectRevert(TroyTwap.TooEarly.selector);
        twap.execute(id);
        vm.warp(block.timestamp + 60);
        twap.execute(id);
        assertFalse(_order(id).open, "done after two slices");
    }

    // ----------------------------------------------------------------- sell

    function test_sell_poolThenCore() public {
        core.setImpact(HYPE, 0.999e8); // HyperCore bid side $0.999, $0.9985 all in
        uint64 id = _create(false, 100e18, 1, 0.95e8);
        uint256 q0 = quoteT.balanceOf(whale);
        twap.execute(id);
        assertGt(_order(id).outPool, 0);
        (, , uint64 sz,) = twap.pending(1);
        assertGt(sz, 0, "rest sold on HyperCore");
        core.fillAt(1, true, sz, 0.999e8);
        assertGt(quoteT.balanceOf(whale) - q0, 99e18, "about $99.9 back for 100 HYPE");
    }

    // ------------------------------------------------------- owner and gate

    function test_cancel_refundsAndOnlyOwner() public {
        core.setImpact(HYPE, 1.10e8);
        uint64 id = _create(true, 10e18, 2, 1.2e8);
        twap.execute(id);
        vm.expectRevert(TroyTwap.NotOwner.selector);
        twap.cancel(id);
        uint256 q0 = quoteT.balanceOf(whale);
        vm.prank(whale);
        twap.cancel(id);
        assertEq(quoteT.balanceOf(whale) - q0, 5e18);
        vm.expectRevert(TroyTwap.Closed_.selector);
        twap.execute(id);
    }

    function test_gateRefuses_tokensStayInOrder() public {
        core.setImpact(HYPE, 1.001e8);
        gate.revoke(address(twap)); // mandate off: every HyperCore order is refused
        uint64 id = _create(true, 200e18, 2, 1.05e8);
        twap.execute(id);
        TroyTwap.Order memory o = _order(id);
        assertEq(o.inFlight, 0);
        assertEq(core.nextNonce(), 1);
        assertGt(o.remainingIn, 100e18 - 1, "unsent part kept, pool part spent");
        assertEq(quoteT.balanceOf(address(twap)), o.remainingIn, "tokens back from the bridge");
    }

    function test_onlyGateCanSettle() public {
        vm.expectRevert(TroyTwap.NotGate.selector);
        twap.onCoreResult(1, true, abi.encode(uint64(1)));
    }
}
