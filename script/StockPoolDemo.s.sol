// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {StockPoolDemo} from "../src/StockPoolDemo.sol";

interface IPoseidonV1 {
    struct Config {
        uint32 asset; bool baseIs0; uint8 dec0; uint8 dec1; uint24 baseFee; uint24 maxFee; uint16 calmBps;
        uint16 slope; uint16 depthBps; uint16 imbalanceBps; uint32 sampleSecs; uint16 captureBps;
    }
    function setConfig(PoolKey calldata key, Config calldata cfg) external;
    function quoteFee(PoolKey calldata key, bool sellsBase) external view returns (uint24 fee, int256 gapBps, int256 stormBps);
}

interface IPoseidonFeedV1 {
    function pusher(address) external view returns (bool);
    function setPusher(address p, bool ok) external;
    function push(uint32 asset, uint64 mark, uint64 oracle, uint64 bidSz, uint64 askSz) external;
}

/// @notice First stock pool on Elysium mainnet, small demonstration size.
///         wNVDAx/USDC on the deployed Poseidon hook, priced off Hyperliquid's NVDA market (xyz:NVDA,
///         asset 110002) through the deployed feed. The pool opens at Friday's US close, the price a
///         stale pool shows over the weekend. Then Hyperliquid's live price is pushed and a demo buy
///         trades the gap: Poseidon emits PoseidonFee with the gap and the higher fee it charged.
/// env: HL_PX (Hyperliquid NVDA, 1e8), START_PX (pool open price, 1e8), AMOUNT (HYPE in wei)
contract StockPoolDemoScript is Script {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    IPoseidonV1 constant HOOK = IPoseidonV1(0x37B62C41D5eC37F34050dcf66c75630b104120c4);
    IPoseidonFeedV1 constant FEED = IPoseidonFeedV1(0x289eCEa47D1342EF099c1E46a3501b74B488dB22);
    address constant WNVDAX = 0x11265018bF2d5a99fb71EFaE73aD670203C1dF44; // 18 dec, currency0
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;   // 6 dec, currency1
    uint32 constant NVDA = 110002;

    function _sqrt(uint64 px1e8) internal pure returns (uint160) {
        return uint160(Math.sqrt(uint256(px1e8) * (uint256(1) << 192) / 1e20));
    }

    function _stock() internal pure returns (PoolKey memory) {
        return PoolKey(Currency.wrap(WNVDAX), Currency.wrap(USDC), LPFeeLibrary.DYNAMIC_FEE_FLAG, 60, IHooks(address(HOOK)));
    }

    function _setup(uint64 start, uint256 amount) internal returns (StockPoolDemo demo, uint128 L) {
        PoolKey memory stock = _stock();
        if (!FEED.pusher(msg.sender)) FEED.setPusher(msg.sender, true);
        HOOK.setConfig(stock, IPoseidonV1.Config({asset: NVDA, baseIs0: true, dec0: 18, dec1: 6, baseFee: 3000,
            maxFee: 100_000, calmBps: 20, slope: 100, depthBps: 50, imbalanceBps: 100, sampleSecs: 60, captureBps: 5000}));
        demo = new StockPoolDemo(PM, msg.sender);
        (bool ok,) = address(demo).call{value: amount}("");
        require(ok, "fund");
        demo.buy(PoolKey(Currency.wrap(address(0)), Currency.wrap(USDC), 3000, 60, IHooks(address(0))), amount * 55 / 100);
        demo.buy(PoolKey(Currency.wrap(address(0)), Currency.wrap(WNVDAX), 3000, 60, IHooks(address(0))), amount * 45 / 100);
        FEED.push(NVDA, start, start, 4000e8, 4000e8);                // Friday: pool and Hyperliquid agree
        L = demo.open(stock, _sqrt(start), 10_000);
    }

    function run() external {
        uint64 hl = uint64(vm.envUint("HL_PX"));
        uint64 start = uint64(vm.envUint("START_PX"));
        uint256 amount = vm.envUint("AMOUNT");
        require(amount <= 0.2 ether, "demo is capped at 0.2 HYPE");
        require(msg.sender.balance > amount + 0.01 ether, "not enough HYPE for the demo + gas");
        (uint160 sp,,,) = PM.getSlot0(_stock().toId());
        require(sp == 0, "stock pool already exists");

        vm.startBroadcast();
        (StockPoolDemo demo, uint128 L) = _setup(start, amount);
        FEED.push(NVDA, hl, hl, 4000e8, 4000e8);                      // now: Hyperliquid's live NVDA
        vm.stopBroadcast();

        (uint24 fee, int256 gap,) = HOOK.quoteFee(_stock(), false);
        uint256 spare = IERC20(USDC).balanceOf(address(demo));
        vm.startBroadcast();
        demo.trade(_stock(), false, spare, _sqrt(hl));               // demo buy: USDC -> wNVDAx, up to Hyperliquid's price
        vm.stopBroadcast();

        console.log("stock pool id:");
        console.logBytes32(PoolId.unwrap(_stock().toId()));
        console.log("demo wallet:", address(demo));
        console.log("liquidity L:", uint256(L));
        console.log("gap vs Hyperliquid before the buy (bps):", uint256(gap < 0 ? -gap : gap));
        console.log("Poseidon fee on the buy (pips, 3000 = 0.30%):", fee);
        console.log("demo buy, USDC (6 dec):", spare);
    }
}
