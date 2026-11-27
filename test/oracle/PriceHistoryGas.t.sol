// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {console2} from "forge-std/console2.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";

import {PriceHistory} from "../../src/oracle/PriceHistory.sol";
import {EL1ReadAdapter} from "../../src/oracle/EL1ReadAdapter.sol";
import {MockHyperCoreReader} from "../../src/oracle/MockHyperCoreReader.sol";

/// @notice Execution gas of the hot paths. Each number is one call made from a probe contract,
///         so "first touch" pays cold account and cold storage access the way a real
///         transaction would. Add the 21,000 base cost for a standalone poke transaction.
///         Core numbers include the adapter hop and a mock precompile (one storage read per
///         call); the real precompile's price is unknown.
///         Run: forge test --match-path 'test/oracle/PriceHistoryGas.t.sol' -vv
contract PriceHistoryGasTest is Deployers {
    MockHyperCoreReader core;
    EL1ReadAdapter adapter;
    PriceHistory ph;
    bytes32 oracleFeed;
    bytes32 fundingFeed;
    bytes32 poolFeed;
    bytes32 cappedPoolFeed;
    bytes32 slowFeed;
    GasProbe probe;
    uint16 constant CARD = 1024;

    function setUp() public {
        vm.warp(1_800_000_000);
        deployFreshManagerAndRouters();
        deployMintAndApprove2Currencies();
        (key,) = initPoolAndAddLiquidity(currency0, currency1, IHooks(address(0)), 3000, SQRT_PRICE_1_1);
        probe = new GasProbe();
        core = new MockHyperCoreReader();
        adapter = new EL1ReadAdapter(address(core));
        ph = new PriceHistory(adapter, manager, 60);
        core.setOracle(0, 100_000e8);
        core.setFunding(0, 1250);
        oracleFeed = ph.createCoreFeed(PriceHistory.Kind.CoreOracle, 0, CARD);
        fundingFeed = ph.createCoreFeed(PriceHistory.Kind.CoreFunding, 0, CARD);
        poolFeed = ph.createPoolFeed(key, CARD);
        cappedPoolFeed = ph.createPoolFeedWith(key, 1, 100, CARD);
        slowFeed = ph.createCoreFeedWith(PriceHistory.Kind.CoreOracle, 0, 60, CARD);
        // fill all three buffers completely (and wrap once) so reads search a full ring
        for (uint256 i; i < uint256(CARD) + 10; ++i) {
            skip(2);
            core.setOracle(0, uint64(100_000e8 + i * 1e8));
            ph.poke(oracleFeed);
            ph.poke(fundingFeed);
            ph.poke(poolFeed);
            ph.poke(cappedPoolFeed);
            ph.poke(slowFeed);
        }
    }

    function _cold(string memory label, bytes memory data) internal returns (bytes memory ret) {
        uint256 g;
        (g, ret) = probe.once(address(ph), data);
        console2.log(label, g);
    }

    function test_gas_report() public {
        bytes32[] memory ids = new bytes32[](3);
        ids[0] = oracleFeed;
        ids[1] = fundingFeed;
        ids[2] = poolFeed;
        uint32[] memory ago = new uint32[](3);
        ago[0] = 1800;
        ago[1] = 600;
        ago[2] = 0;

        console2.log("--- poke (first touch in the tx) ---");
        skip(2);
        assertTrue(abi.decode(_cold("poke core price feed:", abi.encodeCall(ph.poke, (oracleFeed))), (bool)));
        assertFalse(abi.decode(_cold("poke no-op, same second:", abi.encodeCall(ph.poke, (oracleFeed))), (bool)));
        assertTrue(abi.decode(_cold("poke funding feed:", abi.encodeCall(ph.poke, (fundingFeed))), (bool)));
        assertTrue(abi.decode(_cold("poke pool feed:", abi.encodeCall(ph.poke, (poolFeed))), (bool)));
        assertTrue(abi.decode(_cold("poke pool feed with maxTickMove:", abi.encodeCall(ph.poke, (cappedPoolFeed))), (bool)));
        assertFalse(abi.decode(_cold("poke no-op, inside minInterval:", abi.encodeCall(ph.poke, (slowFeed))), (bool)));
        skip(2);
        assertEq(abi.decode(_cold("pokeMany, 3 feeds:", abi.encodeCall(ph.pokeMany, (ids))), (uint256)), 3);

        console2.log("--- reads, 1024-slot full ring (first touch in the tx) ---");
        skip(1);
        _cold("latest:", abi.encodeCall(ph.latest, (oracleFeed)));
        _cold("checkFresh:", abi.encodeCall(ph.checkFresh, (oracleFeed, 60)));
        _cold("twap, window newer than newest observation:", abi.encodeCall(ph.twap, (oracleFeed, 1)));
        _cold("twap 600s:", abi.encodeCall(ph.twap, (oracleFeed, 600)));
        _cold("twapFresh 1800s:", abi.encodeCall(ph.twapFresh, (oracleFeed, 1800, 60)));
        _cold("geoTwap 600s:", abi.encodeCall(ph.geoTwap, (oracleFeed, 600)));
        _cold("pool twap 600s:", abi.encodeCall(ph.twap, (poolFeed, 600)));
        _cold("fundingSince 1200s:", abi.encodeCall(ph.fundingSince, (fundingFeed, uint32(block.timestamp) - 1200)));
        _cold("avgFunding 600s:", abi.encodeCall(ph.avgFunding, (fundingFeed, 600)));
        _cold("observe, 3 points:", abi.encodeCall(ph.observe, (oracleFeed, ago)));
        _cold("basis 600s:", abi.encodeCall(ph.basis, (poolFeed, oracleFeed, 600, false)));

        console2.log("--- same call repeated in one tx (warm) ---");
        (, uint256 warm) = probe.twice(address(ph), abi.encodeCall(ph.twap, (oracleFeed, 600)));
        console2.log("twap 600s:", warm);
        (, warm) = probe.twice(address(ph), abi.encodeCall(ph.latest, (oracleFeed)));
        console2.log("latest:", warm);
        skip(2);
        console2.log("poke core price feed, feed already read in the tx:", probe.readThenPoke(ph, oracleFeed));
        console2.log("poke pool feed, feed already read in the tx:", probe.readThenPoke(ph, poolFeed));

        console2.log("--- setup ---");
        core.setOracle(1, 4_000e8);
        _cold("create core feed, cardinality 1:", abi.encodeCall(ph.createCoreFeed, (PriceHistory.Kind.CoreOracle, 1, 1)));
        _cold("grow by 100 slots:", abi.encodeCall(ph.grow, (ph.coreFeedId(PriceHistory.Kind.CoreOracle, 1), 101)));
    }
}

/// @dev Measures inside one call frame, so warm/cold accounting is the EVM's own.
contract GasProbe {
    function once(address target, bytes calldata data) external returns (uint256 used, bytes memory ret) {
        bool ok;
        uint256 g = gasleft();
        (ok, ret) = target.call(data);
        used = g - gasleft();
        require(ok, "probe call failed");
    }

    function twice(address target, bytes calldata data) external view returns (uint256 cold, uint256 warm) {
        uint256 g = gasleft();
        (bool ok,) = target.staticcall(data);
        cold = g - gasleft();
        g = gasleft();
        (ok,) = target.staticcall(data);
        warm = g - gasleft();
        require(ok);
    }

    function readThenPoke(PriceHistory ph, bytes32 feedId) external returns (uint256 used) {
        ph.latest(feedId);
        uint256 g = gasleft();
        bool wrote = ph.poke(feedId);
        used = g - gasleft();
        require(wrote);
    }
}
