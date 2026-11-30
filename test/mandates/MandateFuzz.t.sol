// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {MandateBase, MockFeed} from "./MandateBase.sol";
import {MandateAccount} from "../../src/mandates/MandateAccount.sol";

/// Stateless fuzz: whatever the agent asks for, whatever the pool and the oracle look like, a
/// trade either reverts with nothing moved, or costs the owner at most maxSlippage of its
/// notional (valued at the oracle at that moment).
contract MandateFuzzTest is MandateBase {
    function setUp() public override {
        super.setUp();
        vm.prank(protocol);
        factory.setFee(treasury, 10); // the fee must fit inside the same bound
    }

    function testFuzz_agentTrade_boundedLossOrNothing(
        uint256 amt,
        bool sell,
        uint256 push,
        bool pushDown,
        uint256 px,
        uint256 minOut
    ) public {
        px = bound(px, 55e8, 75e8);
        feed.set(HYPE, uint64(px));
        push = bound(push, 0, 6000 ether);
        uint256 pushIn = pushDown ? push : push * 65 / 1e12;
        if (pushIn > 0) _push(kUsdc, pushDown, pushIn);
        amt = sell ? bound(amt, 1, 150 ether) : bound(amt, 1, 9_000e6);
        minOut = bound(minOut, 0, sell ? 20_000e6 : 200 ether);

        uint256 h0 = address(acct).balance;
        uint256 u0 = usdc.balanceOf(address(acct));
        uint256 v0 = _value();
        vm.prank(agentA);
        try acct.swap(kUsdc, sell, amt, minOut, block.timestamp) returns (uint256 out) {
            uint256 v1 = _value();
            uint256 notional = sell ? (h0 - address(acct).balance) * px / 1e20 : u0 - usdc.balanceOf(address(acct));
            uint256 allowed = notional * 100 / 10_000 + 2; // maxSlippage 1%, rounding
            assertLe(v0 > v1 ? v0 - v1 : 0, allowed, "loss beyond the slippage bound");
            assertGe(out, minOut);
            if (sell) assertEq(usdc.balanceOf(address(acct)), u0 + out);
            else assertEq(address(acct).balance, h0 + out);
        } catch {
            assertEq(address(acct).balance, h0, "HYPE moved on a refused trade");
            assertEq(usdc.balanceOf(address(acct)), u0, "USDC moved on a refused trade");
        }
        assertEq(address(agentA).balance, 0);
        assertEq(usdc.balanceOf(agentA), 0);
    }

    /// Anything that is not the swap path leaves the owner's balances untouched.
    function testFuzz_nonOwnerCalls_moveNothing(address caller, bytes4 sel, uint256 a, uint256 b) public {
        vm.assume(caller != owner && caller != address(manager));
        uint256 h0 = address(acct).balance;
        uint256 u0 = usdc.balanceOf(address(acct));
        bytes4[9] memory sels = [
            MandateAccount.withdraw.selector,
            MandateAccount.withdrawAll.selector,
            MandateAccount.setAgent.selector,
            MandateAccount.setLimits.selector,
            MandateAccount.setPool.selector,
            MandateAccount.setToken.selector,
            MandateAccount.multicall.selector,
            MandateAccount.unlockCallback.selector,
            sel
        ];
        for (uint256 i; i < sels.length; ++i) {
            vm.prank(caller);
            (bool ok,) = address(acct).call(abi.encodeWithSelector(sels[i], a, b));
            ok;
        }
        assertEq(address(acct).balance, h0);
        assertEq(usdc.balanceOf(address(acct)), u0);
    }
}

