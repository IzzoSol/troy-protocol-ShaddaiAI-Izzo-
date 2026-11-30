// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";

import {PoseidonHook} from "../src/PoseidonHook.sol";
import {PoseidonFeed} from "../src/PoseidonFeed.sol";
import {ICoreRead} from "../src/interfaces/IElysiumCore.sol";

/// @notice A tokenized-stock pool priced off Hyperliquid's 24/7 stock perp (Omnia's case).
///         NVDA = HIP-3 market xyz:NVDA, asset id 110002 (100000 + 10000*dex 1 + index 2).
///         The price reaches the hook through PoseidonFeed, pushed by poseidon_pusher.py
///         (--asset xyz:NVDA=110002), so nothing here waits for Elysium's read precompile.
///
///         Scenario: Wall Street closes Friday at $148 and both pools sit at $148. Over the weekend
///         the NVDA perp on Hyperliquid falls to $141. A bot sells NVDA tokens into each pool at the
///         stale $148. The plain 0.30% pool pays the bot the whole gap out of its LPs; the Poseidon
///         pool charges the closing trade for the gap and keeps it for its LPs.
contract PoseidonStockTest is Test, Deployers {
    using CurrencyLibrary for Currency;
    using StateLibrary for IPoolManager;

    uint32 constant NVDA = 110002;
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 11) | (1 << 7) | (1 << 6) | (1 << 2));
    uint160 constant SQRT_148 = 963852196572290146958030405632; // $148 per NVDA, both 18 decimals
    address treasury = address(0x7EA5);
    address pusher = address(0xF00D);

    PoseidonFeed feed;
    PoseidonHook hook;
    PoolKey stockPool;   // Poseidon, dynamic fee
    PoolKey plainPool;   // hookless, static 0.30%

    function _cfg() internal pure returns (PoseidonHook.Config memory c) {
        c = PoseidonHook.Config({
            asset: NVDA, baseIs0: true, dec0: 18, dec1: 18,
            baseFee: 3000, maxFee: 100_000, calmBps: 20, slope: 100,
            depthBps: 50, imbalanceBps: 100, sampleSecs: 60, captureBps: 5000,
            openBps: 5000, source: PoseidonHook.PriceSource.Mark // the perp trades all weekend
        });
    }

    function setUp() public {
        deployFreshManagerAndRouters();
        (currency0, currency1) = deployMintAndApprove2Currencies(); // currency0 = NVDA token, currency1 = USD
        feed = new PoseidonFeed(address(this), pusher);
        vm.prank(pusher);
        feed.push(NVDA, 148e8, 148e8, 4000e8, 4000e8); // Friday close, live-sized book (dry run 11-29: ~4.2k / 3.3k NVDA)

        address a = address(FLAGS | uint160(0x570C << 16));
        deployCodeTo("PoseidonHook.sol:PoseidonHook", abi.encode(manager, ICoreRead(address(feed)), address(this), treasury, uint16(2000)), a);
        hook = PoseidonHook(a);

        stockPool = PoolKey(currency0, currency1, LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(a));
        hook.setConfig(stockPool, _cfg());
        plainPool = PoolKey(currency0, currency1, 3000, 60, IHooks(address(0)));
        for (uint256 i; i < 2; i++) {
            PoolKey memory k = i == 0 ? stockPool : plainPool;
            manager.initialize(k, SQRT_148);
            modifyLiquidityRouter.modifyLiquidity(k, ModifyLiquidityParams(43980, 55980, 1000e18, 0), "");
        }
    }

    function _sell(PoolKey memory k, uint256 nvda) internal returns (uint256 usdOut) {
        uint256 b = currency1.balanceOfSelf();
        swapRouter.swap(k, SwapParams({zeroForOne: true, amountSpecified: -int256(nvda), sqrtPriceLimitX96: MIN_PRICE_LIMIT}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
        usdOut = currency1.balanceOfSelf() - b;
    }

    function _weekendDrop() internal {
        vm.warp(block.timestamp + 20);
        vm.prank(pusher);
        feed.push(NVDA, 141e8, 141e8, 4000e8, 4000e8); // perp -4.7% while the stock market is shut
    }

    /// The bot sells at the stale price. Poseidon keeps most of the gap for its LPs.
    function test_weekendGap_lpsKeepTheGap() public {
        _weekendDrop();
        (uint24 sellFee, int256 gap,) = hook.quoteFee(stockPool, true);
        console.log("gap vs HL NVDA mark (bps):", uint256(gap < 0 ? -gap : gap));
        console.log("Poseidon fee on the sell (pips):", sellFee);
        assertGt(sellFee, 3000, "the drain side pays more than the base fee");

        uint256 nvda = 2e18;
        uint256 outPlain = _sell(plainPool, nvda);
        uint256 outStock = _sell(stockPool, nvda);
        uint256 fair = nvda * 141;
        console.log("USD at HL price          :", fair / 1e18);
        console.log("bot gets, plain 0.30% pool:", outPlain / 1e15, "(1e-3 USD)");
        console.log("bot gets, Poseidon pool   :", outStock / 1e15, "(1e-3 USD)");
        assertGt(outPlain, fair, "plain pool: the bot is paid above the real price, LPs lose the gap");
        assertLt(outStock, outPlain, "Poseidon pays the bot less");
        uint256 saved = outPlain - outStock;
        console.log("kept for LPs + Troy (1e-3 USD):", saved / 1e15);
        assertGt(saved * 100, (outPlain - fair) * 40, "at least 40% of the bot's edge stays in the pool");
    }

    /// Quiet market: the stock pool costs traders the same as a normal pool.
    function test_calm_baseFeeOnly() public {
        (uint24 buy,,) = hook.quoteFee(stockPool, false);
        (uint24 sell,,) = hook.quoteFee(stockPool, true);
        assertEq(buy, 3000);
        assertEq(sell, 3000);
    }

    /// Pusher dies over the weekend: the feed goes stale and the pool falls back to the base fee.
    /// A dead feed can never trap traders behind a high fee.
    function test_deadPusher_fallsBackToBaseFee() public {
        _weekendDrop();
        vm.warp(block.timestamp + 31); // past maxAge (30 s)
        (uint24 sell,,) = hook.quoteFee(stockPool, true);
        assertEq(sell, 3000);
    }

    /// A bad or hacked pusher cannot fake a crash in one push: moves are clamped to 5% per push.
    function test_pusherCannotFakeACrash() public {
        vm.warp(block.timestamp + 20);
        vm.prank(pusher);
        feed.push(NVDA, 74e8, 74e8, 4000e8, 4000e8); // "NVDA -50%"
        assertEq(feed.markPx(NVDA), 148e8 * 95 / 100, "clamped to -5%");
    }
}
