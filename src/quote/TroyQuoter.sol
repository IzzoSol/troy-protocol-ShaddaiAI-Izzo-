// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";

/// @title TroyQuoter
/// @notice Never deployed. The Troy API puts this runtime code at a scratch address through an
///         eth_call state override, runs a real swap inside PoolManager.unlock, and reverts with
///         the result, so nothing settles. Hooks run exactly as in a live swap, which means a
///         Hermes capture triggered by the swap is already inside the quote.
contract TroyQuoter is IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);

    error Quote(int128 amount0, int128 amount1, uint160 sqrtPriceBefore, uint160 sqrtPriceAfter);

    /// @return amount0 amount1 the swapper's deltas (negative = paid in, positive = received)
    function quote(PoolKey calldata key, bool zeroForOne, uint256 amountIn)
        external
        returns (int128 amount0, int128 amount1, uint160 sqrtPriceBefore, uint160 sqrtPriceAfter)
    {
        try PM.unlock(abi.encode(key, zeroForOne, amountIn)) {
            revert("no result");
        } catch (bytes memory r) {
            if (r.length != 132 || bytes4(r) != Quote.selector) {
                assembly { revert(add(r, 32), mload(r)) }
            }
            assembly { r := add(r, 4) } // skip the selector; length word now overlaps, so decode by offset
            assembly {
                amount0 := mload(add(r, 32))
                amount1 := mload(add(r, 64))
                sqrtPriceBefore := mload(add(r, 96))
                sqrtPriceAfter := mload(add(r, 128))
            }
        }
    }

    /// @inheritdoc IUnlockCallback
    /// @dev Runs the swap and always reverts with the result, so nothing settles.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(PM), "pm");
        (PoolKey memory key, bool z, uint256 amountIn) = abi.decode(data, (PoolKey, bool, uint256));
        (uint160 before,,,) = PM.getSlot0(key.toId());
        BalanceDelta d = PM.swap(
            key, SwapParams(z, -int256(amountIn), z ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), ""
        );
        (uint160 afterP,,,) = PM.getSlot0(key.toId());
        revert Quote(d.amount0(), d.amount1(), before, afterP);
    }
}
