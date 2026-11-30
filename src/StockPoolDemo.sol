// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {Position} from "v4-core/src/libraries/Position.sol";
import {LiquidityAmounts} from "v4-core/test/utils/LiquidityAmounts.sol";

/// @title StockPoolDemo
/// @notice Owner-only wallet for a small stock-pool demonstration on the Poseidon hook: buys both
///         sides with native HYPE through two hookless HYPE pools, opens the stock pool at a given
///         price, adds full-range liquidity, makes swaps, and returns everything to the owner on exit.
///         Only the owner can call anything. Positions are held by this contract (salt 0).
contract StockPoolDemo is IUnlockCallback {
    using SafeERC20 for IERC20;
    using CurrencyLibrary for Currency;
    using StateLibrary for IPoolManager;

    IPoolManager public immutable pm;
    address public immutable owner;

    enum Op { Swap, Liquidity }

    error NotOwner();
    error NotPM();

    constructor(IPoolManager _pm, address _owner) {
        pm = _pm;
        owner = _owner;
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    receive() external payable {}

    /// @notice Spend `hype` native HYPE on `hop`'s token (hop = HYPE/token, hookless, HYPE is currency0).
    function buy(PoolKey calldata hop, uint256 hype) external onlyOwner {
        pm.unlock(abi.encode(Op.Swap, hop, abi.encode(true, hype, TickMath.MIN_SQRT_PRICE + 1)));
    }

    /// @notice Initialise `stock` at `sqrtPriceX96` (if new) and add full-range liquidity with up to
    ///         `bps` of each token this wallet holds.
    function open(PoolKey calldata stock, uint160 sqrtPriceX96, uint16 bps) external onlyOwner returns (uint128 liquidity) {
        (uint160 sp,,,) = pm.getSlot0(stock.toId());
        if (sp == 0) {
            pm.initialize(stock, sqrtPriceX96);
            sp = sqrtPriceX96;
        }
        int24 lo = TickMath.minUsableTick(stock.tickSpacing);
        int24 hi = TickMath.maxUsableTick(stock.tickSpacing);
        uint256 a0 = _bal(stock.currency0) * bps / 10_000;
        uint256 a1 = _bal(stock.currency1) * bps / 10_000;
        liquidity = LiquidityAmounts.getLiquidityForAmounts(sp, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), a0, a1);
        pm.unlock(abi.encode(Op.Liquidity, stock, abi.encode(lo, hi, int256(uint256(liquidity)))));
    }

    /// @notice Exact-in swap in any pool, paid from this wallet, up to `limit`.
    function trade(PoolKey calldata key, bool zeroForOne, uint256 amountIn, uint160 limit) external onlyOwner {
        pm.unlock(abi.encode(Op.Swap, key, abi.encode(zeroForOne, amountIn, limit)));
    }

    /// @notice Remove all liquidity from `stock` and send every token and HYPE to the owner.
    function exit(PoolKey calldata stock) external onlyOwner {
        int24 lo = TickMath.minUsableTick(stock.tickSpacing);
        int24 hi = TickMath.maxUsableTick(stock.tickSpacing);
        (uint128 L,,) = pm.getPositionInfo(stock.toId(), address(this), lo, hi, bytes32(0));
        if (L > 0) pm.unlock(abi.encode(Op.Liquidity, stock, abi.encode(lo, hi, -int256(uint256(L)))));
        _sweep(stock.currency0);
        _sweep(stock.currency1);
        if (address(this).balance > 0) {
            (bool ok,) = owner.call{value: address(this).balance}("");
            require(ok, "send");
        }
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(pm)) revert NotPM();
        (Op op, PoolKey memory key, bytes memory args) = abi.decode(data, (Op, PoolKey, bytes));
        BalanceDelta d;
        if (op == Op.Swap) {
            (bool z, uint256 amountIn, uint160 limit) = abi.decode(args, (bool, uint256, uint160));
            d = pm.swap(key, SwapParams(z, -int256(amountIn), limit), "");
        } else {
            (int24 lo, int24 hi, int256 delta) = abi.decode(args, (int24, int24, int256));
            (d,) = pm.modifyLiquidity(key, ModifyLiquidityParams(lo, hi, delta, bytes32(0)), "");
        }
        _settle(key.currency0, d.amount0());
        _settle(key.currency1, d.amount1());
        return "";
    }

    function _bal(Currency c) internal view returns (uint256) {
        return c.isAddressZero() ? address(this).balance : IERC20(Currency.unwrap(c)).balanceOf(address(this));
    }

    function _sweep(Currency c) internal {
        if (c.isAddressZero()) return;
        uint256 b = IERC20(Currency.unwrap(c)).balanceOf(address(this));
        if (b > 0) IERC20(Currency.unwrap(c)).safeTransfer(owner, b);
    }

    function _settle(Currency c, int128 amt) internal {
        if (amt < 0) {
            uint256 owe = uint256(uint128(-amt));
            if (c.isAddressZero()) {
                pm.settle{value: owe}();
            } else {
                pm.sync(c);
                IERC20(Currency.unwrap(c)).safeTransfer(address(pm), owe);
                pm.settle();
            }
        } else if (amt > 0) {
            pm.take(c, address(this), uint256(uint128(amt)));
        }
    }
}
