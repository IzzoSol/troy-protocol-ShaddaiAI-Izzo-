// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TroyLiquidityQ} from "../../src/TroyLiquidityQ.sol";
import {TroyLiquidity, IHermes} from "../../src/TroyLiquidity.sol";

interface IHermesView {
    function totalCaptured(Currency) external view returns (uint256);
    function totalToLPs(Currency) external view returns (uint256);
    function approvedMainHook(address) external view returns (bool);
}

/// @notice Can Hermes capture next to an Ascend pool? ICE (Iceberg) trades on Ascend as ICE/KNTQ.
///         Opens a KNTQ Hermes pool next to it with TroyLiquidityQ, moves the Ascend pool with a big
///         buy, then a keeper-style dust swap in the Hermes pool must capture. Exit must return all.
/// forge test --match-contract AscendIceFork --fork-url https://rpc.elysium.kinetiq.xyz -vv
contract AscendIceFork is Test {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant HERMES = 0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0;
    address constant ASCEND_HOOK = 0xe0dEF4221b9840a610D4e7d55812a79A6431a8eC;
    address constant KNTQ = 0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0;
    address constant ICE = 0x49c08C6Bb912f512A467a2973FB93Cb2c91436dE; // currency0, KNTQ is currency1

    function _main() internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(ICE), Currency.wrap(KNTQ), 8388608, 200, IHooks(ASCEND_HOOK));
    }
    function _sister() internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(ICE), Currency.wrap(KNTQ), 3000, 60, IHooks(HERMES));
    }
    function _hop() internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(address(0)), Currency.wrap(KNTQ), 3000, 60, IHooks(address(0)));
    }
    function _open(uint256 hype) internal returns (TroyLiquidityQ w) {
        w = new TroyLiquidityQ(PM, address(this));
        vm.deal(address(w), hype);
        (uint128 L, uint256 got) = w.openSister(TroyLiquidityQ.Open({
            main: _main(), sister: _sister(), hop: _hop(), hermes: IHermes(HERMES), quoteIs0: false,
            minQuoteOut: 1, minTokenOut: 1, minLiquidity: 1, maxDevBps: 200, deadline: block.timestamp + 600 }));
        assertGt(L, 0, "no liquidity");
        (uint160 sp,,,) = PM.getSlot0(_sister().toId());
        (uint160 mp,,,) = PM.getSlot0(_main().toId());
        assertEq(sp, mp, "sister opens at the Ascend price");
        console.log("opened next to Ascend: L =", uint256(L), "ICE bought =", got);
    }

    function test_ascendIsApproved() public view {
        assertTrue(IHermesView(HERMES).approvedMainHook(ASCEND_HOOK), "Ascend hook approved in Hermes");
        (uint160 mp,,,) = PM.getSlot0(_main().toId());
        assertGt(mp, 0, "ICE/KNTQ Ascend pool is live");
    }

    /// Buy ICE on Ascend in growing sizes; after each, poke the Hermes pool. Reports the first gap that pays.
    function test_captureNextToAscend() public {
        TroyLiquidityQ w = _open(2 ether);
        PoolKey memory main = _main(); PoolKey memory sister = _sister();
        TroyLiquidity trader = new TroyLiquidity(PM, address(this));
        TroyLiquidity keeper = new TroyLiquidity(PM, address(this));
        vm.deal(address(keeper), 0.05 ether);
        keeper.swap(_hop(), true, 0.05 ether, 0);                      // keeper holds a little KNTQ
        uint256[16] memory sizes; for (uint256 j; j < 16; j++) sizes[j] = 1_000 ether;
        bool paid;
        for (uint256 i; i < sizes.length && !paid; i++) {
            deal(KNTQ, address(trader), sizes[i]);
            (uint160 before,,,) = PM.getSlot0(main.toId());
            trader.swap(main, false, sizes[i], 0);                     // KNTQ -> ICE on Ascend (price of ICE up)
            (uint160 afterP,,,) = PM.getSlot0(main.toId());
            (uint160 sp,,,) = PM.getSlot0(sister.toId());
            uint256 gapBps = uint256(afterP) * uint256(afterP) / uint256(sp) * 1e4 / uint256(sp);
            uint256 c0 = IHermesView(HERMES).totalCaptured(Currency.wrap(KNTQ));
            keeper.swap(sister, false, 1e12, 0);                        // dust swap in the Hermes pool
            uint256 got = IHermesView(HERMES).totalCaptured(Currency.wrap(KNTQ)) - c0;
            console.log("step", i + 1);
            
            console.log("  gap vs Hermes pool (bps, 10000 = none):", gapBps);
            console.log("  captured KNTQ (wei):", got);
            if (got > 0) paid = true;
        }
        assertTrue(paid, "Hermes captured next to Ascend");
        uint256 k0 = IERC20(KNTQ).balanceOf(address(this)); uint256 i0 = IERC20(ICE).balanceOf(address(this));
        w.exit(sister);
        assertGt(IERC20(KNTQ).balanceOf(address(this)), k0, "exit returns KNTQ");
        assertGt(IERC20(ICE).balanceOf(address(this)), i0, "exit returns ICE");
    }

    receive() external payable {}
}
