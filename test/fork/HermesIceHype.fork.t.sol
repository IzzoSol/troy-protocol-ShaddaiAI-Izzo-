// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TroyLiquidity, IHermes} from "../../src/TroyLiquidity.sol";

interface IHermesView {
    function totalCaptured(Currency) external view returns (uint256);
}

/// @notice ICE (Iceberg) trades most on a HOOKLESS HYPE/ICE 0.9% v4 pool (fee 9000, tick spacing 90).
///         Hermes accepts hookless main pools with no approval. Open a sister next to it, push the
///         main pool with growing buys, and find the gap at which a dust swap in the sister pays.
/// forge test --match-contract HermesIceHype --fork-url https://rpc.elysium.kinetiq.xyz -vv
contract HermesIceHypeFork is Test {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant HERMES = 0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0;
    address constant ICE = 0x49c08C6Bb912f512A467a2973FB93Cb2c91436dE;

    function _main() internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(address(0)), Currency.wrap(ICE), 9000, 90, IHooks(address(0)));
    }
    function _sister() internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(address(0)), Currency.wrap(ICE), 3000, 60, IHooks(HERMES));
    }

    function test_openAndCaptureNextToHooklessPool() public {
        PoolKey memory main = _main(); PoolKey memory sister = _sister();
        (uint160 mp,,,) = PM.getSlot0(main.toId());
        assertGt(mp, 0, "ICE/HYPE 0.9% pool is live");
        (uint160 sp0,,,) = PM.getSlot0(sister.toId());
        assertEq(sp0, 0, "no Hermes ICE pool yet");

        TroyLiquidity w = new TroyLiquidity(PM, address(this));
        vm.deal(address(w), 1 ether);
        (uint128 L, uint256 got) = w.openSister(main, sister, IHermes(HERMES), 1, 1, 200, block.timestamp + 600);
        assertGt(L, 0);
        (uint160 sp,,,) = PM.getSlot0(sister.toId());
        (mp,,,) = PM.getSlot0(main.toId());
        assertEq(sp, mp, "sister opens at the main price");
        console.log("opened with 1 HYPE, ICE bought:", got / 1e18);

        TroyLiquidity trader = new TroyLiquidity(PM, address(this));
        TroyLiquidity keeper = new TroyLiquidity(PM, address(this));
        vm.deal(address(keeper), 0.01 ether);
        bool paid;
        for (uint256 i; i < 20 && !paid; i++) paid = _step(i, trader, keeper);
        assertTrue(paid, "Hermes captured next to the hookless ICE pool");
        uint256 b = address(this).balance;
        w.exit(sister);
        assertGt(address(this).balance, b, "exit returns HYPE");
        assertGt(IERC20(ICE).balanceOf(address(this)), 0, "exit returns ICE");
    }

    function _step(uint256 i, TroyLiquidity trader, TroyLiquidity keeper) internal returns (bool) {
        vm.deal(address(trader), 2 ether);
        trader.swap(_main(), true, 2 ether, 0);                    // HYPE -> ICE on the main pool, price of ICE up
        (uint160 m,,,) = PM.getSlot0(_main().toId());
        (uint160 s,,,) = PM.getSlot0(_sister().toId());
        uint256 gapBps = uint256(s) * uint256(s) / uint256(m) * 1e4 / uint256(m); // ICE per HYPE ratio
        uint256 c0 = IHermesView(HERMES).totalCaptured(Currency.wrap(address(0)));
        keeper.swap(_sister(), true, 1e12, 0);                      // dust swap in the Hermes pool
        uint256 cap = IHermesView(HERMES).totalCaptured(Currency.wrap(address(0))) - c0;
        console.log("buys of 2 HYPE:", i + 1);
        console.log("  sister/main ICE-per-HYPE ratio (bps, 10000 = no gap):", gapBps);
        console.log("  captured (micro-HYPE):", cap / 1e12);
        return cap > 0;
    }

    receive() external payable {}
}
