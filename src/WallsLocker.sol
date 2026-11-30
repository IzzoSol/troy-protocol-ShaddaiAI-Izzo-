// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {LiquidityAmounts} from "v4-core/test/utils/LiquidityAmounts.sol";

/// @title WallsLocker
/// @notice Permanent, full-range liquidity for one native-HYPE pool. HYPE and tokens sent here can
///         only ever be added to the pool. There is no function that removes liquidity or sends
///         funds out: what goes in stays in the pool forever.
/// @dev    Only the keeper can trigger an add, and only while the pool price is within `maxDevBps`
///         of the price the keeper expects, so nobody can make it add at a manipulated price.
///         Whatever cannot be added at the current ratio stays here for the next add.
contract WallsLocker is IUnlockCallback {
    using SafeERC20 for IERC20;
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IPoolManager public immutable pm;
    address public immutable keeper;
    address public immutable token;   // currency1; currency0 is native HYPE
    uint24 public immutable fee;
    int24 public immutable tickSpacing;
    address public immutable hooks;
    int24 public immutable tickLower;
    int24 public immutable tickUpper;

    uint256 public totalLiquidity;    // liquidity this contract has added, never reduced

    event Locked(uint128 liquidity, uint256 hype, uint256 tokens, uint160 sqrtPriceX96);

    error NotKeeper();
    error NotPoolManager();
    error PriceMoved();
    error NothingToLock();
    error BadKey();

    constructor(IPoolManager _pm, address _keeper, address _token, uint24 _fee, int24 _tickSpacing, address _hooks) {
        if (_token == address(0) || _keeper == address(0) || _tickSpacing <= 0) revert BadKey();
        pm = _pm; keeper = _keeper; token = _token; fee = _fee; tickSpacing = _tickSpacing; hooks = _hooks;
        tickLower = (TickMath.MIN_TICK / _tickSpacing) * _tickSpacing;
        tickUpper = (TickMath.MAX_TICK / _tickSpacing) * _tickSpacing;
    }

    receive() external payable {}

    function key() public view returns (PoolKey memory) {
        return PoolKey(Currency.wrap(address(0)), Currency.wrap(token), fee, tickSpacing, IHooks(hooks));
    }

    /// @notice Current pool price (sqrtPriceX96), for the keeper to pass back to `lock`.
    function price() public view returns (uint160 sqrtPriceX96) {
        (sqrtPriceX96,,,) = pm.getSlot0(key().toId());
    }

    /// @notice Liquidity this contract holds in the pool (read from the PoolManager itself).
    function positionLiquidity() external view returns (uint128 l) {
        (l,,) = pm.getPositionInfo(key().toId(), address(this), tickLower, tickUpper, bytes32(0));
    }

    /// @notice Add this contract's HYPE and tokens to the pool as full-range liquidity.
    /// @param expectedSqrtPriceX96 the price the keeper saw; the add reverts if the pool moved more
    ///        than `maxDevBps` away from it.
    function lock(uint160 expectedSqrtPriceX96, uint16 maxDevBps) external returns (uint128 liquidity) {
        if (msg.sender != keeper) revert NotKeeper();
        uint160 p = price();
        // compare prices, not square roots: |p^2 - e^2| <= dev * e^2  <=>  ratio within bounds
        uint256 lo = uint256(expectedSqrtPriceX96) * _sqrt((10_000 - uint256(maxDevBps)) * 1e18) / 1e11;
        uint256 hi = uint256(expectedSqrtPriceX96) * _sqrt((10_000 + uint256(maxDevBps)) * 1e18) / 1e11;
        if (p < lo || p > hi) revert PriceMoved();

        uint256 hype = address(this).balance;
        uint256 toks = IERC20(token).balanceOf(address(this));
        liquidity = LiquidityAmounts.getLiquidityForAmounts(
            p, TickMath.getSqrtPriceAtTick(tickLower), TickMath.getSqrtPriceAtTick(tickUpper), hype, toks);
        if (liquidity == 0) revert NothingToLock();
        pm.unlock(abi.encode(liquidity));
        totalLiquidity += liquidity;
        emit Locked(liquidity, hype - address(this).balance, toks - IERC20(token).balanceOf(address(this)), p);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(pm)) revert NotPoolManager();
        uint128 liquidity = abi.decode(data, (uint128));
        (BalanceDelta delta,) = pm.modifyLiquidity(
            key(), ModifyLiquidityParams(tickLower, tickUpper, int256(uint256(liquidity)), bytes32(0)), "");
        int128 a0 = delta.amount0();
        int128 a1 = delta.amount1();
        if (a0 < 0) pm.settle{value: uint128(-a0)}();
        else if (a0 > 0) pm.take(Currency.wrap(address(0)), address(this), uint128(a0)); // fees, kept for the next add
        if (a1 > 0) pm.take(Currency.wrap(token), address(this), uint128(a1));
        if (a1 < 0) {
            pm.sync(Currency.wrap(token));
            IERC20(token).safeTransfer(address(pm), uint128(-a1));
            pm.settle();
        }
        return "";
    }

    function _sqrt(uint256 x) private pure returns (uint256 y) {
        if (x == 0) return 0;
        uint256 z = (x + 1) / 2; y = x;
        while (z < y) { y = z; z = (x / z + z) / 2; }
    }
}
