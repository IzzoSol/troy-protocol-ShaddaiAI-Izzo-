// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {MandateFactory} from "../../src/mandates/MandateFactory.sol";
import {MandateAccount} from "../../src/mandates/MandateAccount.sol";
import {IMandateOracle} from "../../src/mandates/IMandate.sol";

/// The part of the live Troy Oracle (PoseidonFeed) the test drives.
interface IPoseidonFeed {
    function owner() external view returns (address);
    function setPusher(address p, bool ok) external;
    function push(uint32 asset, uint64 mark, uint64 oracle, uint64 bidSz, uint64 askSz) external;
    function oraclePx(uint32 asset) external view returns (uint64);
    function ticks(uint32 asset) external view returns (uint64, uint64, uint64, uint64, uint40);
}

/// Elysium mainnet fork: a mandate account trading the live hookless HYPE/USDC 0.3% pool,
/// checked against the live Troy Oracle.
/// Run: forge test --match-path test/mandates/MandateFork.t.sol --fork-url https://rpc.elysium.kinetiq.xyz -vv
contract MandateFork is Test {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    IPoseidonFeed constant FEED = IPoseidonFeed(0x289eCEa47D1342EF099c1E46a3501b74B488dB22);
    address constant FEED_OWNER = 0xc975eaAD1412338AA882506C39114B82c00654eD;
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    uint32 constant HYPE = 159;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address pusher = makeAddr("pusher");
    MandateFactory factory;
    MandateAccount acct;
    PoolKey key;

    function setUp() public {
        if (block.chainid != 99901) vm.createSelectFork("https://rpc.elysium.kinetiq.xyz");
        assertEq(block.chainid, 99901);
        key = PoolKey(Currency.wrap(address(0)), Currency.wrap(USDC), 3000, 60, IHooks(address(0)));
        vm.prank(FEED_OWNER);
        FEED.setPusher(pusher, true);

        factory = new MandateFactory(PM, IMandateOracle(address(FEED)), makeAddr("protocol"));
        vm.deal(owner, 100 ether);
        vm.startPrank(owner);
        acct = factory.create{value: 20 ether}();
        acct.setAgent(agent);
        acct.setLimits(
            MandateAccount.Limits({
                maxTradeUsd: 5_000e6,
                maxDailyUsd: 20_000e6,
                maxSlippageBps: 100,
                maxDrawdownBps: 1500,
                cooldown: 0,
                expiry: uint40(block.timestamp + 7 days)
            })
        );
        acct.setToken(address(0), true, MandateAccount.PriceKind.Feed, HYPE);
        acct.setToken(USDC, true, MandateAccount.PriceKind.Stable, 0);
        acct.setPool(key, true, false, 0);
        vm.stopPrank();
    }

    /// Pool spot price of HYPE in USDC, 1e8.
    function _poolPx() internal view returns (uint256) {
        (uint160 s,,,) = PM.getSlot0(key.toId());
        return Math.mulDiv(uint256(s) * uint256(s), 1e20, 1 << 192);
    }

    function _pushPx(uint256 px) internal {
        vm.prank(pusher);
        FEED.push(HYPE, uint64(px), uint64(px), 0, 0);
    }

    function test_fork_liveOracle_acceptedTrade_thenSlippageRefusal() public {
        (uint64 liveMark, uint64 liveOracle,,, uint40 at) = FEED.ticks(HYPE);
        uint256 pool = _poolPx();
        console.log("block timestamp      ", block.timestamp);
        console.log("live tick at         ", at);
        console.log("live oracle px (1e8) ", liveOracle);
        console.log("live mark px (1e8)   ", liveMark);
        console.log("pool spot px (1e8)   ", pool);
        console.log("pool liquidity       ", PM.getLiquidity(key.toId()));

        // fresh tick at Hyperliquid's live oracle price (re-pushed so the fork is never stale)
        _pushPx(liveOracle);
        assertEq(FEED.oraclePx(HYPE), liveOracle);

        // 1) accepted: the agent sells 2 HYPE for USDC
        uint256 fair = acct.fairOut(address(0), USDC, 2 ether);
        uint256 h0 = address(acct).balance;
        vm.prank(agent);
        uint256 g = gasleft();
        uint256 out = acct.swap(key, true, 2 ether, fair * 98 / 100, block.timestamp + 60);
        uint256 gasUsed = g - gasleft();
        console.log("SELL 2 HYPE: fair USDC (1e6)  ", fair);
        console.log("SELL 2 HYPE: got USDC (1e6)   ", out);
        console.log("SELL 2 HYPE: shortfall bps    ", (fair - Math.min(fair, out)) * 10_000 / fair);
        console.log("gas, agent swap on mainnet fork", gasUsed);
        assertEq(address(acct).balance, h0 - 2 ether);
        assertEq(IERC20Minimal(USDC).balanceOf(address(acct)), out);
        assertGe(out * 10_000, fair * 9_900);

        // 2) accepted: and back, USDC -> HYPE
        vm.prank(agent);
        uint256 hypeOut = acct.swap(key, false, out / 2, 0, block.timestamp + 60);
        console.log("BUY with USDC (1e6)           ", out / 2);
        console.log("BUY: got HYPE (1e18)          ", hypeOut);
        assertGt(hypeOut, 0);

        // 3) refused: the oracle moves 3% above where the pool trades (one push, inside the
        //    feed's 5% step bound). Selling HYPE into the pool now costs >1% vs the oracle.
        uint256 high = liveOracle * 103 / 100;
        _pushPx(high);
        console.log("oracle pushed to (1e8)        ", FEED.oraclePx(HYPE));
        uint256 fairHigh = acct.fairOut(address(0), USDC, 2 ether);
        console.log("SELL 2 HYPE: fair now (1e6)   ", fairHigh);
        uint256 snap = vm.snapshotState();
        vm.prank(agent);
        vm.expectRevert(MandateAccount.SlippageVsOracle.selector);
        acct.swap(key, true, 2 ether, 0, block.timestamp + 60);
        vm.revertToState(snap);
        assertEq(address(acct).balance, h0 - 2 ether + hypeOut, "nothing moved");

        // 4) refused: oracle stale after 30 s
        vm.warp(block.timestamp + 31);
        vm.prank(agent);
        vm.expectRevert(MandateAccount.OracleStale.selector);
        acct.swap(key, true, 1 ether, 0, block.timestamp + 60);

        // 5) the owner takes everything home
        address[] memory list = new address[](2);
        list[1] = USDC;
        vm.prank(owner);
        acct.withdrawAll(list);
        assertEq(address(acct).balance, 0);
        assertEq(IERC20Minimal(USDC).balanceOf(address(acct)), 0);
        console.log("owner HYPE back (1e18)        ", owner.balance);
    }
}
