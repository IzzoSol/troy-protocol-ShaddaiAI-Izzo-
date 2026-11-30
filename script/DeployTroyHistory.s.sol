// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PriceHistory} from "../src/oracle/PriceHistory.sol";
import {PoseidonFeedReader} from "../src/oracle/PoseidonFeedReader.sol";
import {IPoseidonFeed} from "../src/oracle/IPoseidonFeed.sol";

/// @notice Troy Oracle price history: records the live Troy Oracle (PoseidonFeed) prices on chain so
///         any contract on Elysium can read averages (TWAP), the price at a past time, and freshness.
///         Deploys PoseidonFeedReader + PriceHistory (no owner) and one CoreOracle feed per asset with a
///         15 s minimum interval, grown to CARDINALITY slots (720 = 3 h of history at 15 s).
///         Anyone can poke the feeds; the Troy Oracle keeper pokes them after its pushes.
/// env (optional): CARDINALITY (default 720)
contract DeployTroyHistory is Script {
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant FEED = 0x289eCEa47D1342EF099c1E46a3501b74B488dB22;
    uint16 constant MIN_INTERVAL = 15;
    uint16 constant START = 64;

    function run() external {
        require(block.chainid == 99901 || block.chainid == 31337, "wrong chain");
        require(FEED.code.length > 0 && address(PM).code.length > 0, "feed or PoolManager missing");
        uint16 card = uint16(vm.envOr("CARDINALITY", uint256(720)));
        uint32[5] memory assets = [uint32(159), 110002, 110052, 110003, 110001];
        string[5] memory names = ["HYPE", "NVDA", "SP500", "GOLD", "TSLA"];

        vm.startBroadcast();
        PoseidonFeedReader reader = new PoseidonFeedReader(IPoseidonFeed(FEED));
        PriceHistory history = new PriceHistory(reader, PM, 60);
        bytes32[5] memory ids;
        for (uint256 i; i < 5; i++) {
            ids[i] = history.createCoreFeedWith(PriceHistory.Kind.CoreOracle, assets[i], MIN_INTERVAL, START);
            if (card > START) history.grow(ids[i], card);
        }
        vm.stopBroadcast();

        console.log("PoseidonFeedReader:", address(reader));
        console.log("PriceHistory:", address(history));
        for (uint256 i; i < 5; i++) {
            console.log(names[i], assets[i]);
            console.logBytes32(ids[i]);
        }
    }
}
