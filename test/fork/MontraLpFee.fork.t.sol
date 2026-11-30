// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";

interface IERC20 { function transfer(address,uint256) external returns (bool); function approve(address,uint256) external returns (bool); function balanceOf(address) external view returns (uint256); }
struct K { address c0; address c1; uint24 fee; int24 ts; address hooks; }
struct SwapP { K key; bool zeroForOne; uint128 amountIn; uint128 minOut; address to; uint256 deadline; }
interface IRouter { function swapExactIn(SwapP calldata p) external payable returns (uint256); }

contract Pos is IUnlockCallback {
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    PoolKey key; int256 liq; int128 public d0; int128 public d1;
    constructor(PoolKey memory k) { key = k; }
    function act(int256 l) external { liq = l; PM.unlock(""); }
    function unlockCallback(bytes calldata) external returns (bytes memory) {
        (BalanceDelta delta, BalanceDelta fees) = PM.modifyLiquidity(key, ModifyLiquidityParams(-887200, 887200, liq, 0), "");
        d0 = delta.amount0(); d1 = delta.amount1();
        if (d0 < 0) PM.settle{value: uint128(-d0)}(); else if (d0 > 0) PM.take(key.currency0, address(this), uint128(d0));
        if (d1 < 0) { PM.sync(key.currency1); IERC20(Currency.unwrap(key.currency1)).transfer(address(PM), uint128(-d1)); PM.settle(); }
        else if (d1 > 0) PM.take(key.currency1, address(this), uint128(d1));
        fees; return "";
    }
    receive() external payable {}
}

contract MontraLpFeeFork is Test {
    using StateLibrary for IPoolManager;
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant TROY = 0x597E37295E8Ee74d55969def5007dD5Afb3A6b2a;
    address constant HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    IRouter constant ROUTER = IRouter(0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157);

    function test_lpEarnsFees() public {
        vm.createSelectFork("https://rpc.elysium.kinetiq.xyz");
        PoolKey memory k = PoolKey(Currency.wrap(address(0)), Currency.wrap(TROY), 8388608, 200, IHooks(HOOK));
        K memory kk = K(address(0), TROY, 8388608, 200, HOOK);
        uint128 poolL = PM.getLiquidity(k.toId());
        Pos p = new Pos(k);
        vm.deal(address(p), 100 ether); deal(TROY, address(p), 100_000_000 ether);
        int256 L = int256(uint256(poolL) / 10); // ~10% of in-range liquidity
        p.act(L);
        console.log("added HYPE wei / TROY wei:"); console.logInt(-p.d0()); console.logInt(-p.d1());
        uint256 h0 = address(p).balance; uint256 t0 = IERC20(TROY).balanceOf(address(p));
        // traffic through Montra's router: 10 buys of 2 HYPE, sell it all back
        address trader = makeAddr("trader"); vm.deal(trader, 100 ether);
        uint256 volHype;
        vm.startPrank(trader);
        for (uint i; i < 10; i++) { ROUTER.swapExactIn{value: 2 ether}(SwapP(kk, true, 2 ether, 0, trader, block.timestamp + 60)); volHype += 2 ether; }
        uint256 bal = IERC20(TROY).balanceOf(trader); IERC20(TROY).approve(address(ROUTER), bal);
        ROUTER.swapExactIn(SwapP(kk, false, uint128(bal), 0, trader, block.timestamp + 60));
        vm.stopPrank();
        // remove all, compare to what went in
        p.act(-L);
        uint256 h1 = address(p).balance; uint256 t1 = IERC20(TROY).balanceOf(address(p));
        console.log("buy volume HYPE (wei):"); console.log(volHype);
        console.log("position HYPE before/after:"); console.log(h0); console.log(h1);
        console.log("position TROY before/after:"); console.log(t0); console.log(t1);
        console.log("our share of in-range L (bps):"); console.log(uint256(L) * 10000 / (uint256(poolL) + uint256(L)));
    }
}
