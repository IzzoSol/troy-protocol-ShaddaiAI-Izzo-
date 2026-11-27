// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {PoseidonHook} from "../src/PoseidonHook.sol";
import {MockElysiumCore} from "../src/mocks/MockElysiumCore.sol";
import {ICoreRead} from "../src/interfaces/IElysiumCore.sol";

contract EmptyReader {
    fallback() external {}
}

/// base = currency0 (HYPE, Hyperliquid asset), quote = currency1 (USD); pool starts at $1 = mark.
contract PoseidonHookTest is Test, Deployers {
    using CurrencyLibrary for Currency;

    function _claims(Currency c) internal view returns (uint256) {
        return manager.balanceOf(treasury, c.toId());
    }

    MockElysiumCore core;
    PoseidonHook hook;
    uint32 constant HYPE = 159;
    // beforeInitialize(13) | beforeAddLiquidity(11) | beforeSwap(7) | afterSwap(6) | afterSwapReturnDelta(2)
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 11) | (1 << 7) | (1 << 6) | (1 << 2));
    address treasury = address(0x7EA5);

    function _cfg() internal pure returns (PoseidonHook.Config memory c) {
        c = PoseidonHook.Config({
            asset: HYPE, baseIs0: true, dec0: 18, dec1: 18,
            baseFee: 3000, maxFee: 100_000, calmBps: 20, slope: 100,
            depthBps: 50, imbalanceBps: 100, sampleSecs: 60, captureBps: 5000,
            openBps: 0, source: PoseidonHook.PriceSource.Mark
        });
    }

    function setUp() public {
        deployFreshManagerAndRouters();
        (currency0, currency1) = deployMintAndApprove2Currencies();
        core = new MockElysiumCore();
        core.setMark(HYPE, 1e8);
        core.setDepth(HYPE, 500e8, 500e8);
        address a = address(FLAGS | uint160(0x5707 << 16));
        deployCodeTo("PoseidonHook.sol:PoseidonHook", abi.encode(manager, ICoreRead(address(core)), address(this), treasury, uint16(2000)), a);
        hook = PoseidonHook(a);
        key = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(a));
        hook.setConfig(key, _cfg());
        manager.initialize(key, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(key, ModifyLiquidityParams(-6000, 6000, 1000e18, 0), "");
    }

    function _swap(bool zeroForOne, int256 amount) internal returns (uint24 fee) {
        vm.recordLogs();
        swapRouter.swap(
            key,
            SwapParams({zeroForOne: zeroForOne, amountSpecified: amount, sqrtPriceLimitX96: zeroForOne ? MIN_PRICE_LIMIT : MAX_PRICE_LIMIT}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("PoseidonFee(bytes32,int256,int256,uint24)");
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == sig) {
                (,, uint24 f) = abi.decode(logs[i].data, (int256, int256, uint24));
                return f;
            }
        }
        revert("no PoseidonFee event");
    }

    // ------------------------------------------------------------------ calm

    function test_calm_bothSidesPayBase() public view {
        (uint24 sell, int256 g, int256 s) = hook.quoteFee(key, true);
        (uint24 buy,,) = hook.quoteFee(key, false);
        assertEq(sell, 3000);
        assertEq(buy, 3000);
        assertEq(g, 0);
        assertEq(s, 0);
    }

    function test_poolPrice_matchesMarkAtStart() public view {
        assertApproxEqAbs(hook.poolPx(key.toId(), _cfg()), 1e8, 1);
    }

    // ------------------------------------------------------ arbitrage capture

    function test_arb_hyperliquidBelowPool_sellerPaysHalfTheExcess() public {
        core.setMark(HYPE, 0.98e8); // Hyperliquid 2% below the pool: selling here is the arb
        (uint24 sell, int256 g,) = hook.quoteFee(key, true);
        (uint24 buy,,) = hook.quoteFee(key, false);
        assertEq(g, -200);
        assertEq(sell, 3000 + 8500, "base + 50% of (200 - 30) bp = 1.15%");
        assertEq(buy, 3000, "the other side pays base");
    }

    function test_arb_hyperliquidAbovePool_buyerPays() public {
        core.setMark(HYPE, 1.015e8);
        (uint24 buy, int256 g,) = hook.quoteFee(key, false);
        (uint24 sell,,) = hook.quoteFee(key, true);
        assertEq(g, 150);
        assertEq(buy, 3000 + 6000);
        assertEq(sell, 3000);
    }

    function test_arb_stillProfitableSoPoolRePrices() public {
        core.setMark(HYPE, 0.98e8);
        (uint24 sell,,) = hook.quoteFee(key, true);
        // fee 1.15% on a 2% gap: the arbitrageur nets ~0.85%, so it still trades
        assertLt(uint256(sell), 20_000);
    }

    function test_arb_gapBelowBaseFeeChargesNothingExtra() public {
        core.setMark(HYPE, 0.9975e8); // -25 bp: no arb exists at a 30 bp base fee
        (uint24 sell,,) = hook.quoteFee(key, true);
        assertEq(sell, 3000);
    }

    function test_arb_bigGapHitsCap() public {
        core.setMark(HYPE, 0.75e8);
        (uint24 sell,,) = hook.quoteFee(key, true);
        assertEq(sell, 100_000);
    }

    function test_arb_tinyGapInsideCalmIgnored() public {
        core.setMark(HYPE, 0.999e8); // -10 bp
        (uint24 sell,,) = hook.quoteFee(key, true);
        assertEq(sell, 3000);
    }

    function test_arb_swapReallyPaysLPsMore() public {
        uint256 b0 = currency1.balanceOfSelf();
        _swap(true, -10e18);
        uint256 calmOut = currency1.balanceOfSelf() - b0;
        _swap(false, -int256(calmOut)); // undo, roughly
        core.setMark(HYPE, 0.98e8);
        b0 = currency1.balanceOfSelf();
        uint24 fee = _swap(true, -10e18);
        uint256 arbOut = currency1.balanceOfSelf() - b0;
        assertApproxEqAbs(fee, 11_500, 200, "~1.15% after the undo swap left a ~1.98% gap");
        assertLt(arbOut, calmOut * 995 / 1000, "the arbitrageur leaves ~0.85% more in the pool");
    }

    // ---------------------------------------------------------------- storm

    function test_storm_sellersStacked() public {
        core.setDepth(HYPE, 100e8, 900e8); // storm -80
        (uint24 sell,, int256 s) = hook.quoteFee(key, true);
        (uint24 buy,,) = hook.quoteFee(key, false);
        assertEq(s, -80);
        assertEq(sell, 3000 + (80 - 20) * 100);
        assertEq(buy, 3000);
    }

    function test_storm_squeezeBuyersPay() public {
        core.setDepth(HYPE, 900e8, 100e8);
        (uint24 buy,,) = hook.quoteFee(key, false);
        (uint24 sell,,) = hook.quoteFee(key, true);
        assertEq(buy, 9000);
        assertEq(sell, 3000);
    }

    function test_arbAndStormStack_sameSide() public {
        core.setMark(HYPE, 0.99e8);      // gap -100 -> +3,500 pips for sellers
        core.setDepth(HYPE, 100e8, 900e8); // storm -80 -> +6,000 pips for sellers
        (uint24 sell,,) = hook.quoteFee(key, true);
        assertEq(sell, 3000 + 6000, "the larger part wins, not the sum");
    }

    function test_arbAndStorm_oppositeSides() public {
        core.setMark(HYPE, 0.99e8);        // sellers close the gap
        core.setDepth(HYPE, 900e8, 100e8); // but buyers are in a squeeze
        (uint24 sell,,) = hook.quoteFee(key, true);
        (uint24 buy,,) = hook.quoteFee(key, false);
        assertEq(sell, 3000 + 3500);
        assertEq(buy, 3000 + 6000);
    }

    function test_speed_moveStillInTheGapIsNotChargedTwice() public {
        _swap(true, -1e15); // sample at $1
        vm.warp(block.timestamp + 61);
        core.setMark(HYPE, 1.02e8); // +2% fast, the pool has not followed
        (uint24 buy, int256 g, int256 s) = hook.quoteFee(key, false);
        assertApproxEqAbs(g, 200, 1);
        assertApproxEqAbs(s, 0, 1, "speed already priced as the gap");
        assertLt(uint256(buy), 20_000, "fee stays below the gap, so the arb can still re-price");
    }

    function test_speed_countsWhenThePoolAlreadyFollowed() public {
        _swap(true, -1e15); // sample at $1
        vm.warp(block.timestamp + 61);
        core.setMark(HYPE, 0.995e8);
        _swap(true, -4e18); // sellers already pushed the pool down to about the mark
        (, int256 g, int256 s) = hook.quoteFee(key, true);
        assertLt(g < 0 ? -g : g, 40, "pool roughly at the mark");
        assertLt(s, -30, "the move is no longer in the gap, so it counts as storm");
    }

    function test_speed_dustSwapCannotEraseIt() public {
        _swap(true, -1e15);
        vm.warp(block.timestamp + 61);
        core.setMark(HYPE, 0.995e8);
        (uint24 before,,) = hook.quoteFee(key, true);
        _swap(false, -1); // 1-wei buy rolls the sample...
        (uint24 afterDust,,) = hook.quoteFee(key, true);
        assertEq(afterDust, before, "...but speed still measured against the old sample");
    }

    function test_speed_oldSampleIgnored() public {
        _swap(true, -1e15);
        vm.warp(block.timestamp + 1000);
        core.setMark(HYPE, 0.995e8);
        (,, int256 s) = hook.quoteFee(key, true);
        assertEq(s, 0);
    }

    // ------------------------------------------------------------- protocol cut

    function test_calm_noProtocolCut() public {
        _swap(true, -1e18);
        assertEq(_claims(currency1), 0);
        assertEq(_claims(currency0), 0);
    }

    function test_arb_cutIsShareOfSurchargeOnly() public {
        core.setMark(HYPE, 0.98e8); // fee 11,500: surcharge 8,500, cut 20% = 1,700 pips
        uint256 b0 = currency1.balanceOfSelf();
        _swap(true, -10e18);
        uint256 got = currency1.balanceOfSelf() - b0;
        uint256 cut = _claims(currency1);
        assertApproxEqRel(cut, (got + cut) * 1700 / 1e6, 0.003e18);
    }

    function test_exactOut_cutTakenFromInput() public {
        core.setMark(HYPE, 0.98e8);
        _swap(true, 1e18);
        assertGt(_claims(currency0), 0);
        assertEq(_claims(currency1), 0);
    }

    function test_cut_swapperPaysAboutTheSameTotal() public {
        core.setMark(HYPE, 0.98e8);
        uint256 snap = vm.snapshotState();
        uint256 b0 = currency1.balanceOfSelf();
        _swap(true, -10e18);
        uint256 withCut = currency1.balanceOfSelf() - b0;
        vm.revertToState(snap);
        hook.setTreasury(treasury, 0);
        b0 = currency1.balanceOfSelf();
        _swap(true, -10e18);
        uint256 noCut = currency1.balanceOfSelf() - b0;
        assertApproxEqRel(withCut, noCut, 0.001e18);
    }

    function test_cutCappedAtHalf() public {
        vm.expectRevert(PoseidonHook.BadConfig.selector);
        hook.setTreasury(treasury, 5001);
    }

    // --------------------------------------------------- permissionless pools

    function _listTokens() internal {
        hook.setToken(Currency.unwrap(currency0), PoseidonHook.TokenInfo({asset: HYPE, dec: 18, listed: true, usd: false}));
        hook.setToken(Currency.unwrap(currency1), PoseidonHook.TokenInfo({asset: 0, dec: 18, listed: true, usd: true}));
        hook.setTemplate(_cfg());
    }

    function test_anyoneCanCreatePool_forListedAssetVsUsd() public {
        _listTokens();
        PoolKey memory k = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 10, IHooks(address(hook)));
        vm.prank(address(0xBEEF)); // a stranger
        manager.initialize(k, SQRT_PRICE_1_1);
        PoseidonHook.Config memory got = hook.configs(k.toId());
        assertEq(got.asset, HYPE);
        assertTrue(got.baseIs0);
        assertEq(got.captureBps, 5000);
    }

    function test_permissionless_rejectsUnlisted() public {
        _listTokens();
        MockERC20 x = new MockERC20("X", "X", 18);
        (Currency a, Currency b) = address(x) < Currency.unwrap(currency1)
            ? (Currency.wrap(address(x)), currency1) : (currency1, Currency.wrap(address(x)));
        PoolKey memory k = PoolKey(a, b, LPFeeLibrary.DYNAMIC_FEE_FLAG, 10, IHooks(address(hook)));
        vm.expectRevert();
        manager.initialize(k, SQRT_PRICE_1_1);
    }

    function test_permissionless_rejectsWithoutTemplate() public {
        hook.setToken(Currency.unwrap(currency0), PoseidonHook.TokenInfo({asset: HYPE, dec: 18, listed: true, usd: false}));
        hook.setToken(Currency.unwrap(currency1), PoseidonHook.TokenInfo({asset: 0, dec: 18, listed: true, usd: true}));
        PoolKey memory k = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 10, IHooks(address(hook)));
        vm.expectRevert();
        manager.initialize(k, SQRT_PRICE_1_1);
    }

    function test_onlyOwnerListsTokens() public {
        vm.prank(address(0xBEEF));
        vm.expectRevert(PoseidonHook.NotOwner.selector);
        hook.setToken(address(1), PoseidonHook.TokenInfo({asset: 1, dec: 18, listed: true, usd: false}));
    }

    // ---------------------------------------------------------- read failures

    function _hookWith(address reader, uint160 salt) internal returns (PoolKey memory k) {
        address a = address(FLAGS | uint160(salt << 16));
        deployCodeTo("PoseidonHook.sol:PoseidonHook", abi.encode(manager, ICoreRead(reader), address(this), treasury, uint16(2000)), a);
        k = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(a));
        PoseidonHook(a).setConfig(k, _cfg());
        manager.initialize(k, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity(k, ModifyLiquidityParams(-6000, 6000, 100e18, 0), "");
    }

    function _swapOn(PoolKey memory k) internal {
        swapRouter.swap(k, SwapParams(true, -1e15, MIN_PRICE_LIMIT), PoolSwapTest.TestSettings(false, false), "");
    }

    function test_readsDown_baseFee_swapStillWorks() public {
        core.setMark(HYPE, 0.98e8);
        core.breakReads(true);
        assertEq(_swap(true, -1e18), 3000);
    }

    function test_readTargetWithNoCode_swapWorks() public {
        _swapOn(_hookWith(address(0xDEAD), 0x1111));
    }

    function test_readTargetReturnsEmpty_swapWorks() public {
        _swapOn(_hookWith(address(new EmptyReader()), 0x2222));
    }

    function test_extremePrice_baseIs1_swapStillWorks() public {
        address a = address(FLAGS | uint160(0x3333 << 16));
        deployCodeTo("PoseidonHook.sol:PoseidonHook", abi.encode(manager, ICoreRead(address(core)), address(this), treasury, uint16(2000)), a);
        PoolKey memory k = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(a));
        PoseidonHook.Config memory c = _cfg();
        c.baseIs0 = false;
        PoseidonHook(a).setConfig(k, c);
        manager.initialize(k, TickMath.getSqrtPriceAtTick(480_000));
        modifyLiquidityRouter.modifyLiquidity(k, ModifyLiquidityParams(479_940, 480_060, 1e18, 0), "");
        swapRouter.swap(k, SwapParams(true, -1e6, MIN_PRICE_LIMIT), PoolSwapTest.TestSettings(false, false), "");
        PoseidonHook(a).quoteFee(k, true);
    }

    // ------------------------------------------------------------- setup rules

    function test_rejectsStaticFeePool() public {
        PoolKey memory k = PoolKey(currency0, currency1, 3000, 60, IHooks(address(hook)));
        hook.setConfig(k, _cfg());
        vm.expectRevert();
        manager.initialize(k, SQRT_PRICE_1_1);
    }

    function test_rejectsUnconfiguredPool() public {
        PoolKey memory k = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 120, IHooks(address(hook)));
        vm.expectRevert();
        manager.initialize(k, SQRT_PRICE_1_1);
    }

    function test_onlyOwnerConfigures() public {
        vm.prank(address(0xBEEF));
        vm.expectRevert(PoseidonHook.NotOwner.selector);
        hook.setConfig(key, _cfg());
    }

    function test_badConfigs() public {
        PoseidonHook.Config memory c = _cfg();
        c.maxFee = 1_000_000;
        vm.expectRevert(PoseidonHook.BadConfig.selector);
        hook.setConfig(key, c);
        c = _cfg();
        c.captureBps = 9100; // capture is capped at 90%
        vm.expectRevert(PoseidonHook.BadConfig.selector);
        hook.setConfig(key, c);
        c = _cfg();
        c.maxFee = 0; // "unset" must never be a valid config
        c.baseFee = 0;
        vm.expectRevert(PoseidonHook.BadConfig.selector);
        hook.setConfig(key, c);
    }
}
