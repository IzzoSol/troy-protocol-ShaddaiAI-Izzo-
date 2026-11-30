// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

import {TroyLiquidity, IHermes} from "../src/TroyLiquidity.sol";

/// @notice Opens an official Hermes sister pool for any Montra token (env TOKEN), next to its Montra pool.
///         1. deploys an owner-only liquidity wallet (TroyLiquidity) and funds it with AMOUNT HYPE
///         2. openSister: buys the token with half in the Montra pool (max 5% under the quote), registers
///            the sister in Hermes, initialises it at the Montra price, adds full-range liquidity
/// env: TOKEN (the Montra token), AMOUNT (HYPE in wei, e.g. 300000000000000000 = 0.3 HYPE)
contract OpenMontraSister is Script {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant HERMES = 0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0;
    address constant MONTRA_HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;

    function run() external {
        uint256 amount = vm.envUint("AMOUNT");
        address token = vm.envAddress("TOKEN");
        PoolKey memory main = PoolKey(Currency.wrap(address(0)), Currency.wrap(token), 8388608, 200, IHooks(MONTRA_HOOK));
        PoolKey memory sister = PoolKey(Currency.wrap(address(0)), Currency.wrap(token), 3000, 60, IHooks(HERMES));

        (uint160 mp,,,) = PM.getSlot0(main.toId());
        require(mp != 0, "no Montra pool");
        (uint160 sp,,,) = PM.getSlot0(sister.toId());
        require(sp == 0, "sister already exists: join it from the site instead");
        // tokens per HYPE at the current price, for half the amount; accept down to 95% (Montra fee + impact)
        uint256 quoted = (amount / 2) * uint256(mp) / (1 << 96) * uint256(mp) / (1 << 96);

        vm.startBroadcast();
        TroyLiquidity liq = new TroyLiquidity(PM, msg.sender);
        (bool ok,) = address(liq).call{value: amount}("");
        require(ok, "fund");
        (uint128 L, uint256 got) = liq.openSister(main, sister, IHermes(HERMES), quoted * 90 / 100, 1, 200, block.timestamp + 600);
        vm.stopBroadcast();

        console.log("TroyLiquidity wallet:", address(liq));
        console.log("tokens bought:", got);
        console.log("liquidity L:", uint256(L));
        console.log("left in wallet, HYPE wei:", address(liq).balance);
        console.log("left in wallet, tokens:", IERC20Minimal(token).balanceOf(address(liq)));
    }
}
