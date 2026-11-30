// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TroyLiquidityQ} from "../../src/TroyLiquidityQ.sol";
import {TroyLiquidity, IHermes} from "../../src/TroyLiquidity.sol";

interface IHermesView {
    function totalCaptured(Currency) external view returns (uint256);
    function totalToLPs(Currency) external view returns (uint256);
}

/// @notice KNTQ-quoted Hermes pools on a fork of Elysium mainnet:
///         open (KNTQ as currency1 and as currency0), capture paid in KNTQ, exit returns everything.
/// forge test --match-contract TroyLiquidityQFork --fork-url https://rpc.elysium.kinetiq.xyz -vv
contract TroyLiquidityQFork is Test {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant HERMES = 0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0;
    address constant MONTRA_HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    address constant KNTQ = 0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0;
    address constant MONTRA = 0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327; // KNTQ is currency1
    address constant VECTOR = 0xF3894E2D96cf651be0D7e0eDDF778805722a2C1c; // KNTQ is currency0

    function _key(address a, address b, uint24 fee, int24 ts, address hook) internal pure returns (PoolKey memory) {
        (address c0, address c1) = a < b ? (a, b) : (b, a);
        return PoolKey(Currency.wrap(c0), Currency.wrap(c1), fee, ts, IHooks(hook));
    }

    function _hop() internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(address(0)), Currency.wrap(KNTQ), 3000, 60, IHooks(address(0)));
    }

    function _open(address coin, uint256 hype) internal returns (TroyLiquidityQ w, PoolKey memory main, PoolKey memory sister, bool quoteIs0) {
        main = _key(coin, KNTQ, 8388608, 200, MONTRA_HOOK);
        sister = _key(coin, KNTQ, 3000, 60, HERMES);
        quoteIs0 = Currency.unwrap(main.currency0) == KNTQ;
        w = new TroyLiquidityQ(PM, address(this));
        vm.deal(address(w), hype);
        (uint160 before,,,) = PM.getSlot0(sister.toId()); // 0 = no sister yet (fresh open), else join
        TroyLiquidityQ.Open memory o = TroyLiquidityQ.Open({
            main: main, sister: sister, hop: _hop(), hermes: IHermes(HERMES), quoteIs0: quoteIs0,
            minQuoteOut: 1, minTokenOut: 1, minLiquidity: 1, maxDevBps: 200, deadline: block.timestamp + 600 });
        (uint128 L, uint256 got) = w.openSister(o);
        assertGt(L, 0, "no liquidity");
        assertGt(got, 0, "no coins bought");
        (uint160 sp,,,) = PM.getSlot0(sister.toId());
        (uint160 mp,,,) = PM.getSlot0(main.toId());
        if (before == 0) {
            assertEq(sp, mp, "a fresh sister opens at the main price");
            console.log("opened a new sister, L =", uint256(L), "coins bought =", got);
        } else {
            // the live sister trades on its own and may have drifted. Joining first makes Hermes close
            // the gap (dust swap), then adds liquidity only inside the band (maxDevBps 200 on price,
            // so +-1% on sqrtPrice): the wallet never adds at a stale price.
            uint256 band = 10_000 + 200 / 2;
            assertLe(uint256(sp) * 10_000, uint256(mp) * band, "joined above the band");
            assertLe(uint256(mp) * 10_000, uint256(sp) * band, "joined below the band");
            console.log("joined the live sister, L =", uint256(L), "coins bought =", got);
            console.log("  sister sqrtPrice before join / after:", before, sp);
        }
    }

    function _capture(PoolKey memory main, PoolKey memory sister, bool quoteIs0) internal {
        // move the main pool: a trader buys the coin with KNTQ there (3% gap or more)
        TroyLiquidity trader = new TroyLiquidity(PM, address(this));
        uint256 k = Currency.unwrap(main.currency0) == MONTRA || Currency.unwrap(main.currency1) == MONTRA ? 400_000 ether : 20_000 ether;
        deal(KNTQ, address(trader), k);                              // a big KNTQ buyer
        trader.swap(main, quoteIs0, k, 0);                           // KNTQ -> coin on Montra
        uint256 c0 = IHermesView(HERMES).totalCaptured(Currency.wrap(KNTQ));
        uint256 lp0 = IHermesView(HERMES).totalToLPs(Currency.wrap(KNTQ));
        // a keeper-style dust swap in the sister pool, paid in KNTQ
        TroyLiquidity keeper = new TroyLiquidity(PM, address(this));
        vm.deal(address(keeper), 0.01 ether);
        keeper.swap(_hop(), true, 0.01 ether, 0);
        keeper.swap(sister, quoteIs0, 1e12, 0);
        uint256 got = IHermesView(HERMES).totalCaptured(Currency.wrap(KNTQ)) - c0;
        console.log("captured in KNTQ (wei):", got, "to LPs:", IHermesView(HERMES).totalToLPs(Currency.wrap(KNTQ)) - lp0);
        assertGt(got, 0, "no capture");
    }

    function test_montra_kntqIsCurrency1() public {
        (TroyLiquidityQ w, PoolKey memory main, PoolKey memory sister, bool q) = _open(MONTRA, 2 ether);
        assertFalse(q, "MONTRA: KNTQ should be currency1");
        _capture(main, sister, q);
        uint256 hypeBefore = address(this).balance;
        uint256 kBefore = IERC20(KNTQ).balanceOf(address(this));
        uint256 mBefore = IERC20(MONTRA).balanceOf(address(this));
        w.exit(sister);
        assertGt(IERC20(KNTQ).balanceOf(address(this)), kBefore, "exit: no KNTQ back");
        assertGt(IERC20(MONTRA).balanceOf(address(this)), mBefore, "exit: no MONTRA back");
        assertEq(IERC20(KNTQ).balanceOf(address(w)) + IERC20(MONTRA).balanceOf(address(w)) + address(w).balance, 0, "wallet not empty");
        console.log("exit ok, HYPE back:", address(this).balance - hypeBefore);
    }

    function test_vector_kntqIsCurrency0() public {
        (TroyLiquidityQ w, PoolKey memory main, PoolKey memory sister, bool q) = _open(VECTOR, 1 ether);
        assertTrue(q, "VECTOR: KNTQ should be currency0");
        _capture(main, sister, q);
        w.exit(sister);
        assertEq(IERC20(KNTQ).balanceOf(address(w)) + IERC20(VECTOR).balanceOf(address(w)), 0, "wallet not empty");
    }

    function test_joinExisting_andOnlyOwner() public {
        (, PoolKey memory main, PoolKey memory sister, bool q) = _open(MONTRA, 1 ether);
        // a second wallet joins the now-registered pool
        TroyLiquidityQ w2 = new TroyLiquidityQ(PM, address(this));
        vm.deal(address(w2), 0.5 ether);
        TroyLiquidityQ.Open memory o = TroyLiquidityQ.Open({
            main: main, sister: sister, hop: _hop(), hermes: IHermes(HERMES), quoteIs0: q,
            minQuoteOut: 1, minTokenOut: 1, minLiquidity: 1, maxDevBps: 200, deadline: block.timestamp + 600 });
        (uint128 L,) = w2.openSister(o);
        assertGt(L, 0);
        // wrong quote side is refused for an existing pool
        TroyLiquidityQ w3 = new TroyLiquidityQ(PM, address(this));
        vm.deal(address(w3), 0.5 ether);
        o.quoteIs0 = !q;
        vm.expectRevert();
        w3.openSister(o);
        // nobody but the owner can act
        vm.prank(address(0xBEEF));
        vm.expectRevert(TroyLiquidityQ.NotOwner.selector);
        w2.exit(sister);
    }

    receive() external payable {}
}