/// Plays the agent and the market at random. Records any call that broke the rule
/// "the owner's value only drops through an accepted swap, and by at most its slippage bound".
contract AgentHandler is Test {
    MandateAccount acct;
    IPoolManager pm;
    PoolSwapTest router;
    MockFeed feed;
    MockERC20 usdc;
    PoolKey kUsdc;
    address agent;
    address market = makeAddr("market");

    uint256 public violations;
    uint256 public trades;
    uint256 public refused;

    constructor(
        MandateAccount _acct,
        IPoolManager _pm,
        PoolSwapTest _router,
        MockFeed _feed,
        MockERC20 _usdc,
        PoolKey memory _k,
        address _agent
    ) {
        acct = _acct;
        pm = _pm;
        router = _router;
        feed = _feed;
        usdc = _usdc;
        kUsdc = _k;
        agent = _agent;
        vm.deal(market, 1e9 ether);
        usdc.mint(market, 1e20);
        vm.prank(market);
        usdc.approve(address(router), type(uint256).max);
    }

    function _value() internal view returns (uint256) {
        return address(acct).balance * feed.oraclePx(159) / 1e20 + usdc.balanceOf(address(acct));
    }

    function trade(uint256 amt, bool sell, uint256 minOut) external {
        amt = sell ? bound(amt, 1, 120 ether) : bound(amt, 1, 7_000e6);
        uint256 h0 = address(acct).balance;
        uint256 u0 = usdc.balanceOf(address(acct));
        uint256 v0 = _value();
        uint256 px = feed.oraclePx(159);
        vm.prank(agent);
        try acct.swap(kUsdc, sell, amt, bound(minOut, 0, 1e6), block.timestamp) {
            trades++;
            uint256 v1 = _value();
            uint256 notional = sell ? (h0 - address(acct).balance) * px / 1e20 : u0 - usdc.balanceOf(address(acct));
            if (v0 > v1 && v0 - v1 > notional / 100 + 2) violations++;
        } catch {
            refused++;
            if (address(acct).balance != h0 || usdc.balanceOf(address(acct)) != u0) violations++;
        }
    }

    function agentTriesToTakeFunds(uint256 which, uint256 amt) external {
        uint256 h0 = address(acct).balance;
        uint256 u0 = usdc.balanceOf(address(acct));
        vm.startPrank(agent);
        which = which % 5;
        bool ok;
        if (which == 0) (ok,) = address(acct).call(abi.encodeCall(MandateAccount.withdraw, (address(0), amt)));
        else if (which == 1) (ok,) = address(acct).call(abi.encodeCall(MandateAccount.setAgent, (agent)));
        else if (which == 2) (ok,) = address(acct).call(abi.encodeCall(MandateAccount.unlockCallback, ("")));
        else if (which == 3) (ok,) = address(acct).call(abi.encodeCall(MandateAccount.multicall, (new bytes[](0))));
        else (ok,) = address(acct).call(abi.encodeCall(MandateAccount.resetHalt, ()));
        vm.stopPrank();
        if (ok) violations++;
        if (address(acct).balance != h0 || usdc.balanceOf(address(acct)) != u0) violations++;
    }

    /// Another wallet (or the agent's own second wallet) moves the pool.
    function movePool(uint256 amt, bool down) external {
        amt = bound(amt, 1e15, 3000 ether);
        vm.prank(market);
        router.swap{value: down ? amt : 0}(
            kUsdc,
            SwapParams(down, -int256(down ? amt : amt * 65 / 1e12), down ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    /// The oracle moves up to 2% and time passes (cooldowns, daily window).
    function moveOracle(uint256 bps, bool up, uint256 dt) external {
        bps = bound(bps, 0, 200);
        uint256 p = feed.oraclePx(159);
        if (p == 0) p = 65e8;
        p = up ? p * (10_000 + bps) / 10_000 : p * (10_000 - bps) / 10_000;
        if (p < 40e8 || p > 90e8) p = 65e8;
        vm.warp(block.timestamp + bound(dt, 0, 2 hours));
        feed.set(159, uint64(p));
    }
}

/// Invariant run: the handler above, many random sequences.
contract MandateInvariantTest is MandateBase {
    AgentHandler handler;

    function setUp() public override {
        super.setUp();
        vm.prank(protocol);
        factory.setFee(treasury, 10);
        handler = new AgentHandler(acct, manager, swapRouter, feed, usdc, kUsdc, agentA);
        targetContract(address(handler));
    }

    function invariant_noUnboundedLoss() public view {
        assertEq(handler.violations(), 0);
    }

    /// The run must exercise both outcomes, or it proves nothing.
    function afterInvariant() public view {
        assertGt(handler.trades(), 0, "no accepted trades");
        assertGt(handler.refused(), 0, "no refused trades");
    }

    function invariant_agentNeverHoldsFunds() public view {
        assertEq(agentA.balance, 0);
        assertEq(usdc.balanceOf(agentA), 0);
        assertEq(manager.balanceOf(address(acct), 0), 0);
    }
}
