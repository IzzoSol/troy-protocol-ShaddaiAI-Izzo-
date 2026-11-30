// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

import {TroyLiquidityQ} from "../src/TroyLiquidityQ.sol";
import {IHermes} from "../src/TroyLiquidity.sol";

/// @notice Opens official Hermes sister pools quoted in KNTQ, next to each coin's Montra KNTQ pool.
///         Per coin: deploys an owner-only TroyLiquidityQ wallet, funds it with AMOUNT HYPE, then
///         openSister routes HYPE -> KNTQ through the hookless HYPE/KNTQ pool, buys the coin with half,
///         registers the sister in Hermes at the Montra price and adds full-range liquidity.
///         Coins without a Montra KNTQ pool, or whose sister already exists, are skipped first.
/// env: TOKENS (comma-separated), AMOUNT (HYPE in wei per pool)
contract OpenSistersQ is Script {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant HERMES = 0x36c08b0DFc91Ce8a0d47957bC428981F9939a0C0;
    address constant MONTRA_HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    address constant KNTQ = 0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0;

    function _key(address coin, uint24 fee, int24 ts, address hook) internal pure returns (PoolKey memory) {
        (address c0, address c1) = coin < KNTQ ? (coin, KNTQ) : (KNTQ, coin);
        return PoolKey(Currency.wrap(c0), Currency.wrap(c1), fee, ts, IHooks(hook));
    }

    function run() external {
        address[] memory tokens = vm.envAddress("TOKENS", ",");
        uint256 amount = vm.envUint("AMOUNT");
        require(msg.sender.balance > amount * tokens.length, "not enough HYPE for all pools + gas");
        PoolKey memory hop = PoolKey(Currency.wrap(address(0)), Currency.wrap(KNTQ), 3000, 60, IHooks(address(0)));

        for (uint256 i; i < tokens.length; i++) {
            address t = tokens[i];
            PoolKey memory main = _key(t, 8388608, 200, MONTRA_HOOK);
            PoolKey memory sister = _key(t, 3000, 60, HERMES);
            (uint160 mp,,,) = PM.getSlot0(main.toId());
            if (mp == 0) { console.log("SKIP, no Montra KNTQ pool:", t); continue; }
            (uint160 sp,,,) = PM.getSlot0(sister.toId());
            if (sp != 0) { console.log("SKIP, Hermes KNTQ pool already exists:", t); continue; }
            bool quoteIs0 = Currency.unwrap(main.currency0) == KNTQ;

            vm.startBroadcast();
            TroyLiquidityQ w = new TroyLiquidityQ(PM, msg.sender);
            (bool ok,) = address(w).call{value: amount}("");
            require(ok, "fund");
            (uint128 L, uint256 got) = w.openSister(TroyLiquidityQ.Open({
                main: main, sister: sister, hop: hop, hermes: IHermes(HERMES), quoteIs0: quoteIs0,
                minQuoteOut: 1, minTokenOut: 1, minLiquidity: 1, maxDevBps: 200, deadline: block.timestamp + 600 }));
            vm.stopBroadcast();

            console.log("---- Montra KNTQ", t);
            console.log("  wallet:", address(w));
            console.log("  coins bought:", got);
            console.log("  liquidity L:", uint256(L));
        }
    }
}
