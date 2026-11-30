// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, Vm, console} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {AgentLaneHook, IMandateRegistry, ILaneOracle} from "../../src/agentlane/AgentLaneHook.sol";
import {MandateFactory} from "../../src/mandates/MandateFactory.sol";
import {MandateAccount} from "../../src/mandates/MandateAccount.sol";

/// The part of the live Troy Oracle (PoseidonFeed) the test drives.
interface IPoseidonFeedLive {
    function setPusher(address p, bool ok) external;
    function push(uint32 asset, uint64 mark, uint64 oracle, uint64 bidSz, uint64 askSz) external;
    function oraclePx(uint32 asset) external view returns (uint64);
    function ticks(uint32 asset) external view returns (uint64, uint64, uint64, uint64, uint40);
}

/// Elysium mainnet fork. Uses the LIVE Troy Mandates factory (a real account is created with
/// the live factory's create()), the live PoolManager and the live Troy Oracle. The lane hook
/// and its HYPE/USDC dynamic-fee pool exist only on the fork.
/// Run: forge test --match-path test/agentlane/AgentLaneFork.t.sol --fork-url https://rpc.elysium.kinetiq.xyz -vv
contract AgentLaneFork is Test {
    using CurrencyLibrary for Currency;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    MandateFactory constant FACTORY = MandateFactory(0x6f043507729D617c78235dE20Bd4812b44be5E46);
    IPoseidonFeedLive constant FEED = IPoseidonFeedLive(0x289eCEa47D1342EF099c1E46a3501b74B488dB22);
    address constant FEED_OWNER = 0xc975eaAD1412338AA882506C39114B82c00654eD;
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    uint32 constant HYPE = 159;
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 7) | (1 << 6) | (1 << 2));
    bytes32 constant LANE_FEE_SIG = keccak256("LaneFee(bytes32,address,bool,int256,uint24)");

    address owner = makeAddr("mandate-owner");
    address agent = makeAddr("mandate-agent");
    address pusher = makeAddr("pusher");
    address treasury = makeAddr("troy-treasury");

    AgentLaneHook hook;
    MandateAccount acct;
    PoolKey key;
    PoolSwapTest router;
    uint64 live;

    function setUp() public {
        if (block.chainid != 99901) vm.createSelectFork("https://rpc.elysium.kinetiq.xyz");
        assertEq(block.chainid, 99901);
        assertGt(address(FACTORY).code.length, 0, "live factory");

        // fresh tick at Hyperliquid's live oracle price, so the fork is never stale
        vm.prank(FEED_OWNER);
        FEED.setPusher(pusher, true);
        (, live,,,) = FEED.ticks(HYPE);
        _push(live);

        // the lane hook, at an address carrying its permission bits
        address a = address(FLAGS | (uint160(0xA6E7) << 144));
        deployCodeTo(
            "AgentLaneHook.sol:AgentLaneHook",
            abi.encode(PM, IMandateRegistry(address(FACTORY)), ILaneOracle(address(FEED)), address(this), treasury, uint16(2000)),
            a
        );
        hook = AgentLaneHook(a);

        // HYPE (native) / USDC, dynamic fee, at the live oracle price
        key = PoolKey(Currency.wrap(address(0)), Currency.wrap(USDC), LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(a));
        hook.setConfig(
            key,
            AgentLaneHook.Config({
                asset: HYPE,
                baseIs0: true,
                dec0: 18,
                dec1: 6,
                baseFee: 3000,
                agentFee: 1500,
                maxFee: 100_000,
                calmBps: 20,
                captureBps: 5000,
                guardBps: 0
            })
        );
        PM.initialize(key, uint160(Math.sqrt((uint256(live) << 192) / 1e20)));

        PoolModifyLiquidityTest liq = new PoolModifyLiquidityTest(PM);
        router = new PoolSwapTest(PM);
        vm.deal(address(this), 10_000 ether);
        deal(USDC, address(this), 1_000_000e6);
        IERC20Minimal(USDC).approve(address(liq), type(uint256).max);
        IERC20Minimal(USDC).approve(address(router), type(uint256).max);
        liq.modifyLiquidity{value: 5_000 ether}(key, ModifyLiquidityParams(-887220, 887220, 1e16, 0), "");

        // a REAL mandate account from the LIVE factory
        vm.deal(owner, 100 ether);
        vm.startPrank(owner);
        acct = FACTORY.create{value: 20 ether}();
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
        deal(USDC, owner, 5_000e6);
        vm.startPrank(owner);
        IERC20Minimal(USDC).approve(address(acct), 5_000e6);
        acct.deposit(USDC, 5_000e6);
        vm.stopPrank();
    }

    receive() external payable {}

    function _push(uint256 px) internal {
        vm.prank(pusher);
        FEED.push(HYPE, uint64(px), uint64(px), 0, 0);
    }

    function _lastFee() internal view returns (address sender, bool isAgent, int256 gap, uint24 fee) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; --i) {
            if (logs[i - 1].emitter == address(hook) && logs[i - 1].topics[0] == LANE_FEE_SIG) {
                sender = address(uint160(uint256(logs[i - 1].topics[2])));
                (isAgent, gap, fee) = abi.decode(logs[i - 1].data, (bool, int256, uint24));
                return (sender, isAgent, gap, fee);
            }
        }
        revert("no LaneFee");
    }

    function _plain(bool zeroForOne, uint256 amt) internal returns (uint256 out) {
        BalanceDelta d = router.swap{value: zeroForOne ? amt : 0}(
            key,
            SwapParams(zeroForOne, -int256(amt), zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        out = uint256(uint128(zeroForOne ? d.amount1() : d.amount0()));
    }

    struct Leg {
        address sender;
        bool isAgent;
        int256 gap;
        uint24 fee;
        uint256 out;
        uint256 gas;
    }

    function _agentLeg(bool zeroForOne, uint256 amt) internal returns (Leg memory l) {
        vm.recordLogs();
        vm.prank(agent);
        uint256 g = gasleft();
        l.out = acct.swap(key, zeroForOne, amt, 0, block.timestamp + 60);
        l.gas = g - gasleft();
        (l.sender, l.isAgent, l.gap, l.fee) = _lastFee();
    }

    function _plainLeg(bool zeroForOne, uint256 amt) internal returns (Leg memory l) {
        vm.recordLogs();
        uint256 g = gasleft();
        l.out = _plain(zeroForOne, amt);
        l.gas = g - gasleft();
        (l.sender, l.isAgent, l.gap, l.fee) = _lastFee();
    }

    function _log(string memory who, Leg memory l, uint256 amtIn, string memory unit) internal pure {
        console.log(string.concat(who, " sender      "), l.sender);
        console.log(string.concat(who, " on lane     "), l.isAgent ? "yes" : "no");
        console.log(string.concat(who, " gap bps     "), uint256(l.gap < 0 ? -l.gap : l.gap));
        console.log(string.concat(who, " fee pips    "), l.fee);
        console.log(string.concat(who, " fee charged ", unit), amtIn * uint256(l.fee) / 1e6);
        console.log(string.concat(who, " out         "), l.out);
        console.log(string.concat(who, " gas         "), l.gas);
    }

    function test_fork_agentLane_liveFactory_liveOracle() public {
        console.log("block                       ", block.number);
        console.log("live oracle HYPE (1e8)      ", live);
        console.log("mandate account (live factory)", address(acct));
        assertTrue(FACTORY.isAccount(address(acct)), "live factory registered it");
        assertTrue(hook.isMandateAccount(address(acct)));
        assertFalse(hook.isMandateAccount(address(this)));

        // ---- 1. same 2 HYPE sell, same state: agent account vs plain wallet
        uint256 snap = vm.snapshotState();
        Leg memory a = _agentLeg(true, 2 ether);
        vm.revertToState(snap);
        Leg memory p = _plainLeg(true, 2 ether);
        console.log("-- SELL 2 HYPE, pool at the oracle (out = USDC 1e6, fee in HYPE wei)");
        _log("agent", a, 2 ether, "(HYPE wei)");
        _log("plain", p, 2 ether, "(HYPE wei)");
        assertEq(a.sender, address(acct));
        assertTrue(a.isAgent);
        assertEq(a.fee, 1500);
        assertEq(p.sender, address(router));
        assertFalse(p.isAgent);
        assertEq(p.fee, 3000);
        assertGt(a.out, p.out);
        vm.revertToState(snap);

        // ---- 2. Hyperliquid moves 3% up (one push, inside the feed's 5% step): buying HYPE
        //         closes the gap. Agent and plain pay the same surcharge.
        _push(uint256(live) * 103 / 100);
        snap = vm.snapshotState();
        a = _agentLeg(false, 1_000e6);
        uint256 cutA = PM.balanceOf(treasury, key.currency0.toId());
        vm.revertToState(snap);
        p = _plainLeg(false, 1_000e6);
        uint256 cutP = PM.balanceOf(treasury, key.currency0.toId());
        console.log("-- BUY with 1000 USDC, oracle +3% (gap-closing; out = HYPE wei, fee in USDC 1e6)");
        _log("agent", a, 1_000e6, "(USDC 1e6)");
        _log("plain", p, 1_000e6, "(USDC 1e6)");
        console.log("Troy cut agent / plain (HYPE wei, ERC-6909)", cutA, cutP);
        assertTrue(a.isAgent, "still recognised");
        assertGe(a.gap, 290);
        uint24 want = uint24(3000 + (uint256(a.gap) - 30) * 50);
        assertEq(a.fee, want, "agent pays base + capture");
        assertEq(p.fee, want, "plain pays the same");
        assertEq(a.out, p.out, "no discount on a gap-closing trade");
        assertEq(cutA, cutP);
        assertGt(cutP, 0);

        // ---- 3. the oracle goes stale: no discount, base fee for all, never blocked
        vm.warp(block.timestamp + 31);
        assertEq(FEED.oraclePx(HYPE), 0);
        (uint24 qA, bool qIsA,) = hook.quoteFee(key, address(acct), true);
        (uint24 qP,,) = hook.quoteFee(key, address(this), true);
        console.log("-- stale oracle: quote agent / plain (pips)", qA, qP);
        assertEq(qA, 3000);
        assertFalse(qIsA);
        assertEq(qP, 3000);
        _plain(true, 1 ether);
    }
}
