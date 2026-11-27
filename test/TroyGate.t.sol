// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {TroyGate} from "../src/TroyGate.sol";
import {MockElysiumCore} from "../src/mocks/MockElysiumCore.sol";
import {IElysiumCoreWriter, ICoreRead, ICoreCallback} from "../src/interfaces/IElysiumCore.sol";

contract Operator is ICoreCallback {
    TroyGate gate;
    uint64 public lastNonce;
    uint64 public lastFill;
    bool public explode;

    constructor(TroyGate g) { gate = g; }

    function order(uint32 a, bool buy, uint64 px, uint64 sz, bool ro) external returns (uint64) {
        return gate.submitOrder(a, buy, px, sz, ro, 3);
    }

    function setExplode(bool e) external { explode = e; }

    function release() external { gate.release(); }

    function onCoreResult(uint64 nonce, bool, bytes calldata result) external {
        if (explode) revert("boom");
        lastNonce = nonce;
        lastFill = abi.decode(result, (uint64));
    }
}

contract TroyGateTest is Test {
    MockElysiumCore core;
    TroyGate gate;
    Operator op;

    address owner = address(0xA11CE);
    address account = address(0xACC7);
    address registrar = address(0x5161);
    address builder = address(0xB11D);
    uint32 constant HYPE = 159;
    uint64 constant PX = 40e8; // $40

    function setUp() public {
        core = new MockElysiumCore();
        core.setMark(HYPE, PX);
        core.setValue(account, 100_000e6);
        gate = new TroyGate(IElysiumCoreWriter(address(core)), ICoreRead(address(core)), registrar, builder, 5);
        op = new Operator(gate);
        vm.prank(account);
        gate.setAccountManager(owner, true); // the account lets `owner` write mandates over it
        _mandate(uint40(block.timestamp + 30 days));
    }

    function _mandate(uint40 expiry) internal {
        uint32[] memory assets = new uint32[](1);
        assets[0] = HYPE;
        vm.prank(owner);
        gate.setMandate(address(op), account, 100e8, 500e8, 50_000e6, 1_000, expiry, assets);
    }

    function test_bindsTroyRegistrarOnFirstMandate() public view {
        assertEq(core.registrarOf(account), registrar);
        assertEq(gate.highWater(address(op)), 100_000e6);
    }

    function test_orderWithinMandate_carriesBuilderCode() public {
        uint64 nonce = op.order(HYPE, false, PX, 10e8, false);
        assertEq(nonce, 1);
        bytes memory action = core.actionOf(nonce);
        assertEq(uint8(action[0]), 1, "version");
        assertEq(uint8(action[3]), 1, "limit order action id");
        bytes memory body = new bytes(action.length - 4);
        for (uint256 i; i < body.length; ++i) body[i] = action[i + 4];
        (uint32 a, bool buy, uint64 px, uint64 sz, bool ro, uint8 tif, address b, uint16 f) =
            abi.decode(body, (uint32, bool, uint64, uint64, bool, uint8, address, uint16));
        assertEq(a, HYPE); assertFalse(buy); assertEq(px, PX); assertEq(sz, 10e8); assertFalse(ro); assertEq(tif, 3);
        assertEq(b, builder, "builder address");
        assertEq(f, 5, "builder fee");
    }

    function test_rejects_assetNotAllowed() public {
        vm.expectRevert(TroyGate.AssetNotAllowed.selector);
        op.order(0, true, PX, 1e8, false);
    }

    function test_rejects_orderTooBig() public {
        vm.expectRevert(TroyGate.OrderTooBig.selector);
        op.order(HYPE, true, PX, 101e8, false);
    }

    function test_rejects_positionLimit_countsInFlight() public {
        for (uint256 i; i < 5; ++i) op.order(HYPE, false, PX, 100e8, false); // 500 in flight
        vm.expectRevert(TroyGate.PositionLimit.selector);
        op.order(HYPE, false, PX, 1e8, false);
    }

    function test_rejects_dailyNotional_resetsNextDay() public {
        // 50k/day at $40 = 1,250 HYPE; 12 x 100 = 1,200 ok (alternate sides to stay in position)
        for (uint256 i; i < 12; ++i) {
            uint64 n = op.order(HYPE, i % 2 == 0, PX, 100e8, false);
            core.fill(n, true, 100e8);
        }
        vm.expectRevert(TroyGate.DailyLimit.selector);
        op.order(HYPE, true, PX, 100e8, false);
        vm.warp(block.timestamp + 1 days);
        op.order(HYPE, true, PX, 100e8, false);
    }

    function test_rejects_afterExpiry() public {
        vm.warp(block.timestamp + 31 days);
        vm.expectRevert(TroyGate.MandateExpired.selector);
        op.order(HYPE, true, PX, 1e8, false);
    }

    function test_revoke_stopsOperator_onlyOwner() public {
        vm.expectRevert(TroyGate.NotOwner.selector);
        gate.revoke(address(op));
        vm.prank(owner);
        gate.revoke(address(op));
        vm.expectRevert(TroyGate.NoMandate.selector);
        op.order(HYPE, true, PX, 1e8, false);
    }

    function test_strangerCannotRewriteMandate() public {
        uint32[] memory assets = new uint32[](0);
        vm.expectRevert(TroyGate.NotOwner.selector);
        gate.setMandate(address(op), account, type(uint64).max, type(uint64).max, type(uint64).max, 0, type(uint40).max, assets);
    }

    function test_drawdown_haltsAndSticks_thenOwnerResumes() public {
        core.setValue(account, 89_000e6); // -11% vs 10% line
        uint64 n = op.order(HYPE, true, PX, 1e8, false);
        assertEq(n, 0, "order refused");
        (,,,,,,,, bool halted) = gate.mandates(address(op));
        assertTrue(halted, "halt persisted");
        vm.expectRevert(TroyGate.OperatorHalted.selector);
        op.order(HYPE, true, PX, 1e8, false);
        vm.prank(owner);
        gate.resume(address(op));
        assertGt(op.order(HYPE, true, PX, 1e8, false), 0);
    }

    function test_anyoneCanHalt() public {
        core.setValue(account, 50_000e6);
        vm.prank(address(0xDEAD));
        assertTrue(gate.checkDrawdown(address(op)));
    }

    function test_highWaterRises() public {
        core.setValue(account, 120_000e6);
        gate.checkDrawdown(address(op));
        assertEq(gate.highWater(address(op)), 120_000e6);
    }

    function test_fill_updatesPosition_andNotifiesOperator() public {
        uint64 n = op.order(HYPE, false, PX, 10e8, false);
        core.fill(n, true, 7e8); // partial fill
        assertEq(gate.filledPosition(address(op), HYPE), -7e8);
        assertEq(gate.pendingSell(address(op), HYPE), 0);
        assertEq(op.lastFill(), 7e8);
        core.fill(n, true, 7e8); // duplicate callback is ignored
        assertEq(gate.filledPosition(address(op), HYPE), -7e8);
    }

    function test_rejectedFill_releasesPending() public {
        uint64 n = op.order(HYPE, false, PX, 10e8, false);
        core.fill(n, false, 0);
        assertEq(gate.filledPosition(address(op), HYPE), 0);
        assertEq(gate.pendingSell(address(op), HYPE), 0);
    }

    function test_operatorRevert_doesNotBlockSettlement() public {
        op.setExplode(true);
        uint64 n = op.order(HYPE, false, PX, 10e8, false);
        core.fill(n, true, 10e8);
        assertEq(gate.filledPosition(address(op), HYPE), -10e8);
    }

    function test_onlyCoreWriterCanReport() public {
        vm.expectRevert(TroyGate.NotCoreWriter.selector);
        gate.onCoreResult(1, true, abi.encode(uint64(1)));
    }

    function test_builderFee_hasHardCeiling() public {
        vm.expectRevert(TroyGate.FeeAboveCeiling.selector);
        gate.setBuilder(builder, 11);
        gate.setBuilder(builder, 3);
        assertEq(gate.builderFee(), 3);
    }

    // ------------------------------------------------------------------ v2 fixes

    function _assets() internal pure returns (uint32[] memory assets) {
        assets = new uint32[](1);
        assets[0] = HYPE;
    }

    /// v1 let anyone write a mandate naming any HyperCore account, so a stranger could point
    /// their own operator at an account that had joined Troy.
    function test_v2_strangerCannotWriteAMandateOverSomeoneElsesAccount() public {
        Operator rogue = new Operator(gate);
        vm.prank(address(0xBAD));
        vm.expectRevert(TroyGate.NotAccount.selector);
        gate.setMandate(address(rogue), account, 100e8, 500e8, 50_000e6, 1_000, uint40(block.timestamp + 1 days), _assets());

        vm.prank(account); // the account itself can
        gate.setMandate(address(rogue), account, 100e8, 500e8, 50_000e6, 1_000, uint40(block.timestamp + 1 days), _assets());
        // and it can take a manager's right away again
        vm.prank(account);
        gate.setAccountManager(owner, false);
        vm.prank(owner);
        vm.expectRevert(TroyGate.NotAccount.selector);
        gate.setMandate(address(op), account, 100e8, 500e8, 50_000e6, 1_000, uint40(block.timestamp + 1 days), _assets());
    }

    /// A sell fills at the market however low its limit price is. v1 counted it at the limit, so
    /// a sell at a limit of 1e-8 used none of the daily notional.
    function test_v2_sellAtATokenLimitPrice_countsAtTheMark() public {
        uint256 day = block.timestamp / 1 days;
        op.order(HYPE, false, 1, 100e8, false); // 100 HYPE at mark $40 = $4,000
        assertEq(gate.dailyNotional(address(op), day), 4_000e6);
        for (uint256 i; i < 3; ++i) op.order(HYPE, false, 1, 100e8, false);
        core.fill(1, true, 0);
        core.fill(2, true, 0);
        core.fill(3, true, 0);
        core.fill(4, true, 0); // free the position room; the notional stays used
        for (uint256 i; i < 4; ++i) op.order(HYPE, false, 1, 100e8, false);
        for (uint64 n = 5; n <= 8; ++n) core.fill(n, true, 0);
        for (uint256 i; i < 4; ++i) op.order(HYPE, false, 1, 100e8, false);
        assertEq(gate.dailyNotional(address(op), day), 48_000e6);
        for (uint64 n = 9; n <= 12; ++n) core.fill(n, true, 0);
        vm.expectRevert(TroyGate.DailyLimit.selector);
        op.order(HYPE, false, 1, 100e8, false); // $52,000 > $50,000
    }

    function test_v2_sellAboveTheMark_countsAtItsLimit() public {
        op.order(HYPE, false, 50e8, 10e8, false);
        assertEq(gate.dailyNotional(address(op), block.timestamp / 1 days), 500e6);
    }

    function test_v2_sellWithoutAMark_isRefused_buyStillWorks() public {
        core.setMark(HYPE, 0);
        vm.expectRevert(TroyGate.NoPrice.selector);
        op.order(HYPE, false, PX, 1e8, false);
        op.order(HYPE, true, PX, 1e8, false);
    }

    /// v1 cut the notional down to 64 bits before the check: a buy with a limit price near the
    /// top of the range wrapped to a few dollars.
    function test_v2_notionalCannotWrapAround() public {
        Operator big = new Operator(gate);
        vm.prank(account);
        gate.setMandate(address(big), account, 200e8, type(uint64).max, 50_000e6, 0, uint40(block.timestamp + 1 days), _assets());
        uint64 px = uint64((uint256(1) << 63) + 3); // 200 HYPE x px / 1e10 = 2^64 + 6
        vm.expectRevert(TroyGate.DailyLimit.selector);
        big.order(HYPE, true, px, 200e8, false);
    }

    /// A stranger who writes a mandate for someone else's operator first used to own it for good.
    function test_v2_operatorCanReleaseASquattedMandate() public {
        Operator victim = new Operator(gate);
        address squatter = address(0x5C0A7);
        uint32[] memory seven = new uint32[](1);
        seven[0] = 7;
        vm.prank(squatter);
        gate.setMandate(address(victim), squatter, 1, 1, 1, 0, uint40(block.timestamp + 1 days), seven);
        vm.prank(owner);
        vm.expectRevert(TroyGate.NotOwner.selector);
        gate.setMandate(address(victim), account, 100e8, 500e8, 50_000e6, 1_000, uint40(block.timestamp + 1 days), _assets());

        victim.release();
        assertFalse(gate.assetAllowed(address(victim), 7), "the squatter's asset list is gone too");
        vm.prank(owner);
        gate.setMandate(address(victim), account, 100e8, 500e8, 50_000e6, 1_000, uint40(block.timestamp + 1 days), _assets());
        assertTrue(gate.assetAllowed(address(victim), HYPE));
        assertFalse(gate.assetAllowed(address(victim), 7));
        assertEq(victim.order(HYPE, true, PX, 1e8, false), 1);
    }
}
