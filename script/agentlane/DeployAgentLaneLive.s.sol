// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {HookMiner} from "v4-periphery/test/shared/HookMiner.sol";

import {AgentLaneHook, IMandateRegistry, ILaneOracle} from "../../src/agentlane/AgentLaneHook.sol";

/// @notice BROADCASTABLE launch script. Deploys the agent lane hook on Elysium (address mined for
///         its permission bits through the standard CREATE2 deployer), owner = the sender,
///         configures the launch pool (native HYPE / USDC, dynamic fee, tick spacing 60) and
///         initialises it at Troy Oracle's current HYPE price. Adds NO liquidity: the owner adds
///         it later. The oracle guard ships off. Chain guard: Elysium (99901) or a local node (31337).
/// Dry run: forge script script/agentlane/DeployAgentLaneLive.s.sol --fork-url https://rpc.elysium.kinetiq.xyz \
///          --sender <owner>
/// env (optional): TREASURY (default: the sender), CUT_BPS (2000), BASE_FEE (3000), AGENT_FEE (1500)
contract DeployAgentLaneLive is Script {
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant MANDATE_FACTORY = 0x6f043507729D617c78235dE20Bd4812b44be5E46; // Troy Mandates (live)
    address constant TROY_ORACLE = 0x289eCEa47D1342EF099c1E46a3501b74B488dB22; // PoseidonFeed (live)
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    uint32 constant HYPE = 159;
    // beforeInitialize | beforeSwap | afterSwap | afterSwapReturnDelta
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 7) | (1 << 6) | (1 << 2));

    function run() external {
        require(block.chainid == 99901 || block.chainid == 31337, "Elysium (99901) or local (31337) only");
        address sender = msg.sender;
        address treasury = vm.envOr("TREASURY", sender);
        uint16 cutBps = uint16(vm.envOr("CUT_BPS", uint256(2000)));

        bytes memory args = abi.encode(
            PM, IMandateRegistry(MANDATE_FACTORY), ILaneOracle(TROY_ORACLE), sender, treasury, cutBps
        );
        (address want, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, FLAGS, type(AgentLaneHook).creationCode, args);

        uint64 px = ILaneOracle(TROY_ORACLE).oraclePx(HYPE);
        require(px != 0, "Troy Oracle HYPE price is stale: push a fresh tick first");

        vm.startBroadcast(sender);
        AgentLaneHook hook = new AgentLaneHook{salt: salt}(
            PM, IMandateRegistry(MANDATE_FACTORY), ILaneOracle(TROY_ORACLE), sender, treasury, cutBps
        );
        require(address(hook) == want, "hook address mismatch");
        console.log("AgentLaneHook:", address(hook));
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
            guardBps: 0 // oracle guard off at launch
        });
        hook.setConfig(key, cfg);
        console.log("HYPE/USDC pool configured: base / agent fee pips", cfg.baseFee, cfg.agentFee);

        // price = USDC raw per HYPE raw = px / 1e8 * 1e6 / 1e18 = px / 1e20
        uint160 sqrtP = uint160(Math.sqrt((uint256(px) << 192) / 1e20));
        PM.initialize(key, sqrtP);
        vm.stopBroadcast();

        console.log("Launch pool initialised at Troy Oracle HYPE (1e8):", px);
        console.log("  sqrtPriceX96:", sqrtP);
        console.log("  pool id:");
        console.logBytes32(keccak256(abi.encode(key)));
        console.log("  owner:", hook.owner());
        console.log("No liquidity added; the owner adds it.");
    }
}
