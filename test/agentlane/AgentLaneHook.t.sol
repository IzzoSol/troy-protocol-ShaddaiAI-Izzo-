// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, Vm, console} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {CustomRevert} from "v4-core/src/libraries/CustomRevert.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {AgentLaneHook, IMandateRegistry, ILaneOracle} from "../../src/agentlane/AgentLaneHook.sol";
import {MandateFactory} from "../../src/mandates/MandateFactory.sol";
import {MandateAccount} from "../../src/mandates/MandateAccount.sol";
import {IMandateOracle} from "../../src/mandates/IMandate.sol";

/// Same read surface and staleness rule as PoseidonFeed: a tick older than 30 s reads 0.
contract LaneFeed is IMandateOracle {
    mapping(uint32 => uint64) public px;
    mapping(uint32 => uint40) public at;

    function set(uint32 asset, uint64 p) external {
        px[asset] = p;
        at[asset] = uint40(block.timestamp);
    }

    function oraclePx(uint32 asset) external view returns (uint64) {
        uint40 t = at[asset];
        return t != 0 && block.timestamp <= uint256(t) + 30 ? px[asset] : 0;
    }
}

/// A contract that pretends to be a mandate account: same `factory()` and `owner()` views,
/// swaps straight through the PoolManager like a real account does.
contract FakeAccount is IUnlockCallback {
    IPoolManager public immutable pm;
    address public immutable factory;
    address public immutable owner;

    constructor(IPoolManager _pm, address _factory) payable {
        pm = _pm;
        factory = _factory;
        owner = msg.sender;
    }

    receive() external payable {}

    function isAccount(address) external pure returns (bool) {
        return true; // it may even claim to be a registry: nobody asks it
    }

    function swap(PoolKey calldata key, bool zeroForOne, uint256 amountIn) external {
        pm.unlock(abi.encode(key, zeroForOne, amountIn));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (PoolKey memory key, bool z, uint256 amt) = abi.decode(data, (PoolKey, bool, uint256));
        BalanceDelta d = pm.swap(
            key, SwapParams(z, -int256(amt), z ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), ""
        );
        (int128 a0, int128 a1) = (d.amount0(), d.amount1());
        Currency cin = z ? key.currency0 : key.currency1;
        Currency cout = z ? key.currency1 : key.currency0;
        uint256 owe = uint256(uint128(-(z ? a0 : a1)));
        uint256 got = uint256(uint128(z ? a1 : a0));
        if (Currency.unwrap(cin) == address(0)) {
            pm.settle{value: owe}();
        } else {
            pm.sync(cin);
            MockERC20(Currency.unwrap(cin)).transfer(address(pm), owe);
            pm.settle();
        }
        pm.take(cout, address(this), got);
        return "";
    }
}

