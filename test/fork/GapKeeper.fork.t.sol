// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TroyLiquidity} from "../../src/TroyLiquidity.sol";

interface IHermesTotals {
    function totalCaptured(Currency) external view returns (uint256);
    function totalCashback(Currency) external view returns (uint256);
}

/// @notice What a gap keeper would collect right now: one dust swap in each official Hermes pool,
///         on a fork of Elysium mainnet. Run: forge test --match-contract GapKeeperFork --fork-url <rpc> -vv
contract GapKeeperFork is Test {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant HERMES = 0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0;
    address constant MONTRA = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    address constant VOLTA_HOOK = 0x3aB88DDc3CF2A012af88B60828edb4553697E5dC;

    function _gap(PoolKey memory a, PoolKey memory b) internal view returns (int256) {
        (uint160 sp,,,) = PM.getSlot0(a.toId());
        (uint160 mp,,,) = PM.getSlot0(b.toId());
        return int256((uint256(sp) * uint256(sp) / uint256(mp)) * 10_000 / uint256(mp)) - 10_000;
    }

    function _poke(string memory sym, address token, uint24 mainFee, int24 mainTs, address mainHook) internal {
        PoolKey memory sister = PoolKey(Currency.wrap(address(0)), Currency.wrap(token), 3000, 60, IHooks(HERMES));
        PoolKey memory main = PoolKey(Currency.wrap(address(0)), Currency.wrap(token), mainFee, mainTs, IHooks(mainHook));
        console.log(sym);
        console.log("  gap before (bps):", vm.toString(_gap(sister, main)));
        TroyLiquidity k = new TroyLiquidity(PM, address(this));
        vm.deal(address(k), 0.001 ether);
        uint256 c0 = IHermesTotals(HERMES).totalCaptured(Currency.wrap(address(0)));
        uint256 b0 = IHermesTotals(HERMES).totalCashback(Currency.wrap(address(0)));
        uint256 g0 = gasleft();
        k.swap(sister, true, 1e12, 0);
        console.log("  gas:", g0 - gasleft());
        console.log("  captured (HYPE wei):", IHermesTotals(HERMES).totalCaptured(Currency.wrap(address(0))) - c0);
        console.log("  keeper cashback (wei):", IHermesTotals(HERMES).totalCashback(Currency.wrap(address(0))) - b0);
        console.log("  gap after (bps):", vm.toString(_gap(sister, main)));
    }

    function test_pokeAll() public {
        _poke("TROY", 0x597E37295E8Ee74d55969def5007dD5Afb3A6b2a, 8388608, 200, MONTRA);
        _poke("TOKOS", 0xe2B8bCB648a842127eFE2a5A773b2628c11f0A2B, 8388608, 200, MONTRA);
        _poke("YTR", 0x5eBd8EfB0ff0387702365Ec0BACcDA20621F54eb, 8388608, 200, MONTRA);
        _poke("PANTHEON", 0x892723Bf41F2E1af70ADb1fF19036810888473a3, 8388608, 200, MONTRA);
        _poke("UNSEEN", 0x6d1523348ad84210eE51d08676618fF5DD2B2819, 8388608, 200, MONTRA);
        _poke("LiquidV", 0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D, 8388608, 200, MONTRA);
        _poke("TAIL", 0xC6333959D096f151dee397AC56c9259a1127B870, 8388608, 200, MONTRA);
        _poke("VOLTA", 0x0f79931689Af199e7CF868ed1107bBA2C83c68f7, 0, 60, VOLTA_HOOK);
    }
}
