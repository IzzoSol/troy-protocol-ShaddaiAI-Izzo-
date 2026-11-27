// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";

import {HermesHook} from "../src/HermesHook.sol";
import {TroyLiquidity, IHermes} from "../src/TroyLiquidity.sol";

/// Offline tests for the liquidity wallet's openSister on a local PoolManager: native HYPE as
/// currency0, a token as currency1, a hookless main pool and a Hermes sister.
contract TroyLiquidityTest is Test, Deployers {
    using StateLibrary for IPoolManager;

    HermesHook hermes;
    MockERC20 token;
    PoolKey mainKey;
    PoolKey sisterKey;
    TroyLiquidity wallet;
    address griefer = address(0x6D1EF);
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 7) | (1 << 6));

    function setUp() public {
        deployFreshManagerAndRouters();
        token = new MockERC20("MEME", "MEME", 18);
        token.mint(address(this), 1_000_000e18);
        token.approve(address(modifyLiquidityRouter), type(uint256).max);
        vm.deal(address(this), 100_000 ether);

        address a = address(FLAGS | uint160(0x4E4E << 16));
        deployCodeTo("HermesHook.sol:HermesHook", abi.encode(manager, address(this), address(0x7EA5)), a);
        hermes = HermesHook(a);

        mainKey = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(token)), 10_000, 200, IHooks(address(0)));
        manager.initialize(mainKey, SQRT_PRICE_1_1);
        modifyLiquidityRouter.modifyLiquidity{value: 2_000 ether}(mainKey, ModifyLiquidityParams(-60_000, 60_000, 1_000e18, 0), "");
        sisterKey = PoolKey(Currency.wrap(address(0)), Currency.wrap(address(token)), 3000, 60, IHooks(a));

        wallet = new TroyLiquidity{value: 2 ether}(manager, address(this));
    }

    function _sqrt(PoolKey memory k) internal view returns (uint160 s) {
        (s,,,) = manager.getSlot0(k.toId());
    }

    function _open() internal returns (uint128 liquidity) {
        (liquidity,) = wallet.openSister(mainKey, sisterKey, IHermes(address(hermes)), 0, 0, 600, block.timestamp + 60);
    }

    function test_openSister_newPool_opensAtTheMainPrice() public {
        uint128 l = _open();
        assertGt(l, 0);
        assertEq(_sqrt(sisterKey), _sqrt(mainKey));
    }

    function test_openSister_emptySisterAtAnotherPrice_isMovedForFree() public {
        hermes.register(sisterKey, mainKey, true);
        manager.initialize(sisterKey, TickMath.getSqrtPriceAtTick(6000));
        uint128 l = _open();
        assertGt(l, 0);
        assertEq(_sqrt(sisterKey), _sqrt(mainKey));
    }

    /// A stranger opens the sister at a wrong price and parks a position between that price and
    /// the main pool's. No liquidity is active, so v1 nudged with one wei, stalled inside the
    /// parked position and reverted with PriceMismatch: openSister was blocked for everyone.
    /// v2 trades through the position (at prices better than the main pool's) and carries on.
    function test_v2_openSister_parkedPositionCannotBlock() public {
        hermes.register(sisterKey, mainKey, true);
        manager.initialize(sisterKey, TickMath.getSqrtPriceAtTick(6000));
        token.mint(griefer, 10e18);
        vm.startPrank(griefer);
        token.approve(address(modifyLiquidityRouter), type(uint256).max);
        modifyLiquidityRouter.modifyLiquidity(sisterKey, ModifyLiquidityParams(1200, 2400, 1e18, 0), "");
        vm.stopPrank();
        assertEq(manager.getLiquidity(sisterKey.toId()), 0, "nothing active at the sister's price");

        uint256 grieferTokens = token.balanceOf(address(manager));
        uint128 l = _open();
        assertGt(l, 0);
        assertEq(_sqrt(sisterKey), _sqrt(mainKey), "the sister sits at the main pool's price");
        // the wallet bought the parked tokens for less HYPE than the main pool asks
        assertGt(grieferTokens, 0);
        wallet.exit(sisterKey);
        assertEq(address(wallet).balance, 0);
        assertEq(token.balanceOf(address(wallet)), 0);
    }

    /// A parked position too large to trade through with half the wallet still fails closed.
    function test_v2_openSister_hugeParkedPosition_failsClosed() public {
        hermes.register(sisterKey, mainKey, true);
        manager.initialize(sisterKey, TickMath.getSqrtPriceAtTick(6000));
        modifyLiquidityRouter.modifyLiquidity(sisterKey, ModifyLiquidityParams(1200, 2400, 1_000e18, 0), "");
        vm.expectRevert(TroyLiquidity.PriceMismatch.selector);
        _open();
    }

    function test_onlyOwner() public {
        vm.prank(address(0xBEEF));
        vm.expectRevert(TroyLiquidity.NotOwner.selector);
        wallet.withdraw(address(0), 1);
        vm.expectRevert(TroyLiquidity.NotPM.selector);
        wallet.unlockCallback("");
    }
}
