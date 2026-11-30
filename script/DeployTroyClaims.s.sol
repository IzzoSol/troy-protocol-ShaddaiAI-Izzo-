// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {TroyClaims} from "../src/TroyClaims.sol";

/// @notice Deploys TroyClaims (no owner, holds no funds): turns Hermes / Poseidon ERC-6909 claims
///         into the tokens behind them for whoever holds them.
contract DeployTroyClaims is Script {
    function run() external {
        vm.startBroadcast();
        TroyClaims tc = new TroyClaims(IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1));
        vm.stopBroadcast();
        console.log("TroyClaims:", address(tc));
    }
}
