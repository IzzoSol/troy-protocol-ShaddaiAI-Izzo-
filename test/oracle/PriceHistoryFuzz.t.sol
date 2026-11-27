// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PriceHistory} from "../../src/oracle/PriceHistory.sol";
import {MockHyperCoreReader} from "../../src/oracle/MockHyperCoreReader.sol";

/// @notice Fuzz the cumulative/ring-buffer math against a reference that keeps every sample
///         forever and integrates segment by segment with no buffer and no cumulatives.
contract PriceHistoryFuzzTest is Test {
    MockHyperCoreReader core;
    PriceHistory ph;
    uint32 constant A = 3;
    uint32 constant T0 = 1_800_000_000;
    uint256 constant STEPS = 40;

    // reference history: sample i is in force from ts[i] until ts[i+1] (or forever)
    uint32[] ts;
    int256[] vals;
    int256[] ticks;

    function setUp() public {
        vm.warp(T0);
        core = new MockHyperCoreReader();
        ph = new PriceHistory(core, IPoolManager(address(0xBEEF)), type(uint32).max);
    }

    function _record(bytes32 id) internal {
        (int256 v, int24 t, uint32 at) = ph.latest(id);
        assertEq(at, uint32(block.timestamp));
        ts.push(at);
        vals.push(v);
        ticks.push(t);
    }

    /// @dev Integral of the held series over [a, b), straight from the full sample list.
    function _integrate(int256[] storage series, uint32 a, uint32 b) internal view returns (int256 sum) {
        for (uint256 i; i < ts.length; ++i) {
            uint32 from = ts[i];
            uint32 to = i + 1 < ts.length ? ts[i + 1] : type(uint32).max;
            if (from < a) from = a;
            if (to > b) to = b;
            if (to > from) sum += series[i] * int256(uint256(to - from));
        }
    }

    function _floorDiv(int256 a, int256 b) internal pure returns (int256 q) {
        q = a / b;
        if (a < 0 && a % b != 0) --q;
    }

    function testFuzz_twapMatchesReference(
        uint64[STEPS] memory pxs,
        uint16[STEPS] memory dts,
        uint8 cardSeed,
        uint16 tail,
        uint32 windowSeed,
        uint32 pointSeed,
        uint8 growAt,
        uint8 growBy,
        uint16 intervalSeed
    ) public {
        uint16 card = uint16(bound(cardSeed, 1, 48)); // below, at and above STEPS: wraps and half-full buffers
        // half the runs use the plain one-per-second feed, half a throttled one
        uint16 minInterval = intervalSeed % 2 == 0 ? 1 : uint16(bound(intervalSeed, 2, 3600));
        core.setOracle(A, pxs[0] == 0 ? 1 : pxs[0]);
        bytes32 id = ph.createCoreFeedWith(PriceHistory.Kind.CoreOracle, A, minInterval, card);
        _record(id);

        for (uint256 i = 1; i < STEPS; ++i) {
            if (i == growAt % STEPS) ph.grow(id, card + growBy % 40); // sometimes grow mid-run
            skip(dts[i] % 4000); // 0 is allowed: same-second pokes must be no-ops
            core.setOracle(A, pxs[i]); // 0 is allowed: zero prices must be skipped
            bool wrote = ph.poke(id);
            assertEq(wrote, block.timestamp >= uint256(ts[ts.length - 1]) + minInterval && pxs[i] != 0);
            if (wrote) _record(id);
        }
        skip(tail % 4000);

        uint32 nowTs = uint32(block.timestamp);
        uint32 oldest = ph.oldestTimestamp(id);
        // the guarantee minInterval buys: the retained span never falls below (kept - 1) * minInterval
        {
            uint256 held = ts.length < card ? ts.length : card;
            if (growBy % 40 == 0) assertGe(ts[ts.length - 1] - oldest, (held - 1) * minInterval);
        }
        // without a grow, the buffer must retain exactly min(card, samples) observations
        if (growBy % 40 == 0) {
            uint256 kept = ts.length < card ? ts.length : card;
            assertEq(oldest, ts[ts.length - kept]);
        }

        uint32 maxWindow = nowTs - oldest;
        if (maxWindow == 0) return;
        uint32 window = uint32(bound(windowSeed, 1, maxWindow));

        int256 refValue = _integrate(vals, nowTs - window, nowTs);
        int256 refTick = _integrate(ticks, nowTs - window, nowTs);
        assertEq(ph.twap(id, window), uint256(refValue) / window, "arithmetic twap");
        assertEq(ph.twapTick(id, window), _floorDiv(refTick, int256(uint256(window))), "tick twap");

        // cumulative differences between two arbitrary retained points
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        ago[1] = uint32(bound(pointSeed, 0, window));
        (int56[] memory tc, int160[] memory vc) = ph.observe(id, ago);
        assertEq(int256(vc[1] - vc[0]), _integrate(vals, nowTs - ago[0], nowTs - ago[1]), "value cumulative");
        assertEq(int256(tc[1] - tc[0]), _integrate(ticks, nowTs - ago[0], nowTs - ago[1]), "tick cumulative");

        // one second past the retained history must revert, never return a wrong number
        vm.expectRevert(abi.encodeWithSelector(PriceHistory.TooOld.selector, oldest, oldest - 1));
        ph.twap(id, maxWindow + 1);
    }

    function testFuzz_fundingMatchesReference(
        int64[STEPS] memory rates,
        uint16[STEPS] memory dts,
        uint8 cardSeed,
        uint16 tail,
        uint32 windowSeed
    ) public {
        uint16 card = uint16(bound(cardSeed, 1, 48));
        core.setOracle(A, 1e8);
        core.setFunding(A, rates[0]);
        bytes32 id = ph.createCoreFeed(PriceHistory.Kind.CoreFunding, A, card);
        _record(id);
        for (uint256 i = 1; i < STEPS; ++i) {
            skip(dts[i] % 7200);
            core.setFunding(A, rates[i]);
            if (ph.poke(id)) _record(id);
        }
        skip(tail % 7200);

        uint32 nowTs = uint32(block.timestamp);
        uint32 maxWindow = nowTs - ph.oldestTimestamp(id);
        if (maxWindow == 0) return;
        uint32 window = uint32(bound(windowSeed, 1, maxWindow));
        int256 ref = _integrate(vals, nowTs - window, nowTs);
        assertEq(ph.fundingSince(id, nowTs - window), ref * 1e10 / 3600, "fundingSince");
        assertEq(ph.avgFunding(id, window), ref * 1e10 / int256(uint256(window)), "avgFunding");
    }
}
