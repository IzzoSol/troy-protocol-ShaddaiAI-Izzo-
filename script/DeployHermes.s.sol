// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {HookMiner} from "v4-periphery/test/shared/HookMiner.sol";
import {HermesHook} from "../src/HermesHook.sol";

/// @notice Deploys Hermes on Elysium's main Uniswap v4 PoolManager with the pad hooks it may
///         arbitrage against approved from block one. Each was tested on a fork of mainnet
///         (test/fork/HermesPads.fork.t.sol, block 6,390,338): captures on both sides, no reverts.
/// env: OWNER, TREASURY (default OWNER), POOL_MANAGER (default Elysium main PM)
contract DeployHermes is Script {
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address constant ELYSIUM_PM = 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1;
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 7) | (1 << 6));

    // pad hooks approved as main pools (fork-tested 2026-11-14)
    address constant MONTRA = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    address constant ASCEND = 0xe0dEF4221b9840a610D4e7d55812a79A6431a8eC;
    address constant VOLTA = 0x3aB88DDc3CF2A012af88B60828edb4553697E5dC;
    // Boxa runs its own PoolManager (0x06c63714fbf1f5753017123e2fcfdede4540b2c4) and its recent
    // pools hold no liquidity: it needs a separate Hermes on that manager, not deployed here.

    function run() external {
        address owner = vm.envAddress("OWNER");
        address treasury = vm.envOr("TREASURY", owner);
        IPoolManager pm = IPoolManager(vm.envOr("POOL_MANAGER", ELYSIUM_PM));
        vm.startBroadcast();
        bytes memory args = abi.encode(pm, msg.sender, treasury);
        (address want, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, FLAGS, type(HermesHook).creationCode, args);
        HermesHook h = new HermesHook{salt: salt}(pm, msg.sender, treasury);
        require(address(h) == want, "hook address mismatch");
        h.setMainHook(MONTRA, true);
        h.setMainHook(ASCEND, true);
        h.setMainHook(VOLTA, true);
        if (owner != msg.sender) h.setOwner(owner);
        vm.stopBroadcast();
        console.log("Hermes:", address(h));
    }
}
