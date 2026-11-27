// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

import {TroyLiquidity, IHermes} from "../../src/TroyLiquidity.sol";
import {HermesHook} from "../../src/HermesHook.sol";

/// The website flow against live Elysium + the live Hermes contract, including the two attacks
/// from the 2026-11-16 review (squatted sister, fake main pool), which must now be refused.
/// Run: forge test --match-path test/fork/TroyLiquidity.fork.t.sol -vv   (needs network)
contract TroyLiquidityFork is Test {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant HERMES = 0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0;
    address constant VOLTA_HOOK = 0x3aB88DDc3CF2A012af88B60828edb4553697E5dC;
    address constant VOLTA = 0x0f79931689Af199e7CF868ed1107bBA2C83c68f7;
    address constant BDY = 0x6c4910eAacE0f00D146e7d0F118275E8c292a9b4;
    uint16 constant DEV = 600; // the website's price band, 6%: just above pad fee + sister fee, where arbitrage stops paying
    address user = makeAddr("user");

    function setUp() public {
        vm.createSelectFork("https://rpc.elysium.kinetiq.xyz");
        vm.deal(user, 10 ether);
    }

    function _keys(address token) internal pure returns (PoolKey memory main, PoolKey memory sister) {
        main = PoolKey(Currency.wrap(address(0)), Currency.wrap(token), 0, 60, IHooks(VOLTA_HOOK));
        sister = PoolKey(Currency.wrap(address(0)), Currency.wrap(token), 3000, 60, IHooks(HERMES));
    }

    function _wallet(uint256 amount) internal returns (TroyLiquidity w) {
        vm.prank(user);
        w = new TroyLiquidity{value: amount}(PM, user);
    }

    function _open(TroyLiquidity w, PoolKey memory main, PoolKey memory sister) internal returns (uint128 L) {
        vm.prank(user);
        (L,) = w.openSister(main, sister, IHermes(HERMES), 0, 0, DEV, block.timestamp + 300);
    }

    // ---------------------------------------------------------------- happy paths

    function test_joinOfficialVoltaSister_thenExit() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(VOLTA);
        uint128 before = PM.getLiquidity(sister.toId());
        TroyLiquidity w = _wallet(0.2 ether);
        uint128 L = _open(w, main, sister);
        assertGt(L, 0);
        assertEq(PM.getLiquidity(sister.toId()), before + L, "joined the live sister pool");
        uint256 h0 = user.balance;
        vm.prank(user);
        w.exit(sister);
        assertGt(user.balance - h0, 0.09 ether, "HYPE back");
        assertGt(IERC20Minimal(VOLTA).balanceOf(user), 0, "VOLTA back");
        assertEq(PM.getLiquidity(sister.toId()), before, "position fully removed");
    }

    /// The website simulates openSister before sending it and uses the result as the minimums.
    function test_simulatedMinimumsPass() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(VOLTA);
        TroyLiquidity w = _wallet(0.2 ether);
        uint256 snap = vm.snapshotState();
        vm.prank(user);
        (uint128 L, uint256 out) = w.openSister(main, sister, IHermes(HERMES), 0, 0, DEV, block.timestamp + 300);
        vm.revertToState(snap);
        vm.prank(user);
        w.openSister(main, sister, IHermes(HERMES), out * 99 / 100, L * 99 / 100, DEV, block.timestamp + 300);
    }

    /// Troy (the owner) opens a new official sister pool for another Volta token.
    function test_ownerOpensNewOfficialSister() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(BDY);
        (uint160 sp0,,,) = PM.getSlot0(sister.toId());
        assertEq(sp0, 0, "no BDY sister yet");
        TroyLiquidity w = _wallet(0.2 ether);
        uint128 L = _open(w, main, sister);
        (uint160 sp,,,) = PM.getSlot0(sister.toId());
        assertGt(sp, 0, "sister pool opened");
        assertEq(PM.getLiquidity(sister.toId()), L);
        (PoolKey memory reg,, bool set) = IHermes(HERMES).sisters(sister.toId());
        assertTrue(set);
        assertEq(address(reg.hooks), VOLTA_HOOK, "registered to the real Volta pool");
    }

    /// If the second signature fails, "Withdraw all" still returns everything.
    function test_recoverFundedWalletWithoutPosition() public {
        (, PoolKey memory sister) = _keys(VOLTA);
        TroyLiquidity w = _wallet(0.5 ether);
        uint256 h0 = user.balance;
        vm.prank(user);
        w.exit(sister);
        assertEq(user.balance - h0, 0.5 ether, "all HYPE back");
        assertEq(address(w).balance, 0);
    }

    // ---------------------------------------------------------------- attacks and guards

    /// Review C1: attacker registers the token's sister against an empty pool of their own and
    /// prices it 1,000,000x off. Joining it is now refused, and the user's HYPE stays put.
    function test_refuses_sisterRegisteredToAnotherPool() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(BDY);
        (uint160 spReal,,,) = PM.getSlot0(main.toId());
        PoolKey memory fake = PoolKey(Currency.wrap(address(0)), Currency.wrap(BDY), 20000, 200, IHooks(address(0)));
        PM.initialize(fake, spReal);
        HermesHook(HERMES).register(sister, fake, true);
        PM.initialize(sister, spReal / 1000);

        TroyLiquidity w = _wallet(1 ether);
        vm.prank(user);
        vm.expectRevert(TroyLiquidity.NotRegistered.selector);
        w.openSister(main, sister, IHermes(HERMES), 0, 0, DEV, block.timestamp + 300);
        assertEq(address(w).balance, 1 ether, "nothing spent");
    }

    /// Variant: registered to the real pool, but initialised at a fake price with no liquidity.
    /// The wallet moves the empty pool onto the real price for free before adding, so the trap
    /// is harmless: the user's position ends up at the fair price.
    function test_emptySisterAtFakePrice_isRepricedNotExploited() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(BDY);
        (uint160 spReal,,,) = PM.getSlot0(main.toId());
        HermesHook(HERMES).register(sister, main, true);
        PM.initialize(sister, spReal / 1000);

        TroyLiquidity w = _wallet(1 ether);
        _open(w, main, sister);
        (uint160 s,,,) = PM.getSlot0(sister.toId());
        (uint160 m,,,) = PM.getSlot0(main.toId());
        assertApproxEqRel(uint256(s), uint256(m), 0.001e18, "sister sits at the real price");
    }

    /// A sister with liquidity far from the real price: the wallet's dust trade makes Hermes
    /// arbitrage it back (paid for by whoever mispriced it), and only then does the user join.
    function test_fundedSisterAtFakePrice_isArbedBackBeforeJoining() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(BDY);
        (uint160 spReal,,,) = PM.getSlot0(main.toId());
        HermesHook(HERMES).register(sister, main, true);
        PM.initialize(sister, spReal / 2); // token 4x too dear
        TroyLiquidity seed = new TroyLiquidity{value: 0}(PM, address(this));
        deal(BDY, address(seed), 1e24); vm.deal(address(seed), 1 ether);
        seed.modify(sister, -887220, 887220, 1e18);

        TroyLiquidity w = _wallet(1 ether);
        _open(w, main, sister);
        (uint160 s,,,) = PM.getSlot0(sister.toId());
        (uint160 m,,,) = PM.getSlot0(main.toId());
        uint256 gapBps = s > m ? (uint256(s) * 10_000 / m - 10_000) * 2 : (uint256(m) * 10_000 / s - 10_000) * 2;
        console.log("price gap after join (bps)", gapBps);
        assertLt(gapBps, DEV, "joined only after the price was pulled back inside the band");
    }

    /// A small drift inside the band is accepted; just outside it is refused.
    function test_priceBandEdges() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(BDY);
        HermesHook(HERMES).register(sister, main, true);
        (uint160 spReal,,,) = PM.getSlot0(main.toId());
        PM.initialize(sister, uint160(uint256(spReal) * 1005 / 1000)); // ~1% price gap before our swap
        TroyLiquidity w = _wallet(0.2 ether);
        _open(w, main, sister); // our own buy moves the main pool slightly; still well inside 3%

        (PoolKey memory m2, PoolKey memory s2) = _keys(VOLTA);
        TroyLiquidity w2 = _wallet(0.2 ether);
        vm.prank(user);
        vm.expectRevert(TroyLiquidity.PriceMismatch.selector);
        w2.openSister(m2, s2, IHermes(HERMES), 0, 0, 0, block.timestamp + 300); // 0% band: any gap fails
    }

    function test_refuses_expired() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(VOLTA);
        TroyLiquidity w = _wallet(0.1 ether);
        vm.prank(user);
        vm.expectRevert(TroyLiquidity.Expired.selector);
        w.openSister(main, sister, IHermes(HERMES), 0, 0, DEV, block.timestamp - 1);
    }

    function test_refuses_minimumsNotMet() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(VOLTA);
        TroyLiquidity w = _wallet(0.1 ether);
        vm.prank(user);
        vm.expectRevert(TroyLiquidity.Slippage.selector);
        w.openSister(main, sister, IHermes(HERMES), type(uint256).max, 0, DEV, block.timestamp + 300);
        vm.prank(user);
        vm.expectRevert(TroyLiquidity.Slippage.selector);
        w.openSister(main, sister, IHermes(HERMES), 0, type(uint128).max, DEV, block.timestamp + 300);
    }

    function test_onlyOwner() public {
        (PoolKey memory main, PoolKey memory sister) = _keys(VOLTA);
        TroyLiquidity w = _wallet(0.1 ether);
        vm.expectRevert(TroyLiquidity.NotOwner.selector);
        w.openSister(main, sister, IHermes(HERMES), 0, 0, DEV, block.timestamp + 300);
        vm.expectRevert(TroyLiquidity.NotOwner.selector);
        w.exit(sister);
        vm.expectRevert(TroyLiquidity.NotOwner.selector);
        w.withdraw(address(0), 1);
    }
}
