// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {LiquidityAmounts} from "v4-core/test/utils/LiquidityAmounts.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

import {HermesHook} from "../src/HermesHook.sol";
import {TroyLiquidity} from "../src/TroyLiquidity.sol";

/// @notice Opens the first Hermes sister pool: VOLTA/HYPE next to VOLTA's own Volta pool.
///         1. deploys an owner-only liquidity wallet (TroyLiquidity) and funds it with AMOUNT HYPE
///         2. swaps half into VOLTA in the Volta pool (max 5% slippage vs the quoted price)
///         3. registers + initialises the sister pool at the Volta pool's price
///         4. adds both halves as full-range liquidity
/// env: AMOUNT (HYPE in wei, e.g. 210000000000000000 = 0.21 HYPE)
contract OpenVoltaSister is Script {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    HermesHook constant HERMES = HermesHook(0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0);
    address constant VOLTA_HOOK = 0x3aB88DDc3CF2A012af88B60828edb4553697E5dC;
    address constant VOLTA = 0x0f79931689Af199e7CF868ed1107bBA2C83c68f7;

    function run() external {
        uint256 amount = vm.envUint("AMOUNT");
        PoolKey memory main = PoolKey(Currency.wrap(address(0)), Currency.wrap(VOLTA), 0, 60, IHooks(VOLTA_HOOK));
        PoolKey memory sister = PoolKey(Currency.wrap(address(0)), Currency.wrap(VOLTA), 3000, 60, IHooks(address(HERMES)));

        vm.startBroadcast();
        TroyLiquidity liq = new TroyLiquidity(PM, msg.sender);
        (bool ok,) = address(liq).call{value: amount}("");
        require(ok, "fund");

        // 2. buy VOLTA with half
        (uint160 sp,,,) = PM.getSlot0(main.toId());
        uint256 quoted = (amount / 2) * uint256(sp) / (1 << 96) * uint256(sp) / (1 << 96); // VOLTA per HYPE
        uint256 got = liq.swap(main, true, amount / 2, quoted * 95 / 100);
        console.log("VOLTA bought:", got);

        // 3. sister pool at the Volta pool's price
        (sp,,,) = PM.getSlot0(main.toId());
        HERMES.register(sister, main, true); // quote = currency0 = native HYPE
        PM.initialize(sister, sp);

        // 4. full-range liquidity from what the wallet holds (98% to leave rounding room)
        int24 lo = TickMath.minUsableTick(60);
        int24 hi = TickMath.maxUsableTick(60);
        uint256 h = address(liq).balance * 98 / 100;
        uint256 v = IERC20Minimal(VOLTA).balanceOf(address(liq)) * 98 / 100;
        uint128 L = LiquidityAmounts.getLiquidityForAmounts(sp, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), h, v);
        liq.modify(sister, lo, hi, int256(uint256(L)));
        vm.stopBroadcast();

        console.log("TroyLiquidity wallet:", address(liq));
        console.log("liquidity L:", uint256(L));
        console.log("left in wallet, HYPE wei:", address(liq).balance);
        console.log("left in wallet, VOLTA:", IERC20Minimal(VOLTA).balanceOf(address(liq)));
    }
}
