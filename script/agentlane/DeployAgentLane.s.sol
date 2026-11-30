// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {HookMiner} from "v4-periphery/test/shared/HookMiner.sol";

import {AgentLaneHook, IMandateRegistry, ILaneOracle} from "../../src/agentlane/AgentLaneHook.sol";

/// @notice DRY RUN ONLY. Simulates deploying the agent lane hook on Elysium (address mined for
///         its permission bits through the standard CREATE2 deployer), configuring a HYPE/USDC
///         dynamic-fee pool and initialising it at Troy Oracle's live price. Refuses to run with
///         --broadcast: the agent lane is a tested prototype, not audited, not deployed.
/// Run: forge script script/agentlane/DeployAgentLane.s.sol --fork-url https://rpc.elysium.kinetiq.xyz
/// env (optional): OWNER (default: the script sender), TREASURY (default OWNER), CUT_BPS (default
///      2000), BASE_FEE (3000), AGENT_FEE (1500), GUARD_BPS (0 = off), INIT_POOL (true)
contract DeployAgentLane is Script {
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant MANDATE_FACTORY = 0x6f043507729D617c78235dE20Bd4812b44be5E46; // Troy Mandates (live)
    address constant TROY_ORACLE = 0x289eCEa47D1342EF099c1E46a3501b74B488dB22; // PoseidonFeed (live)
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    uint32 constant HYPE = 159;
    // beforeInitialize | beforeSwap | afterSwap | afterSwapReturnDelta
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 7) | (1 << 6) | (1 << 2));

    function run() external {
        require(
            !vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) && !vm.isContext(VmSafe.ForgeContext.ScriptResume),
            "DeployAgentLane is dry-run only: remove --broadcast"
        );
        require(block.chainid == 99901, "run against an Elysium fork (--fork-url)");
        address sender = msg.sender;
        address owner = vm.envOr("OWNER", sender);
        address treasury = vm.envOr("TREASURY", owner);
        uint16 cutBps = uint16(vm.envOr("CUT_BPS", uint256(2000)));

        bytes memory args = abi.encode(
            PM, IMandateRegistry(MANDATE_FACTORY), ILaneOracle(TROY_ORACLE), sender, treasury, cutBps
        );
        (address want, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, FLAGS, type(AgentLaneHook).creationCode, args);

        vm.startBroadcast(sender); // simulated only: the guard above refuses --broadcast
        AgentLaneHook hook = new AgentLaneHook{salt: salt}(
            PM, IMandateRegistry(MANDATE_FACTORY), ILaneOracle(TROY_ORACLE), sender, treasury, cutBps
        );
        require(address(hook) == want, "hook address mismatch");
        console.log("AgentLaneHook (simulated):", address(hook));
        console.log("  salt:");
        console.logBytes32(salt);
        console.log("  registry (MandateFactory):", MANDATE_FACTORY);
        console.log("  oracle (PoseidonFeed):    ", TROY_ORACLE);
        console.log("  treasury / cut bps:       ", treasury, cutBps);

        PoolKey memory key =
            PoolKey(Currency.wrap(address(0)), Currency.wrap(USDC), LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(address(hook)));
        AgentLaneHook.Config memory cfg = AgentLaneHook.Config({
            asset: HYPE,
            baseIs0: true,
            dec0: 18,
            dec1: 6,
            baseFee: uint24(vm.envOr("BASE_FEE", uint256(3000))),
            agentFee: uint24(vm.envOr("AGENT_FEE", uint256(1500))),
            maxFee: 100_000,
            calmBps: 20,
            captureBps: 5000,
            guardBps: uint16(vm.envOr("GUARD_BPS", uint256(0)))
        });
        hook.setConfig(key, cfg);
        console.log("HYPE/USDC pool configured: base / agent fee pips", cfg.baseFee, cfg.agentFee);

        if (vm.envOr("INIT_POOL", true)) {
            uint64 px = ILaneOracle(TROY_ORACLE).oraclePx(HYPE);
            if (px == 0) {
                console.log("Troy Oracle is stale on this fork: pool NOT initialised (needs a fresh price)");
            } else {
                PM.initialize(key, uint160(Math.sqrt((uint256(px) << 192) / 1e20)));
                console.log("Pool initialised at Troy Oracle HYPE (1e8):", px);
            }
        }
        console.log("  pool id:");
        console.logBytes32(keccak256(abi.encode(key)));
        if (owner != sender) hook.setOwner(owner);
        vm.stopBroadcast();
        console.log("Nothing was broadcast.");
    }
}
