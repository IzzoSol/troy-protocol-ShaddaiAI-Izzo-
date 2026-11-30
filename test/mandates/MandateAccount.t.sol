// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Vm} from "forge-std/Vm.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {MandateBase} from "./MandateBase.sol";
import {MandateAccount} from "../../src/mandates/MandateAccount.sol";
import {MandateFactory} from "../../src/mandates/MandateFactory.sol";

/// Unit tests: every limit, the halt / revoke / expiry paths, owner exits, protocol fee.
contract MandateAccountTest is MandateBase {
    // ================================================================ happy path

    function test_agentSellsHype_atOracle() public {
        uint256 v0 = _value();
        uint256 h0 = address(acct).balance;
        uint256 u0 = usdc.balanceOf(address(acct));
        uint256 fair = acct.fairOut(NATIVE, address(usdc), 10 ether);
        uint256 out = _sellHype(10 ether);
        assertEq(fair, 650e6);
        assertEq(address(acct).balance, h0 - 10 ether);
        assertEq(usdc.balanceOf(address(acct)), u0 + out);
        assertGt(out, fair * 99 / 100, "within 1% of oracle");
        assertGt(_value(), v0 * 995 / 1000, "value kept, pool fee aside");
        assertEq(acct.lastTradeAt(), block.timestamp);
    }

    function test_agentBuysHype() public {
        uint256 h0 = address(acct).balance;
        uint256 out = _buyHype(650e6);
        assertEq(address(acct).balance, h0 + out);
        assertGt(out, 9.9 ether);
    }

    function test_tradeEvent_carriesAuditFields() public {
        vm.recordLogs();
        uint256 out = _sellHype(1 ether);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("Trade(address,address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint8)");
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(acct) && logs[i].topics[0] == sig) {
                found = true;
                assertEq(address(uint160(uint256(logs[i].topics[1]))), agentA);
                assertEq(address(uint160(uint256(logs[i].topics[2]))), NATIVE);
                assertEq(address(uint160(uint256(logs[i].topics[3]))), address(usdc));
                (uint256 inAmt, uint256 o, uint256 fee, uint256 fair, uint256 pIn, uint256 pOut, uint256 usd, uint8 hops) =
                    abi.decode(logs[i].data, (uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint8));
                assertEq(inAmt, 1 ether);
                assertEq(o, out);
                assertEq(fee, 0);
                assertEq(fair, 65e6);
                assertEq(pIn, 65e8);
                assertEq(pOut, 1e8);
                assertEq(usd, 65e6);
                assertEq(hops, 1);
            }
        }
        assertTrue(found);
    }

    function test_multiHop_pricedPath_usdcToUsdt() public {
        PoolKey[] memory p = new PoolKey[](2);
        p[0] = kUsdc;
        p[1] = kUsdt;
        uint256 t0 = usdt.balanceOf(address(acct));
        vm.prank(agentA);
        uint256 out = acct.swapPath(address(usdc), p, 1000e6, 0, block.timestamp);
        assertEq(usdt.balanceOf(address(acct)), t0 + out);
        assertGt(out, 990e6, "two 0.3% hops");
        assertEq(manager.balanceOf(address(acct), 0), 0);
    }

    function test_multiHop_brokenPathRefused() public {
        PoolKey[] memory p = new PoolKey[](2);
        p[0] = kUsdc;
        p[1] = kUsdc; // back to USDC: a cycle
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.BadPath.selector);
        acct.swapPath(NATIVE, p, 1 ether, 0, block.timestamp);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.BadPath.selector);
        acct.swapPath(address(usdt), new PoolKey[](0), 1, 0, block.timestamp);
        PoolKey[] memory q = new PoolKey[](1);
        q[0] = kUsdt;
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.BadPath.selector);
        acct.swapPath(address(usdc), q, 1e6, 0, block.timestamp); // USDC is not in the USDT pool
    }

    // ===================================================== who can do what

    function test_onlyAgentTrades() public {
        vm.prank(attacker);
        vm.expectRevert(MandateAccount.NotAgent.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
        vm.prank(owner); // the owner is not the agent either
        vm.expectRevert(MandateAccount.NotAgent.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
    }

    function test_agentCannotWithdrawOrConfigure() public {
        vm.startPrank(agentA);
        vm.expectRevert(MandateAccount.NotOwner.selector);
        acct.withdraw(NATIVE, 1 ether);
        vm.expectRevert(MandateAccount.NotOwner.selector);
        acct.setAgent(agentA);
        vm.expectRevert(MandateAccount.NotOwner.selector);
        acct.setLimits(_limits());
        vm.expectRevert(MandateAccount.NotOwner.selector);
        acct.setPool(kMeme, true, true, type(uint64).max);
        vm.expectRevert(MandateAccount.NotOwner.selector);
        acct.resetHalt();
        vm.expectRevert(MandateAccount.NotOwner.selector);
        acct.multicall(new bytes[](0));
        vm.stopPrank();
    }

    function test_unlockCallback_onlyFromPoolManagerDuringATrade() public {
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.NotPM.selector);
        acct.unlockCallback("");
        vm.prank(address(manager)); // the PM outside a trade: refused too
        vm.expectRevert(MandateAccount.NotPM.selector);
        acct.unlockCallback("");
    }

    function test_revoke_stopsAgentInstantly_newAgentWorks() public {
        _sellHype(1 ether);
        vm.prank(owner);
        acct.revoke();
        assertEq(acct.agent(), address(0));
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.NotAgent.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
        address b = makeAddr("agentB");
        vm.prank(owner);
        acct.setAgent(b);
        vm.prank(b);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
    }

    function test_setAgentZero_alsoRevokes() public {
        vm.prank(owner);
        acct.setAgent(address(0));
        vm.prank(address(0));
        vm.expectRevert(MandateAccount.NotAgent.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
    }

    // ================================================================ limits

    function test_pause() public {
        vm.prank(owner);
        acct.setPaused(true);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.IsPaused.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
        vm.prank(owner);
        acct.setPaused(false);
        _sellHype(1 ether);
    }

    function test_expiry() public {
        vm.warp(block.timestamp + 30 days);
        feed.set(HYPE, 65e8);
        _sellHype(1 ether); // last second still valid
        vm.warp(block.timestamp + 1);
        feed.set(HYPE, 65e8);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.MandateExpired.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
    }

    function test_deadline() public {
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.DeadlinePassed.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp - 1);
    }

    function test_cooldown() public {
        MandateAccount.Limits memory l = _limits();
        l.cooldown = 60;
        vm.prank(owner);
        acct.setLimits(l);
        _sellHype(1 ether);
        vm.warp(block.timestamp + 59);
        feed.set(HYPE, 65e8);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.CooldownActive.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
        vm.warp(block.timestamp + 1);
        _sellHype(1 ether);
    }

    function test_poolNotAllowed() public {
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.PoolNotAllowed.selector);
        acct.swap(kMeme, true, 1 ether, 0, block.timestamp);
        // same currencies, different fee tier: a different pool, refused
        PoolKey memory other = PoolKey(kUsdc.currency0, kUsdc.currency1, 500, 10, IHooks(address(0)));
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.PoolNotAllowed.selector);
        acct.swap(other, true, 1 ether, 0, block.timestamp);
    }

    function test_tokenNotAllowed() public {
        vm.prank(owner);
        acct.setToken(address(usdc), false, MandateAccount.PriceKind.Stable, 0);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.TokenNotAllowed.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.TokenNotAllowed.selector);
        acct.swap(kUsdc, false, 1e6, 0, block.timestamp);
    }

    function test_maxTradeUsd() public {
        // $10k cap: 153 HYPE ($9,945) passes, 154 ($10,010) does not
        _sellHype(100 ether); // $6.5k
        vm.prank(owner);
        acct.deposit{value: 200 ether}(NATIVE, 200 ether);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.TradeTooBig.selector);
        acct.swap(kUsdc, true, 154 ether, 0, block.timestamp);
        _sellHype(153 ether);
    }

    function test_dailyLimit_rolling24h() public {
        MandateAccount.Limits memory l = _limits();
        l.maxDailyUsd = 1000e6;
        l.maxDrawdownBps = 0;
        vm.prank(owner);
        acct.setLimits(l);
        _sellHype(10 ether); // $650
        vm.warp(block.timestamp + 6 hours);
        feed.set(HYPE, 65e8);
        _sellHype(5 ether); // $325, total $975
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.DailyLimit.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp); // +$65 > $1000
        assertEq(acct.dailyUsedUsd(), 975e6);
        // 18 h after the first trade: the 6 h-old one still counts
        vm.warp(block.timestamp + 12 hours);
        feed.set(HYPE, 65e8);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.DailyLimit.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
        // 24 h after the first trade: it rolls off, $325 remain in the window
        vm.warp(block.timestamp + 6 hours + 1);
        feed.set(HYPE, 65e8);
        assertEq(acct.dailyUsedUsd(), 325e6);
        _sellHype(10 ether);
        assertEq(acct.dailyUsedUsd(), 975e6);
    }

    function test_slippageVsOracle_refusedWhenPoolIsOffOracle() public {
        // oracle says $67, pool trades ~ $65: selling HYPE here gets ~3% less than fair
        feed.set(HYPE, 67e8);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.SlippageVsOracle.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
        // within 1%: accepted
        feed.set(HYPE, 6530e6);
        _sellHype(1 ether);
    }

    function test_slippage_sandwichRefused() public {
        // the agent's second wallet pushes the pool 5% down, then the agent sells into it
        _push(kUsdc, true, 3000 ether);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.SlippageVsOracle.selector);
        acct.swap(kUsdc, true, 10 ether, 0, block.timestamp);
    }

    function test_slippage_ownerSetting() public {
        feed.set(HYPE, 67e8);
        MandateAccount.Limits memory l = _limits();
        l.maxSlippageBps = 400;
        vm.prank(owner);
        acct.setLimits(l);
        _sellHype(1 ether); // 3.3% under oracle, allowed at 4%
        l.maxSlippageBps = 5001;
        vm.prank(owner);
        vm.expectRevert(MandateAccount.BadParams.selector);
        acct.setLimits(l);
    }

    function test_oracleStale_refused() public {
        vm.warp(block.timestamp + 31);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.OracleStale.selector);
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
        // the stable side does not save it: HYPE is still needed for the check
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.OracleStale.selector);
        acct.swap(kUsdc, false, 1e6, 0, block.timestamp);
    }

    function test_minOut() public {
        uint256 fair = acct.fairOut(NATIVE, address(usdc), 1 ether);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.BelowMinOut.selector);
        acct.swap(kUsdc, true, 1 ether, fair, block.timestamp); // pool fee makes out < fair
    }

    function test_badAmount() public {
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.BadAmount.selector);
        acct.swap(kUsdc, true, 0, 0, block.timestamp);
    }

    // ======================================================= unpriced pools

    function test_unpriced_needsOptIn() public {
        vm.prank(owner);
        acct.setPool(kMeme, true, false, 0);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.UnpricedNotAllowed.selector);
        acct.swap(kMeme, true, 1 ether, 0, block.timestamp);
    }

    function test_unpriced_optIn_capAndMinOut() public {
        vm.prank(owner);
        acct.setPool(kMeme, true, true, 200e6); // $200 per trade
        uint256 m0 = meme.balanceOf(address(acct));
        vm.prank(agentA);
        uint256 out = acct.swap(kMeme, true, 3 ether, 2900 ether, block.timestamp); // $195
        assertEq(meme.balanceOf(address(acct)), m0 + out);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.UnpricedCap.selector);
        acct.swap(kMeme, true, 4 ether, 0, block.timestamp); // $260
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.BelowMinOut.selector);
        acct.swap(kMeme, true, 1 ether, 1000 ether, block.timestamp); // agent's own minOut
        // selling MEME back: notional from the HYPE that comes out
        vm.prank(agentA);
        uint256 back = acct.swap(kMeme, false, 1000 ether, 0, block.timestamp);
        assertGt(back, 0.99 ether);
    }

    function test_unpriced_multiHopNeedsOptInOnTheUnpricedHop() public {
        PoolKey[] memory p = new PoolKey[](2);
        p[0] = kUsdc;
        p[1] = kMeme;
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.PoolNotAllowed.selector);
        acct.swapPath(address(usdc), p, 100e6, 0, block.timestamp);
        vm.prank(owner);
        acct.setPool(kMeme, true, true, 150e6);
        vm.prank(agentA);
        acct.swapPath(address(usdc), p, 100e6, 0, block.timestamp);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.UnpricedCap.selector);
        acct.swapPath(address(usdc), p, 151e6, 0, block.timestamp);
    }

    function test_noPriceOnEitherSide_refused() public {
        // a MEME/MEME2 style trade: both endpoints unpriced
        vm.prank(owner);
        acct.setToken(NATIVE, true, MandateAccount.PriceKind.None, 0);
        vm.prank(owner);
        acct.setPool(kMeme, true, true, type(uint64).max);
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.NoPrice.selector);
        acct.swap(kMeme, true, 1 ether, 0, block.timestamp);
    }

    // ============================================================== drawdown

    function test_drawdown_marketDropHaltsAndSticks() public {
        _sellHype(1 ether); // anchors the mark: ~100 HYPE * $65 + $10k = ~$16.5k
        uint256 hw = acct.highWater();
        assertGt(hw, 16_400e6);
        // HYPE -60%: value ~ $12.6k, 23% under the mark (limit 20%)
        feed.set(HYPE, 26e8);
        vm.prank(agentA);
        uint256 out = acct.swap(kUsdc, false, 10e6, 0, block.timestamp);
        assertEq(out, 0, "halted instead of trading");
        assertTrue(acct.halted(), "halt persisted");
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.IsHalted.selector);
        acct.swap(kUsdc, false, 10e6, 0, block.timestamp);
        // owner exits while halted
        uint256 b0 = owner.balance;
        vm.prank(owner);
        acct.withdraw(NATIVE, 50 ether);
        assertEq(owner.balance, b0 + 50 ether);
        // owner reviews and resets: new mark at today's value, agent trades again
        vm.prank(owner);
        acct.resetHalt();
        assertFalse(acct.halted());
        feed.set(HYPE, 65e8); // HYPE recovers to where the pool trades
        vm.prank(agentA);
        acct.swap(kUsdc, false, 10e6, 0, block.timestamp);
    }

    function test_drawdown_tradeThatWouldCrossIsRefused() public {
        // tight 1% drawdown; slippage limit loose so a bad trade could cost more than 1%
        MandateAccount.Limits memory l = _limits();
        l.maxDrawdownBps = 100;
        l.maxSlippageBps = 5000;
        l.maxTradeUsd = type(uint64).max;
        l.maxDailyUsd = 1e18;
        vm.prank(owner);
        acct.setLimits(l);
        _push(kUsdc, true, 4000 ether); // pool ~6% below the oracle
        vm.prank(agentA);
        vm.expectRevert(MandateAccount.DrawdownBreach.selector);
        acct.swap(kUsdc, true, 90 ether, 0, block.timestamp);
        assertFalse(acct.halted());
    }

    function test_checkHalt_byAnyone() public {
        _sellHype(1 ether);
        feed.set(HYPE, 26e8);
        vm.prank(attacker);
        assertTrue(acct.checkHalt());
        assertTrue(acct.halted());
    }

    function test_withdraw_rescalesMark_noFalseHalt() public {
        _sellHype(1 ether);
        uint256 hw = acct.highWater();
        vm.prank(owner);
        acct.withdraw(NATIVE, 60 ether); // ~ 24% of value out
        assertLt(acct.highWater(), hw * 80 / 100);
        _sellHype(1 ether); // not halted
        assertFalse(acct.halted());
    }

    function test_withdraw_worksWithStaleOracle_andReanchors() public {
        _sellHype(1 ether);
        vm.warp(block.timestamp + 1 hours); // oracle stale
        vm.prank(owner);
        acct.withdraw(NATIVE, 10 ether);
        assertEq(acct.highWater(), 0, "re-anchors at the next check");
    }

    function test_owner_withdrawAll_whilePausedAndHalted_andExpired() public {
        _sellHype(1 ether);
        feed.set(HYPE, 26e8);
        acct.checkHalt();
        vm.prank(owner);
        acct.setPaused(true);
        vm.warp(block.timestamp + 365 days);
        address[] memory list = new address[](3);
        list[0] = NATIVE;
        list[1] = address(usdc);
        list[2] = address(usdt);
        uint256 h = address(acct).balance;
        uint256 u = usdc.balanceOf(address(acct));
        uint256 ob = owner.balance;
        uint256 ou = usdc.balanceOf(owner);
        vm.prank(owner);
        acct.withdrawAll(list);
        assertEq(owner.balance, ob + h);
        assertEq(usdc.balanceOf(owner), ou + u);
        assertEq(address(acct).balance, 0);
    }

    function test_unlistToken_escapeHatch() public {
        vm.prank(owner);
        acct.unlistToken(address(usdt));
        (bool listed,,,,) = acct.tokenCfg(address(usdt));
        assertFalse(listed);
        assertEq(acct.tokenCount(), 3);
    }

    function test_tooManyTokens() public {
        vm.startPrank(owner);
        for (uint256 i; i < 12; ++i) {
            acct.setToken(address(new MockERC20("X", "X", 18)), false, MandateAccount.PriceKind.None, 0);
        }
        address extra = address(new MockERC20("Y", "Y", 18));
        vm.expectRevert(MandateAccount.TooManyTokens.selector);
        acct.setToken(extra, false, MandateAccount.PriceKind.None, 0);
        vm.stopPrank();
    }

    // ========================================================== protocol fee

    function test_fee_zeroByDefault() public view {
        assertEq(factory.feeBps(), 0);
        assertEq(factory.treasury(), address(0));
    }

    function test_fee_takenFromOutput_cappedAt10bps() public {
        vm.prank(attacker);
        vm.expectRevert(MandateFactory.NotProtocolOwner.selector);
        factory.setFee(attacker, 10);
        vm.prank(protocol);
        vm.expectRevert(MandateFactory.FeeTooHigh.selector);
        factory.setFee(treasury, 11);
        vm.prank(protocol);
        factory.setFee(treasury, 10);
        uint256 u0 = usdc.balanceOf(address(acct));
        uint256 out = _sellHype(10 ether);
        uint256 fee = usdc.balanceOf(treasury);
        assertGt(fee, 0);
        assertEq(fee, (out + fee) * 10 / 10_000);
        assertEq(usdc.balanceOf(address(acct)), u0 + out);
        // native output fee
        uint256 t0 = treasury.balance;
        _buyHype(650e6);
        assertGt(treasury.balance, t0);
    }

    // ================================================================= factory

    function test_factory_accountsAndOwnership() public {
        address[] memory a = factory.accountsOf(owner);
        assertEq(a.length, 1);
        assertEq(a[0], address(acct));
        assertTrue(factory.isAccount(address(acct)));
        assertEq(acct.owner(), owner);
        assertEq(address(acct.factory()), address(factory));
        vm.prank(owner);
        MandateAccount second = factory.create();
        assertEq(factory.accountsOf(owner).length, 2);
        assertEq(second.owner(), owner);
        assertEq(second.agent(), address(0));
    }

    function test_deposit_events_andNativeMismatch() public {
        vm.prank(owner);
        vm.expectRevert(MandateAccount.BadAmount.selector);
        acct.deposit{value: 1 ether}(NATIVE, 2 ether);
        vm.prank(owner);
        vm.expectRevert(MandateAccount.BadAmount.selector);
        acct.deposit{value: 1 ether}(address(usdc), 1e6);
        vm.prank(owner);
        acct.deposit(address(meme), 1e18);
        assertEq(IERC20(address(meme)).balanceOf(address(acct)), 1e18);
    }

    // ==================================================================== gas

    function test_gas_agentTrade() public {
        _sellHype(1 ether); // warm the pool and buckets like a running bot
        vm.warp(block.timestamp + 10);
        feed.set(HYPE, 65e8);
        vm.prank(agentA);
        uint256 g = gasleft();
        acct.swap(kUsdc, true, 1 ether, 0, block.timestamp);
        emit log_named_uint("gas, 1-hop priced swap with drawdown on", g - gasleft());
        PoolKey[] memory p = new PoolKey[](2);
        p[0] = kUsdc;
        p[1] = kUsdt;
        vm.prank(agentA);
        g = gasleft();
        acct.swapPath(address(usdc), p, 100e6, 0, block.timestamp);
        emit log_named_uint("gas, 2-hop priced swap with drawdown on", g - gasleft());
    }
}
