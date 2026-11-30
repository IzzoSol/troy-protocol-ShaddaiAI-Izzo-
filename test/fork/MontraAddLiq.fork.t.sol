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
interface IERC20 { function transfer(address,uint256) external returns (bool); function balanceOf(address) external view returns (uint256); }

/// Dry run: can an outside wallet add liquidity to $TROY's Montra pool? Fork only, nothing is sent.
contract Adder is IUnlockCallback {
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    PoolKey key; int24 lo; int24 hi;
    constructor(PoolKey memory k, int24 l, int24 h) { key = k; lo = l; hi = h; }
    function go() external { PM.unlock(""); }
    int128 public d0; int128 public d1; int256 public liqDelta = 1e18;
    function setLiq(int256 l) external { liqDelta = l; }
    function unlockCallback(bytes calldata) external returns (bytes memory) {
        (BalanceDelta delta,) = PM.modifyLiquidity(key, ModifyLiquidityParams({tickLower: lo, tickUpper: hi, liquidityDelta: liqDelta, salt: 0}), "");
        d0 = delta.amount0(); d1 = delta.amount1();
        if (d0 < 0) PM.settle{value: uint128(-d0)}(); else if (d0 > 0) PM.take(key.currency0, address(this), uint128(d0));
        if (d1 < 0) { PM.sync(key.currency1); IERC20(Currency.unwrap(key.currency1)).transfer(address(PM), uint128(-d1)); PM.settle(); }
        else if (d1 > 0) PM.take(key.currency1, address(this), uint128(d1));
        return "";
    }
    receive() external payable {}
}

contract MontraAddLiqFork is Test {
    address constant TROY = 0x597E37295E8Ee74d55969def5007dD5Afb3A6b2a;
    address constant MONTRA_HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;

    function test_outsideAddToMontraPool() public {
        vm.createSelectFork("https://rpc.elysium.kinetiq.xyz");
        PoolKey memory k = PoolKey(Currency.wrap(address(0)), Currency.wrap(TROY), 8388608, 200, IHooks(MONTRA_HOOK));
        Adder a = new Adder(k, -887200, 887200);
        vm.deal(address(a), 100 ether);
        deal(TROY, address(a), 50_000_000 ether);
        a.setLiq(2e21);
        try a.go() { console.log("ADD: accepted"); console.logInt(a.d0()); console.logInt(a.d1()); }
        catch (bytes memory err) { console.log("ADD: reverted"); console.logBytes(err); return; }
        vm.roll(block.number + 5);
        a.setLiq(-2e21);
        try a.go() { console.log("REMOVE: accepted"); console.logInt(a.d0()); console.logInt(a.d1()); }
        catch (bytes memory err) { console.log("REMOVE: reverted"); console.logBytes(err); }
    }
}
