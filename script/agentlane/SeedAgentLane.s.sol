// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {StockPoolDemo} from "../../src/StockPoolDemo.sol";

/// @notice Seeds the Troy Agent Lane HYPE/USDC pool. Deploys an owner-only liquidity wallet
///         (StockPoolDemo), spends half of AMOUNT HYPE on USDC in the hookless HYPE/USDC 0.3% pool,
///         then adds full-range liquidity to the lane pool. `exit(key)` on the wallet returns everything.
/// env: AMOUNT (wei of native HYPE)
contract SeedAgentLane is Script {
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    address constant LANE = 0x98e560081FE827BB718160a0fe5530E87331E0C4;

    function run() external {
        require(block.chainid == 99901 || block.chainid == 31337, "wrong chain");
        uint256 amount = vm.envUint("AMOUNT");
        PoolKey memory hop = PoolKey(Currency.wrap(address(0)), Currency.wrap(USDC), 3000, 60, IHooks(address(0)));
        PoolKey memory lane = PoolKey(Currency.wrap(address(0)), Currency.wrap(USDC), 0x800000, 60, IHooks(LANE));
        (uint160 sp,,,) = PM.getSlot0(lane.toId());
        require(sp != 0, "lane pool not initialised");

        vm.startBroadcast();
        StockPoolDemo w = new StockPoolDemo(PM, msg.sender);
        (bool ok,) = address(w).call{value: amount}("");
        require(ok, "fund");
        w.buy(hop, amount / 2);
        uint128 L = w.open(lane, 0, 10_000);
        vm.stopBroadcast();

        console.log("liquidity wallet:", address(w));
        console.log("liquidity L:", uint256(L));
        console.log("left in wallet (HYPE wei):", address(w).balance);
    }
}
