// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PriceHistory} from "../src/oracle/PriceHistory.sol";
import {EL1ReadAdapter} from "../src/oracle/EL1ReadAdapter.sol";
import {IHyperCoreReader} from "../src/oracle/IHyperCoreReader.sol";

/// @notice Deploys the Troy price-history oracle on Elysium (chain 99901).
///
///         DO NOT RUN before the EL1Read precompile is live and src/oracle/EL1ReadAdapter.sol
///         has been checked against its published ABI. PriceHistory is immutable: a wrong
///         adapter means a redeploy and a new address for every integrator.
///
///         Env:
///           EL1_READ          address of the EL1Read precompile (an adapter is deployed for it), or
///           HYPERCORE_READER  address of an already deployed IHyperCoreReader adapter
///           POOL_MANAGER      optional, defaults to the Elysium mainnet PoolManager
///           MAX_SOURCE_LAG    optional, seconds, default 60. Core samples are skipped when the
///                             reader's HyperCore time is more than this far from block time,
///                             behind or ahead. Immutable once deployed.
///
///         Dry run:  forge script script/DeployPriceHistory.s.sol --rpc-url $RPC
///         Send:     add --broadcast --private-key ... (only after the checks above)
contract DeployPriceHistory is Script {
    address constant ELYSIUM_POOL_MANAGER = 0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1;

    function run() external returns (PriceHistory history, IHyperCoreReader reader) {
        address poolManager = vm.envOr("POOL_MANAGER", ELYSIUM_POOL_MANAGER);
        uint256 maxSourceLag = vm.envOr("MAX_SOURCE_LAG", uint256(60));
        address existingReader = vm.envOr("HYPERCORE_READER", address(0));
        address el1Read = vm.envOr("EL1_READ", address(0));
        require(existingReader != address(0) || el1Read != address(0), "set EL1_READ or HYPERCORE_READER");
        require(poolManager.code.length != 0, "POOL_MANAGER has no code on this chain");
        require(maxSourceLag <= type(uint32).max, "MAX_SOURCE_LAG too large");
        if (existingReader != address(0)) {
            require(existingReader.code.length != 0, "HYPERCORE_READER has no code on this chain");
            // PriceHistory skips every sample whose reader time is outside block time +- maxSourceLag,
            // so a reader that reports milliseconds or a stale time would make every core feed dead.
            uint256 coreTs = IHyperCoreReader(existingReader).coreTimestamp();
            require(
                coreTs <= block.timestamp + maxSourceLag && coreTs + maxSourceLag >= block.timestamp,
                "reader coreTimestamp is outside the MAX_SOURCE_LAG band (wrong unit?)"
            );
        }

        vm.startBroadcast();
        reader = existingReader != address(0) ? IHyperCoreReader(existingReader) : new EL1ReadAdapter(el1Read);
        history = new PriceHistory(reader, IPoolManager(poolManager), uint32(maxSourceLag));
        vm.stopBroadcast();

        console2.log("chain id        ", block.chainid);
        console2.log("reader (adapter)", address(reader));
        console2.log("pool manager    ", poolManager);
        console2.log("max source lag  ", maxSourceLag);
        console2.log("PriceHistory    ", address(history));
    }
}