/// HYPE (native) / USDC (6 decimals) at $65, a dynamic-fee pool on the agent lane hook, a real
/// MandateFactory + MandateAccount (same code as the live factory) and a mock Troy Oracle.
contract AgentLaneHookTest is Test, Deployers {
    using CurrencyLibrary for Currency;

    uint32 constant HYPE = 159;
    uint64 constant PX = 65e8;
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 7) | (1 << 6) | (1 << 2));
    bytes32 constant LANE_FEE_SIG = keccak256("LaneFee(bytes32,address,bool,int256,uint24)");

    LaneFeed feed;
    MandateFactory factory;
    MandateAccount acct;
    AgentLaneHook hook;
    MockERC20 usdc;
    PoolId id;

    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address treasury = makeAddr("treasury");
    address stranger = makeAddr("stranger");

    function _cfg() internal pure returns (AgentLaneHook.Config memory) {
        return AgentLaneHook.Config({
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
        });
    }

    function _deployHook(address registry, uint160 salt) internal returns (AgentLaneHook h) {
        address a = address(FLAGS | (salt << 20));
        deployCodeTo(
            "AgentLaneHook.sol:AgentLaneHook",
            abi.encode(manager, IMandateRegistry(registry), ILaneOracle(address(feed)), address(this), treasury, uint16(2000)),
            a
        );
        h = AgentLaneHook(a);
    }

    function _sqrt(uint256 num, uint256 den) internal pure returns (uint160) {
        return uint160(Math.sqrt((num << 192) / den));
    }

    function _pool(AgentLaneHook h, AgentLaneHook.Config memory c) internal returns (PoolKey memory k) {
        k = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(usdc)), LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(address(h)));
        h.setConfig(k, c);
        manager.initialize(k, _sqrt(65e6, 1e18));
        modifyLiquidityRouter.modifyLiquidity{value: 200_000 ether}(k, ModifyLiquidityParams(-887220, 887220, 1e18, 0), "");
    }

    function _newAccount(MandateFactory f, address who, PoolKey memory k) internal returns (MandateAccount a) {
        vm.deal(who, 5_000 ether);
        vm.startPrank(who);
        a = f.create{value: 2_000 ether}();
        a.setAgent(agent);
        a.setLimits(
            MandateAccount.Limits({
                maxTradeUsd: 100_000e6,
                maxDailyUsd: 1_000_000e6,
                maxSlippageBps: 500,
                maxDrawdownBps: 0,
                cooldown: 0,
                expiry: uint40(block.timestamp + 30 days)
            })
        );
        a.setToken(address(0), true, MandateAccount.PriceKind.Feed, HYPE);
        a.setToken(address(usdc), true, MandateAccount.PriceKind.Stable, 0);
        a.setPool(k, true, false, 0);
        vm.stopPrank();
        usdc.mint(address(a), 100_000e6);
    }

    function setUp() public {
        vm.warp(1_800_000_000);
        deployFreshManagerAndRouters();
        feed = new LaneFeed();
        feed.set(HYPE, PX);
        usdc = new MockERC20("USDC", "USDC", 6);
        usdc.mint(address(this), 1e30);
        usdc.approve(address(modifyLiquidityRouter), type(uint256).max);
        usdc.approve(address(swapRouter), type(uint256).max);
        vm.deal(address(this), 1_000_000 ether);

        factory = new MandateFactory(manager, feed, makeAddr("protocol"));
        hook = _deployHook(address(factory), 1);
        key = _pool(hook, _cfg());
        id = key.toId();
        acct = _newAccount(factory, owner, key);
    }

    // ------------------------------------------------------------- helpers

    struct Fee {
        address sender;
        bool agent;
        int256 gap;
        uint24 fee;
    }

    function _lastFee() internal view returns (Fee memory f) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = logs.length; i > 0; --i) {
            Vm.Log memory l = logs[i - 1];
            if (l.emitter == address(hook) && l.topics[0] == LANE_FEE_SIG) {
                f.sender = address(uint160(uint256(l.topics[2])));
                (f.agent, f.gap, f.fee) = abi.decode(l.data, (bool, int256, uint24));
                return f;
            }
        }
        revert("no LaneFee");
    }

    /// The agent swaps through its account. Returns what the account received.
    function _agentSwap(MandateAccount a, bool zeroForOne, uint256 amt) internal returns (uint256 out, Fee memory f) {
        vm.recordLogs();
        vm.prank(agent);
        out = a.swap(key, zeroForOne, amt, 0, block.timestamp);
        f = _lastFee();
    }

    /// A plain wallet swaps through the standard router. Returns what it received.
    function _plainSwap(bool zeroForOne, uint256 amt) internal returns (uint256 out, Fee memory f) {
        vm.recordLogs();
        BalanceDelta d = swapRouter.swap{value: zeroForOne ? amt : 0}(
            key,
            SwapParams(zeroForOne, -int256(amt), zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        out = uint256(uint128(zeroForOne ? d.amount1() : d.amount0()));
        f = _lastFee();
    }

    function _plainSwapRaw(bool zeroForOne, uint256 amt) internal {
        swapRouter.swap{value: zeroForOne ? amt : 0}(
            key,
            SwapParams(zeroForOne, -int256(amt), zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    /// Asserts `err` is the PoolManager's wrap of the hook's OracleGuard revert.
    function _assertGuard(bytes memory err) internal view {
        assertEq(bytes4(err), CustomRevert.WrappedError.selector, "wrapped hook error");
        bytes memory body = new bytes(err.length - 4);
        for (uint256 i; i < body.length; ++i) body[i] = err[i + 4];
        (address target,, bytes memory reason,) = abi.decode(body, (address, bytes4, bytes, bytes));
        assertEq(target, address(hook));
        assertEq(bytes4(reason), AgentLaneHook.OracleGuard.selector, "OracleGuard");
    }

    function _plainSwapExpectGuard(bool zeroForOne, uint256 amt) internal {
        try swapRouter.swap{value: zeroForOne ? amt : 0}(
            key,
            SwapParams(zeroForOne, -int256(amt), zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        ) {
            revert("expected OracleGuard");
        } catch (bytes memory err) {
            _assertGuard(err);
        }
    }

    // ---------------------------------------------------------- agent lane

    function test_verifiedAccount_getsAgentFee() public {
        assertTrue(factory.isAccount(address(acct)));
        assertTrue(hook.isMandateAccount(address(acct)));

        uint256 snap = vm.snapshotState();
        (uint256 outAgent, Fee memory fa) = _agentSwap(acct, true, 10 ether);
        assertEq(fa.sender, address(acct), "hook sees the account as sender");
        assertTrue(fa.agent);
        assertEq(fa.fee, 1500);

        vm.revertToState(snap);
        (uint256 outPlain, Fee memory fp) = _plainSwap(true, 10 ether);
        assertFalse(fp.agent);
        assertEq(fp.fee, 3000);
        // same trade from the same state: the account keeps ~0.15% more
        uint256 diffBps = (outAgent - outPlain) * 10_000 / outPlain;
        console.log("10 HYPE sell, agent out (USDC 1e6)", outAgent);
        console.log("10 HYPE sell, plain out (USDC 1e6)", outPlain);
        assertGe(diffBps, 14);
        assertLe(diffBps, 15);
    }

    function test_quoteFee_matches() public view {
        (uint24 fa, bool isA,) = hook.quoteFee(key, address(acct), true);
        (uint24 fp, bool isP,) = hook.quoteFee(key, stranger, true);
        assertEq(fa, 1500);
        assertTrue(isA);
        assertEq(fp, 3000);
        assertFalse(isP);
    }

    function test_fakeAccount_paysBaseFee() public {
        FakeAccount fake = new FakeAccount{value: 100 ether}(manager, address(factory));
        assertEq(fake.factory(), address(factory));
        assertFalse(hook.isMandateAccount(address(fake)));
        vm.recordLogs();
        fake.swap(key, true, 10 ether);
        Fee memory f = _lastFee();
        assertEq(f.sender, address(fake));
        assertFalse(f.agent);
        assertEq(f.fee, 3000);
    }

    function test_cloneFactoryAccount_paysBaseFee() public {
        // a byte-identical factory deployed by anyone else: its accounts are real MandateAccounts,
        // but not from the pinned factory
        MandateFactory clone = new MandateFactory(manager, feed, stranger);
        MandateAccount other = _newAccount(clone, stranger, key);
        assertTrue(clone.isAccount(address(other)));
        assertFalse(hook.isMandateAccount(address(other)));
        (, Fee memory f) = _agentSwap(other, true, 10 ether);
        assertFalse(f.agent);
        assertEq(f.fee, 3000);
    }

    function test_ownerAndAgentWallets_payBaseFee() public view {
        // only the account contract itself is on the lane, not its owner's or agent's wallet
        assertFalse(hook.isMandateAccount(owner));
        assertFalse(hook.isMandateAccount(agent));
        assertFalse(hook.isMandateAccount(address(factory)));
    }

    function test_deadRegistry_paysBaseFee_neverBlocks() public {
        // a hook pointed at an address with no code: every lookup is "no", swaps still run
        hook = _deployHook(makeAddr("no-code-registry"), 2);
        key = _pool(hook, _cfg());
        vm.prank(owner);
        acct.setPool(key, true, false, 0);
        assertFalse(hook.isMandateAccount(address(acct)));
        (, Fee memory f) = _agentSwap(acct, true, 10 ether);
        assertFalse(f.agent);
        assertEq(f.fee, 3000);
    }

    // ------------------------------------------------------ gap protection

    function test_gapClosing_bothPaySurcharge() public {
        feed.set(HYPE, PX * 103 / 100); // Hyperliquid 3% above the pool: buying HYPE closes the gap
        uint256 snap = vm.snapshotState();
        (uint256 outAgent, Fee memory fa) = _agentSwap(acct, false, 1_000e6);
        vm.revertToState(snap);
        (uint256 outPlain, Fee memory fp) = _plainSwap(false, 1_000e6);

        assertTrue(fa.agent);
        assertFalse(fp.agent);
        assertGe(fa.gap, 299);
        uint24 want = uint24(3000 + (uint256(fa.gap) - 30) * 50);
        assertEq(fa.fee, want, "agent pays base + capture");
        assertEq(fp.fee, want, "plain pays the same");
        assertEq(outAgent, outPlain, "no discount on a gap-closing trade");
        console.log("gap bps", uint256(fa.gap));
        console.log("closing fee pips (both)", fa.fee);
    }

    function test_gapOpening_agentKeepsDiscount() public {
        feed.set(HYPE, PX * 103 / 100); // selling HYPE widens the gap: not arbitrage
        (, Fee memory fa) = _agentSwap(acct, true, 10 ether);
        assertTrue(fa.agent);
        assertEq(fa.fee, 1500);
        (, Fee memory fp) = _plainSwap(true, 10 ether);
        assertEq(fp.fee, 3000);
    }

    function test_gapWithinAgentFee_keepsDiscount() public {
        feed.set(HYPE, PX * 10_010 / 10_000); // 10 bps: closing it at 15 bps is not profitable
        (, Fee memory fa) = _agentSwap(acct, false, 1_000e6);
        assertEq(fa.gap, 10);
        assertEq(fa.fee, 1500);
    }

    function test_gapAboveAgentFee_noDiscount() public {
        feed.set(HYPE, PX * 10_025 / 10_000); // 25 bps: above the 15 bp lane fee, below the 30 bp base
        (, Fee memory fa) = _agentSwap(acct, false, 1_000e6);
        assertTrue(fa.agent);
        assertEq(fa.gap, 25);
        assertEq(fa.fee, 3000, "closing trade pays the full base fee, no surcharge yet");
    }

    function test_surcharge_cappedAtMaxFee() public {
        AgentLaneHook.Config memory c = _cfg();
        c.maxFee = 10_000;
        hook.setConfig(key, c); // lowers only: applies at once
        feed.set(HYPE, PX * 105 / 100);
        (, Fee memory f) = _plainSwap(false, 1_000e6);
        assertEq(f.fee, 10_000);
    }

    function test_cut_onlyOnSurcharge() public {
        uint256 cid0 = key.currency0.toId();
        uint256 cid1 = key.currency1.toId();
        _plainSwap(true, 10 ether);
        _agentSwap(acct, true, 10 ether);
        assertEq(manager.balanceOf(treasury, cid0) + manager.balanceOf(treasury, cid1), 0, "no cut on base fees");

        feed.set(HYPE, PX * 103 / 100);
        (uint256 out, Fee memory f) = _plainSwap(false, 1_000e6);
        // exact-in buy of HYPE: unspecified side = HYPE (currency0)
        uint256 cutPips = (uint256(f.fee) - 3000) * 2000 / 10_000;
        uint256 got = manager.balanceOf(treasury, cid0);
        assertGt(got, 0);
        assertApproxEqAbs(got, (out + got) * cutPips / 1e6, 1);
    }

    // -------------------------------------------------------------- guard

    function _guardOn(uint16 bps) internal {
        AgentLaneHook.Config memory c = _cfg();
        c.guardBps = bps;
        hook.setConfig(key, c);
        assertEq(hook.pendingConfigAt(id), block.timestamp + 1 days, "turning the guard on waits");
        vm.warp(block.timestamp + 1 days);
        hook.applyConfig(key);
        feed.set(HYPE, PX);
    }

    function test_guardOff_bigSwapPasses() public {
        _plainSwapRaw(true, 3_000 ether); // ~5% move, allowed by default
    }

    function test_guardOn_blocksPushBeyond_allowsReturn() public {
        _guardOn(100);
        _plainSwapRaw(true, 100 ether); // small: fine
        _plainSwapExpectGuard(true, 3_000 ether);

        // oracle jumps 3%: the pool is now beyond the guard; trading it back is always allowed
        feed.set(HYPE, PX * 103 / 100);
        _plainSwapRaw(false, 10_000e6);
        // pushing it further away is not
        _plainSwapExpectGuard(true, 10 ether);
    }

    function test_guardOn_blocksOvershoot() public {
        _guardOn(100);
        feed.set(HYPE, PX * 102 / 100); // pool 2% under the oracle
        // a buy so large it overshoots >1% above the oracle
        _plainSwapExpectGuard(false, 1_000_000e6);
    }

    function test_guard_appliesToAgentsToo() public {
        _guardOn(100);
        // the account's own caps allow this trade (control: it passes with the guard off) ...
        uint256 snap = vm.snapshotState();
        AgentLaneHook.Config memory c = _cfg();
        hook.setConfig(key, c); // loosening applies at once
        vm.prank(agent);
        acct.swap(key, true, 1_500 ether, 0, block.timestamp);
        vm.revertToState(snap);
        // ... but the guard stops the ~2.4% push
        vm.prank(agent);
        try acct.swap(key, true, 1_500 ether, 0, block.timestamp) {
            revert("expected OracleGuard");
        } catch (bytes memory err) {
            _assertGuard(err);
        }
    }

    // -------------------------------------------------------- stale oracle

    function test_staleOracle_baseFeeForAll_noGuard() public {
        _guardOn(100);
        vm.warp(block.timestamp + 31);
        assertEq(feed.oraclePx(HYPE), 0);
        (uint24 fa, bool isA,) = hook.quoteFee(key, address(acct), true);
        assertEq(fa, 3000, "no discount without a price");
        assertFalse(isA);
        (, Fee memory f) = _plainSwap(true, 3_000 ether); // the guard is off with no price
        assertEq(f.fee, 3000);
        // the account itself refuses priced trades on a stale oracle (its own rule)
        vm.prank(agent);
        vm.expectRevert(MandateAccount.OracleStale.selector);
        acct.swap(key, true, 1 ether, 0, block.timestamp);
    }

    // ------------------------------------------------------------- bounds

    function test_bounds_config() public {
        AgentLaneHook.Config memory c;
        PoolKey memory k2 = PoolKey(key.currency0, key.currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 10, IHooks(address(hook)));

        c = _cfg(); c.agentFee = 3001;
        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setConfig(k2, c);
        c = _cfg(); c.baseFee = 10_001; c.agentFee = 0; c.maxFee = 20_000;
        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setConfig(k2, c);
        c = _cfg(); c.maxFee = 100_001;
        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setConfig(k2, c);
        c = _cfg(); c.maxFee = 2999;
        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setConfig(k2, c);
        c = _cfg(); c.captureBps = 9001;
        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setConfig(k2, c);
        c = _cfg(); c.calmBps = 501;
        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setConfig(k2, c);
        c = _cfg(); c.guardBps = 49;
        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setConfig(k2, c);
        c = _cfg(); c.guardBps = 5001;
        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setConfig(k2, c);
        c = _cfg(); c.dec1 = 18; // USDC has 6
        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setConfig(k2, c);

        vm.prank(stranger);
        vm.expectRevert(AgentLaneHook.NotOwner.selector);
        hook.setConfig(k2, _cfg());

        vm.expectRevert(AgentLaneHook.BadConfig.selector);
        hook.setTreasury(treasury, 2001);
        vm.prank(stranger);
        vm.expectRevert(AgentLaneHook.NotOwner.selector);
        hook.setTreasury(stranger, 2000);
        vm.prank(stranger);
        vm.expectRevert(AgentLaneHook.NotOwner.selector);
        hook.setOwner(stranger);
    }

    function test_bounds_constructorCut() public {
        address a = address(FLAGS | (uint160(3) << 20));
        vm.expectRevert();
        deployCodeTo(
            "AgentLaneHook.sol:AgentLaneHook",
            abi.encode(manager, IMandateRegistry(address(factory)), ILaneOracle(address(feed)), address(this), treasury, uint16(2001)),
            a
        );
    }

    function test_livePool_timelock() public {
        AgentLaneHook.Config memory c = _cfg();

        // lowering applies at once
        c.agentFee = 1000;
        hook.setConfig(key, c);
        assertEq(hook.configs(id).agentFee, 1000);
        assertEq(hook.pendingConfigAt(id), 0);

        // raising waits a day, anyone applies it after
        c.agentFee = 2000;
        hook.setConfig(key, c);
        assertEq(hook.configs(id).agentFee, 1000);
        vm.expectRevert(AgentLaneHook.TooEarly.selector);
        hook.applyConfig(key);
        vm.warp(block.timestamp + 1 days);
        vm.prank(stranger);
        hook.applyConfig(key);
        assertEq(hook.configs(id).agentFee, 2000);

        // cancel
        c.baseFee = 5000;
        hook.setConfig(key, c);
        hook.cancelConfig(key);
        vm.expectRevert(AgentLaneHook.NothingScheduled.selector);
        hook.applyConfig(key);

        // the asset, side and decimals never change on a live pool
        c = _cfg();
        c.asset = 1;
        vm.expectRevert(AgentLaneHook.PoolIsLive.selector);
        hook.setConfig(key, c);
    }

    function test_init_needsDynamicFeeAndConfig() public {
        PoolKey memory fixedFee = PoolKey(key.currency0, key.currency1, 3000, 60, IHooks(address(hook)));
        vm.expectRevert();
        manager.initialize(fixedFee, _sqrt(65e6, 1e18));
        PoolKey memory unconfigured = PoolKey(key.currency0, key.currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 10, IHooks(address(hook)));
        vm.expectRevert();
        manager.initialize(unconfigured, _sqrt(65e6, 1e18));
    }

    // --------------------------------------------------------------- fuzz

    /// The fee is always inside [agentFee, maxFee]; a gap-closing trade pays the same whoever sends it;
    /// without a price nobody gets a discount.
    function testFuzz_feeRule(int256 gap, bool sellsBase, uint24 agentFee, uint16 capture, uint16 calm) public view {
        gap = bound(gap, -5000, 5000);
        AgentLaneHook.Config memory c = _cfg();
        c.agentFee = uint24(bound(agentFee, 0, 3000));
        c.captureBps = uint16(bound(capture, 0, 9000));
        c.calmBps = uint16(bound(calm, 0, 500));
        uint24 fa = hook.feeFor(c, true, true, gap, sellsBase);
        uint24 fp = hook.feeFor(c, false, true, gap, sellsBase);
        assertGe(fa, c.agentFee);
        assertLe(fa, c.maxFee);
        assertLe(fa, fp);
        uint256 g = gap < 0 ? uint256(-gap) : uint256(gap);
        bool closing = (gap > 0 && !sellsBase) || (gap < 0 && sellsBase);
        // the lane never closes a gap wider than its own fee at less than the base fee
        if (closing && g * 100 > c.agentFee) {
            assertEq(fa, fp);
            assertGe(fa, c.baseFee);
        }
        if (fa < c.baseFee) assertGe(uint256(fa), closing ? g * 100 : 0);
        assertEq(hook.feeFor(c, true, false, gap, sellsBase), c.baseFee);
    }

    // ---------------------------------------------------------------- gas

    function test_gas() public {
        uint256 snap = vm.snapshotState();
        vm.prank(agent);
        uint256 g = gasleft();
        acct.swap(key, true, 1 ether, 0, block.timestamp);
        console.log("gas, agent account swap via lane hook", g - gasleft());
        vm.revertToState(snap);
        g = gasleft();
        _plainSwapRaw(true, 1 ether);
        console.log("gas, plain router swap via lane hook ", g - gasleft());

        // the same swap in a hookless 0.30% pool with the same liquidity, for the hook's overhead
        PoolKey memory k0 = PoolKey(key.currency0, key.currency1, 3000, 60, IHooks(address(0)));
        manager.initialize(k0, _sqrt(65e6, 1e18));
        modifyLiquidityRouter.modifyLiquidity{value: 200_000 ether}(k0, ModifyLiquidityParams(-887220, 887220, 1e18, 0), "");
        key = k0;
        g = gasleft();
        _plainSwapRaw(true, 1 ether);
        console.log("gas, plain router swap, hookless pool", g - gasleft());
    }
}
