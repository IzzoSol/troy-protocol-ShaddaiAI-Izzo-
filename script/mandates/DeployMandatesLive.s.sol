// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {MandateFactory} from "../../src/mandates/MandateFactory.sol";
import {IMandateOracle} from "../../src/mandates/IMandate.sol";

/// @notice Deploys the Troy Mandates factory on Elysium. Users then create their own accounts
///         from it (one contract per owner). The factory only holds the protocol fee setting
///         (0 at deploy, hard cap 10 bps) and the treasury; it can never touch account funds.
/// env (optional): PROTOCOL_OWNER (default: the sender; a multisig later)
contract DeployMandatesLive is Script {
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant TROY_ORACLE = 0x289eCEa47D1342EF099c1E46a3501b74B488dB22; // PoseidonFeed

    function run() external {
        require(block.chainid == 99901 || block.chainid == 31337, "wrong chain");
        require(address(PM).code.length > 0 && TROY_ORACLE.code.length > 0, "PoolManager or oracle missing");
        address owner = vm.envOr("PROTOCOL_OWNER", msg.sender);
        vm.startBroadcast();
        MandateFactory factory = new MandateFactory(PM, IMandateOracle(TROY_ORACLE), owner);
        vm.stopBroadcast();
        console.log("MandateFactory:", address(factory));
        console.log("protocol owner:", owner);
        console.log("fee bps:", factory.feeBps());
    }
}
