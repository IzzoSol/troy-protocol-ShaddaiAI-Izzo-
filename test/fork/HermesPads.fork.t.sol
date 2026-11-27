// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IERC20Minimal} from "v4-core/src/interfaces/external/IERC20Minimal.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";

import {HermesHook} from "../../src/HermesHook.sol";

/// Hermes against REAL pad pools on a fork of Elysium mainnet (block 6,390,338, via rpc.elysium.kinetiq.xyz).
/// Run: forge test --match-path test/fork/HermesPads.fork.t.sol -vv   (needs network)
contract HermesPadsFork is Test {
    using StateLibrary for IPoolManager;
    using CurrencyLibrary for Currency;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant MONTRA = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    address constant ASCEND = 0xe0dEF4221b9840a610D4e7d55812a79A6431a8eC;
    address constant VOLTA = 0x3aB88DDc3CF2A012af88B60828edb4553697E5dC;
    address constant KNTQ = 0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0;
    address constant AVANGARDOI = 0xdfd85CC7e6DEfe73A034af24D32b1F88fB778eE0;
    address constant DIUM = 0xb98af6a1De2Fb55442121E1dd5B314e051919BFB;
    address constant BDY = 0x6c4910eAacE0f00D146e7d0F118275E8c292a9b4;

    HermesHook hermes;
    PoolSwapTest router;
    PoolModifyLiquidityTest lp;
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 7) | (1 << 6));

    function setUp() public {
        vm.createSelectFork("https://rpc.elysium.kinetiq.xyz", 6_390_338);
        address a = address(FLAGS | uint160(0x4E4E << 16));
        deployCodeTo("HermesHook.sol:HermesHook", abi.encode(PM, address(this), address(0x7EA5)), a);
        hermes = HermesHook(a);
        hermes.setMainHook(MONTRA, true);
        hermes.setMainHook(ASCEND, true);
        hermes.setMainHook(VOLTA, true);
        router = new PoolSwapTest(PM);
        lp = new PoolModifyLiquidityTest(PM);
        vm.deal(address(this), 1_000_000 ether);
    }

    receive() external payable {}

    function _fund(Currency c, uint256 amt) internal {
        if (c.isAddressZero()) return;
        deal(Currency.unwrap(c), address(this), amt);
        IERC20Minimal(Currency.unwrap(c)).approve(address(router), type(uint256).max);
        IERC20Minimal(Currency.unwrap(c)).approve(address(lp), type(uint256).max);
    }

    function _swap(PoolKey memory k, bool zeroForOne, int256 amt) internal returns (bool ok, string memory why) {
        uint256 v = (zeroForOne && k.currency0.isAddressZero()) || (!zeroForOne && k.currency1.isAddressZero()) ? uint256(-amt) : 0;
        try router.swap{value: v}(k, SwapParams(zeroForOne, amt, zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "") {
            return (true, "");
        } catch (bytes memory r) {
            return (false, string(abi.encodePacked("revert ", vm.toString(r))));
        }
    }

    function _run(string memory pad, PoolKey memory main, bool quoteIs0, uint256 quoteIn) internal {
        console.log("=====", pad);
        (,,, uint24 lpFee) = PM.getSlot0(main.toId());
        console.log("main liquidity", uint256(PM.getLiquidity(main.toId())), "lpFee", lpFee);
        Currency quote = quoteIs0 ? main.currency0 : main.currency1;
        Currency token = quoteIs0 ? main.currency1 : main.currency0;
        _fund(quote, 1e30);
        if (!token.isAddressZero()) {
            IERC20Minimal(Currency.unwrap(token)).approve(address(router), type(uint256).max);
            IERC20Minimal(Currency.unwrap(token)).approve(address(lp), type(uint256).max);
        }
        // 1. buy the token in the pad's own pool (proves the pad hook accepts a contract swap)
        (bool ok, string memory why) = _swap(main, quoteIs0, -int256(quoteIn * 4));
        console.log("buy token in pad pool:", ok ? "ok" : why);
        if (!ok) return;
        PoolKey memory sister = _open(main, quoteIs0, quoteIn);
        if (address(sister.hooks) == address(0)) return;
        _pumpThenTrade(main, sister, quoteIs0, quoteIn, quote);
        _dumpThenTrade(main, sister, quoteIs0, quote, token);
    }

    function _open(PoolKey memory main, bool quoteIs0, uint256 quoteIn) internal returns (PoolKey memory sister) {
        sister = PoolKey(main.currency0, main.currency1, 3000, 60, IHooks(address(hermes)));
        hermes.register(sister, main, quoteIs0);
        (uint160 sp, int24 tick,,) = PM.getSlot0(main.toId());
        PM.initialize(sister, sp);
        ModifyLiquidityParams memory mp = ModifyLiquidityParams(
            (tick / 60 - 100) * 60, (tick / 60 + 100) * 60, int256(uint256(PM.getLiquidity(main.toId())) / 20), 0);
        uint256 v = quoteIs0 && main.currency0.isAddressZero() ? quoteIn * 4 : 0;
        try lp.modifyLiquidity{value: v}(sister, mp, "") {
            console.log("sister liquidity added");
        } catch (bytes memory r) {
            console.log("add liquidity failed", vm.toString(r));
            sister.hooks = IHooks(address(0));
        }
    }

    function _pumpThenTrade(PoolKey memory main, PoolKey memory sister, bool quoteIs0, uint256 quoteIn, Currency quote) internal {
        (bool ok, string memory why) = _swap(main, quoteIs0, -int256(quoteIn));
        console.log("pump in pad pool:", ok ? "ok" : why);
        console.log("gap before, 1e-6:", _gap(main, sister));
        uint256 cap0 = hermes.totalCaptured(quote);
        (ok, why) = _swap(sister, !quoteIs0, -1e12);
        console.log("tiny sister trade:", ok ? "ok" : why);
        console.log("captured (quote wei):", hermes.totalCaptured(quote) - cap0);
        console.log("gap after, 1e-6:", _gap(main, sister));
        assertTrue(ok, "a sister swap must never revert");
    }

    function _dumpThenTrade(PoolKey memory main, PoolKey memory sister, bool quoteIs0, Currency quote, Currency token) internal {
        uint256 bal = token.isAddressZero() ? address(this).balance : IERC20Minimal(Currency.unwrap(token)).balanceOf(address(this));
        (bool ok, string memory why) = _swap(main, !quoteIs0, -int256(bal / 3));
        console.log("dump in pad pool:", ok ? "ok" : why);
        console.log("gap before, 1e-6:", _gap(main, sister));
        uint256 cap0 = hermes.totalCaptured(quote);
        (ok, why) = _swap(sister, quoteIs0, -1e12);
        console.log("tiny sister trade:", ok ? "ok" : why);
        console.log("captured (quote wei):", hermes.totalCaptured(quote) - cap0);
        console.log("gap after, 1e-6:", _gap(main, sister));
        assertTrue(ok, "a sister swap must never revert");
    }

    function _gap(PoolKey memory m, PoolKey memory s) internal view returns (uint256) {
        (uint160 a,,,) = PM.getSlot0(m.toId());
        (uint160 b,,,) = PM.getSlot0(s.toId());
        return _gapBps(a, b);
    }

    function _gapBps(uint160 a, uint160 b) internal pure returns (uint256) {
        uint256 hi = a > b ? a : b;
        uint256 lo = a > b ? b : a;
        return (hi * hi / lo * 1e6 / lo) - 1e6; // price ratio - 1, in 1e-6 (100 = 1 bp)
    }

    function test_montra() public {
        _run("MONTRA  AVANGARDOI/KNTQ", PoolKey(Currency.wrap(AVANGARDOI), Currency.wrap(KNTQ), 0x800000, 200, IHooks(MONTRA)), false, 400e18);
    }

    function test_ascend() public {
        _run("ASCEND  DIUM/KNTQ", PoolKey(Currency.wrap(DIUM), Currency.wrap(KNTQ), 0x800000, 200, IHooks(ASCEND)), false, 400e18);
    }

    function test_volta() public {
        _run("VOLTA  HYPE/BDY", PoolKey(Currency.wrap(address(0)), Currency.wrap(BDY), 0, 60, IHooks(VOLTA)), true, 2e18);
    }
}
