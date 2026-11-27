// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {HookMiner} from "v4-periphery/test/shared/HookMiner.sol";

import {PoseidonFeed} from "../src/PoseidonFeed.sol";
import {PoseidonHook} from "../src/PoseidonHook.sol";
import {ICoreRead} from "../src/interfaces/IElysiumCore.sol";

/// @notice Deploys PoseidonFeed + PoseidonHook (address mined for its permission bits) and,
///         if TOKEN0/TOKEN1 are set, configures and initialises one Poseidon pool.
/// env: POOL_MANAGER (unset = deploy a fresh one, local only), OWNER, TREASURY, PUSHER,
///      CUT_BPS (default 2000), ASSET (HyperCore asset id), TOKEN0, TOKEN1 (sorted),
///      BASE_IS_0, DEC0, DEC1, SQRT_PRICE_X96, TICK_SPACING (default 60)
contract DeployPoseidon is Script {
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    // beforeInitialize | beforeAddLiquidity | beforeSwap | afterSwap | afterSwapReturnDelta
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 11) | (1 << 7) | (1 << 6) | (1 << 2));

    function run() external {
        address owner = vm.envAddress("OWNER");
        address treasury = vm.envOr("TREASURY", owner);
        address pusher = vm.envAddress("PUSHER");
        uint16 cutBps = uint16(vm.envOr("CUT_BPS", uint256(2000)));

        vm.startBroadcast();
        IPoolManager pm = IPoolManager(vm.envOr("POOL_MANAGER", address(0)));
        if (address(pm) == address(0)) {
            pm = new PoolManager(owner);
            console.log("PoolManager (fresh, local only):", address(pm));
        }

        PoseidonFeed feed = new PoseidonFeed(owner, pusher);
        console.log("PoseidonFeed:", address(feed));

        bytes memory args = abi.encode(pm, ICoreRead(address(feed)), msg.sender, treasury, cutBps);
        (address want, bytes32 salt) = HookMiner.find(CREATE2_DEPLOYER, FLAGS, type(PoseidonHook).creationCode, args);
        PoseidonHook hook = new PoseidonHook{salt: salt}(pm, ICoreRead(address(feed)), msg.sender, treasury, cutBps);
        require(address(hook) == want, "hook address mismatch");
        console.log("PoseidonHook:", address(hook));

        address t0 = vm.envOr("TOKEN0", address(0));
        if (t0 != address(0)) {
            PoolKey memory key = PoolKey(
                Currency.wrap(t0), Currency.wrap(vm.envAddress("TOKEN1")), LPFeeLibrary.DYNAMIC_FEE_FLAG,
                int24(int256(vm.envOr("TICK_SPACING", uint256(60)))), IHooks(address(hook))
            );
            hook.setConfig(key, PoseidonHook.Config({
                asset: uint32(vm.envUint("ASSET")), baseIs0: vm.envBool("BASE_IS_0"),
                dec0: uint8(vm.envUint("DEC0")), dec1: uint8(vm.envUint("DEC1")),
                baseFee: 3000, maxFee: 100_000, calmBps: 20, slope: 100,
                depthBps: 50, imbalanceBps: 100, sampleSecs: 60, captureBps: 5000,
                openBps: 5000, source: PoseidonHook.PriceSource.Oracle
            }));
            pm.initialize(key, uint160(vm.envUint("SQRT_PRICE_X96")));
            console.log("Pool initialised with Poseidon");
        }
        if (owner != msg.sender) hook.setOwner(owner);
        vm.stopBroadcast();
    }
}
