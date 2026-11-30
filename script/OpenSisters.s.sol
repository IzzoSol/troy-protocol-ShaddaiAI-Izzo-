// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

import {TroyLiquidity, IHermes} from "../src/TroyLiquidity.sol";

/// @notice Opens official Hermes sister pools for several tokens in one run. For each token it finds
///         the pad pool (Montra, else Volta), deploys an owner-only TroyLiquidity wallet, funds it with
///         AMOUNT HYPE and calls openSister (buy half, register, initialise at the pad price, add
///         full-range liquidity). Tokens with no pad pool, or whose sister already exists, are skipped
///         before anything is sent.
/// env: TOKENS (comma-separated addresses), AMOUNT (HYPE in wei per pool)
contract OpenSisters is Script {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant HERMES = 0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0;
    address constant MONTRA_HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    address constant VOLTA_HOOK = 0x3aB88DDc3CF2A012af88B60828edb4553697E5dC;

    function _key(address token, uint24 fee, int24 ts, address hook) internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(address(0)), Currency.wrap(token), fee, ts, IHooks(hook));
    }

    function run() external {
        address[] memory tokens = vm.envAddress("TOKENS", ",");
        uint256 amount = vm.envUint("AMOUNT");
        require(msg.sender.balance > amount * tokens.length, "not enough HYPE for all pools + gas");

        for (uint256 i; i < tokens.length; i++) {
            address t = tokens[i];
            PoolKey memory main = _key(t, 8388608, 200, MONTRA_HOOK);
            string memory pad = "Montra";
            (uint160 mp,,,) = PM.getSlot0(main.toId());
            if (mp == 0) { main = _key(t, 0, 60, VOLTA_HOOK); pad = "Volta"; (mp,,,) = PM.getSlot0(main.toId()); }
            if (mp == 0) { console.log("SKIP, no Montra or Volta pool:", t); continue; }
            PoolKey memory sister = _key(t, 3000, 60, HERMES);
            (uint160 sp,,,) = PM.getSlot0(sister.toId());
            if (sp != 0) { console.log("SKIP, Hermes pool already exists:", t); continue; }
            uint256 quoted = (amount / 2) * uint256(mp) / (1 << 96) * uint256(mp) / (1 << 96);

            vm.startBroadcast();
            TroyLiquidity liq = new TroyLiquidity(PM, msg.sender);
            (bool ok,) = address(liq).call{value: amount}("");
            require(ok, "fund");
            (uint128 L, uint256 got) = liq.openSister(main, sister, IHermes(HERMES), quoted * 90 / 100, 1, 200, block.timestamp + 600);
            vm.stopBroadcast();

            console.log("----", pad, t);
            console.log("  wallet:", address(liq));
            console.log("  tokens bought:", got);
            console.log("  liquidity L:", uint256(L));
        }
    }
}
