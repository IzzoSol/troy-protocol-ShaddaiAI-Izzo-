// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

import {TroyLiquidity, IHermes} from "../src/TroyLiquidity.sol";

/// @notice Opens an official Hermes sister pool next to a HOOKLESS native-HYPE main pool (any fee
///         and tick spacing). Hermes accepts hookless main pools without an approval. Deploys an
///         owner-only TroyLiquidity wallet, funds it with AMOUNT HYPE and calls openSister (buy half
///         in the main pool, register, initialise at the main price, add full-range liquidity).
///         Refuses if the main pool does not exist or the sister already exists.
/// env: TOKEN, AMOUNT (HYPE in wei), MAIN_FEE (pips, e.g. 9000), MAIN_TS (tick spacing, e.g. 90)
contract OpenSisterHookless is Script {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant HERMES = 0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0;

    function run() external {
        address t = vm.envAddress("TOKEN");
        uint256 amount = vm.envUint("AMOUNT");
        uint24 fee = uint24(vm.envUint("MAIN_FEE"));
        int24 ts = int24(int256(vm.envUint("MAIN_TS")));
        require(msg.sender.balance > amount, "not enough HYPE for the pool + gas");

        PoolKey memory main = PoolKey(Currency.wrap(address(0)), Currency.wrap(t), fee, ts, IHooks(address(0)));
        PoolKey memory sister = PoolKey(Currency.wrap(address(0)), Currency.wrap(t), 3000, 60, IHooks(HERMES));
        (uint160 mp,,,) = PM.getSlot0(main.toId());
        require(mp != 0, "no hookless main pool with that fee / tick spacing");
        (uint160 sp,,,) = PM.getSlot0(sister.toId());
        require(sp == 0, "Hermes pool already exists");
        uint256 quoted = (amount / 2) * uint256(mp) / (1 << 96) * uint256(mp) / (1 << 96);

        vm.startBroadcast();
        TroyLiquidity liq = new TroyLiquidity(PM, msg.sender);
        (bool ok,) = address(liq).call{value: amount}("");
        require(ok, "fund");
        (uint128 L, uint256 got) = liq.openSister(main, sister, IHermes(HERMES), quoted * 90 / 100, 1, 200, block.timestamp + 600);
        vm.stopBroadcast();

        console.log("main pool id:");
        console.logBytes32(PoolId.unwrap(main.toId()));
        console.log("sister pool id:");
        console.logBytes32(PoolId.unwrap(sister.toId()));
        console.log("wallet:", address(liq));
        console.log("tokens bought:", got);
        console.log("liquidity L:", uint256(L));
    }
}

import {PoolId} from "v4-core/src/types/PoolId.sol";
