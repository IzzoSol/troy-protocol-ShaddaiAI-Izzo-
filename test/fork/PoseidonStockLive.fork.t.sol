// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";

/// Deployed Poseidon v1 (verified on the Elysium explorer). Config layout of the deployed hook.
interface IPoseidonV1 {
    struct Config {
        uint32 asset; bool baseIs0; uint8 dec0; uint8 dec1; uint24 baseFee; uint24 maxFee; uint16 calmBps;
        uint16 slope; uint16 depthBps; uint16 imbalanceBps; uint32 sampleSecs; uint16 captureBps;
    }
    function setConfig(PoolKey calldata key, Config calldata cfg) external;
    function quoteFee(PoolKey calldata key, bool sellsBase) external view returns (uint24 fee, int256 gapBps, int256 stormBps);
    function owner() external view returns (address);
}

interface IPoseidonFeedV1 {
    function setPusher(address p, bool ok) external;
    function push(uint32 asset, uint64 mark, uint64 oracle, uint64 bidSz, uint64 askSz) external;
}

/// @notice Stock pools on a fork of Elysium mainnet, against the DEPLOYED Poseidon hook and feed,
///         with the real wNVDAx and USDC tokens and real Hyperliquid NVDA prices.
///         Two pools of the same size start at Friday's close: a plain 0.30% pool and a Poseidon
///         stock pool. Hyperliquid's 24/7 NVDA market (xyz:NVDA, asset 110002) has moved over the
///         weekend. A bot trades each pool up to the point where it stops paying, and we measure
///         what it takes out of each one.
/// forge test --match-contract PoseidonStockLive --fork-url https://rpc.elysium.kinetiq.xyz -vv
contract PoseidonStockLiveFork is Test {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    IPoseidonV1 constant HOOK = IPoseidonV1(0x37B62C41D5eC37F34050dcf66c75630b104120c4);
    IPoseidonFeedV1 constant FEED = IPoseidonFeedV1(0x289eCEa47D1342EF099c1E46a3501b74B488dB22);
    address constant WNVDAX = 0x11265018bF2d5a99fb71EFaE73aD670203C1dF44; // 18 dec, currency0
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;   // 6 dec, currency1
    uint32 constant NVDA = 110002;
    address constant PUSHER = address(0xF00D);
    int24 constant TS = 59; // a tick spacing no live wNVDAx/USDC pool uses

    // Hyperliquid xyz:NVDA, 1h closes read on 29 Nov 2026
    uint64 constant FRI_CLOSE = 150_11000000; // Fri 27 Nov 21:00 UTC, US close
    uint64 constant SUN_NOW = 151_82000000;   // Sun 29 Nov 20:00 UTC

    PoolSwapTest swapper;
    PoolModifyLiquidityTest liq;
    PoolKey stockPool;
    PoolKey plainPool;

    function _sqrt(uint64 px1e8) internal pure returns (uint160) {
        // currency1 (USDC, 6 dec) per currency0 (wNVDAx, 18 dec): px * 1e6 / 1e18, in Q192
        return uint160(Math.sqrt(uint256(px1e8) * (uint256(1) << 192) / 1e20));
    }

    function _cfg() internal pure returns (IPoseidonV1.Config memory) {
        return IPoseidonV1.Config({asset: NVDA, baseIs0: true, dec0: 18, dec1: 6, baseFee: 3000, maxFee: 100_000,
            calmBps: 20, slope: 100, depthBps: 50, imbalanceBps: 100, sampleSecs: 60, captureBps: 5000});
    }

    function _open(uint64 friday) internal {
        swapper = new PoolSwapTest(PM);
        liq = new PoolModifyLiquidityTest(PM);
        stockPool = PoolKey(Currency.wrap(WNVDAX), Currency.wrap(USDC), LPFeeLibrary.DYNAMIC_FEE_FLAG, TS, IHooks(address(HOOK)));
        plainPool = PoolKey(Currency.wrap(WNVDAX), Currency.wrap(USDC), 3000, TS, IHooks(address(0)));

        address owner = HOOK.owner();
        vm.startPrank(owner);
        HOOK.setConfig(stockPool, _cfg());
        FEED.setPusher(PUSHER, true);
        vm.stopPrank();

        deal(WNVDAX, address(this), 1_000e18);
        deal(USDC, address(this), 1_000_000e6);
        IERC20(WNVDAX).approve(address(liq), type(uint256).max);
        IERC20(USDC).approve(address(liq), type(uint256).max);
        IERC20(WNVDAX).approve(address(swapper), type(uint256).max);
        IERC20(USDC).approve(address(swapper), type(uint256).max);

        vm.prank(PUSHER);
        FEED.push(NVDA, friday, friday, 4000e8, 4000e8); // Friday: pool and Hyperliquid agree

        int24 lo = (TickMath.MIN_TICK / TS) * TS;
        int24 hi = (TickMath.MAX_TICK / TS) * TS;
        // ~ $10k of USDC + ~ $10k of wNVDAx in each pool, full range (the live wNVDAx/USDC pool holds ~ $9.4k)
        uint256 L = uint256(10_000e6) * (uint256(1) << 96) / _sqrt(friday);
        for (uint256 i; i < 2; i++) {
            PoolKey memory k = i == 0 ? stockPool : plainPool;
            PM.initialize(k, _sqrt(friday));
            liq.modifyLiquidity(k, ModifyLiquidityParams(lo, hi, int256(L), 0), "");
        }
    }

    function _weekend(uint64 hl) internal {
        vm.warp(block.timestamp + 20);
        vm.prank(PUSHER);
        FEED.push(NVDA, hl, hl, 4000e8, 4000e8);
    }

    /// Bot buys wNVDAx with USDC until buying one more costs more than Hyperliquid pays (price x (1+fee) = HL).
    /// Returns its profit in USDC (6 dec), valuing the wNVDAx it got at Hyperliquid's price.
    function _botBuys(PoolKey memory k, uint24 fee, uint64 hl) internal returns (int256 profit) {
        uint64 stop = uint64(uint256(hl) * 1e6 / (1e6 + fee));
        uint256 n0 = IERC20(WNVDAX).balanceOf(address(this));
        uint256 u0 = IERC20(USDC).balanceOf(address(this));
        swapper.swap(k, SwapParams({zeroForOne: false, amountSpecified: -int256(500_000e6), sqrtPriceLimitX96: _sqrt(stop)}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
        uint256 got = IERC20(WNVDAX).balanceOf(address(this)) - n0;
        uint256 paid = u0 - IERC20(USDC).balanceOf(address(this));
        profit = int256(got * hl / 1e20) - int256(paid); // wNVDAx (1e18) x price (1e8) -> USDC (1e6)
    }

    /// Bot sells wNVDAx for USDC until the next one pays less than Hyperliquid's price (price x (1-fee) = HL).
    function _botSells(PoolKey memory k, uint24 fee, uint64 hl) internal returns (int256 profit) {
        uint64 stop = uint64(uint256(hl) * 1e6 / (1e6 - fee));
        uint256 n0 = IERC20(WNVDAX).balanceOf(address(this));
        uint256 u0 = IERC20(USDC).balanceOf(address(this));
        swapper.swap(k, SwapParams({zeroForOne: true, amountSpecified: -int256(500e18), sqrtPriceLimitX96: _sqrt(stop)}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
        uint256 sold = n0 - IERC20(WNVDAX).balanceOf(address(this));
        uint256 got = IERC20(USDC).balanceOf(address(this)) - u0;
        profit = int256(got) - int256(sold * hl / 1e20);
    }

    function _usd(string memory label, int256 v6) internal pure {
        uint256 a = uint256(v6 < 0 ? -v6 : v6);
        console.log(string.concat("  ", label, v6 < 0 ? " -$" : " $", vm.toString(a / 1e6), ".", _two(a % 1e6)));
    }

    function _two(uint256 frac6) internal pure returns (string memory) {
        uint256 c = frac6 / 1e4;
        return c < 10 ? string.concat("0", vm.toString(c)) : vm.toString(c);
    }

    /// This weekend, for real: NVDA closed Friday at $150.11 and trades at $151.82 on Hyperliquid on Sunday.
    function test_thisWeekend_realPrices() public {
        _open(FRI_CLOSE);
        _weekend(SUN_NOW);
        (uint24 fee, int256 gap,) = HOOK.quoteFee(stockPool, false);
        console.log("This weekend: Friday close $150.11, Hyperliquid Sunday $151.82");
        console.log("  gap vs Hyperliquid (bps):", uint256(gap));
        console.log("  Poseidon fee on the buy (pips):", fee);
        int256 plain = _botBuys(plainPool, 3000, SUN_NOW);
        int256 stock = _botBuys(stockPool, fee, SUN_NOW);
        _usd("bot profit, plain 0.30% pool:", plain);
        _usd("bot profit, Poseidon stock pool:", stock);
        _usd("kept in the stock pool:", plain - stock);
        assertGt(plain, 0, "plain pool pays the bot");
        assertLt(stock, plain, "the stock pool pays the bot less");
    }

    /// Stress case from the docs: Friday $148, Hyperliquid falls to $141 (-4.7%) over the weekend.
    function test_weekendDrop_stress() public {
        _open(148_00000000);
        _weekend(141_00000000);
        (uint24 fee, int256 gap,) = HOOK.quoteFee(stockPool, true);
        console.log("Stress: Friday $148, Hyperliquid weekend $141 (-4.7%)");
        console.log("  gap vs Hyperliquid (bps, abs):", uint256(-gap));
        console.log("  Poseidon fee on the sell (pips):", fee);
        int256 plain = _botSells(plainPool, 3000, 141_00000000);
        int256 stock = _botSells(stockPool, fee, 141_00000000);
        _usd("bot profit, plain 0.30% pool:", plain);
        _usd("bot profit, Poseidon stock pool:", stock);
        _usd("kept in the stock pool:", plain - stock);
        assertGt(plain, 0, "plain pool pays the bot");
        assertLt(stock, plain, "the stock pool pays the bot less");
    }

    /// Quiet market: when Hyperliquid and the pool agree, the stock pool charges the plain 0.30%.
    function test_quiet_baseFee() public {
        _open(FRI_CLOSE);
        (uint24 buy,,) = HOOK.quoteFee(stockPool, false);
        (uint24 sell,,) = HOOK.quoteFee(stockPool, true);
        assertEq(buy, 3000);
        assertEq(sell, 3000);
    }
}
