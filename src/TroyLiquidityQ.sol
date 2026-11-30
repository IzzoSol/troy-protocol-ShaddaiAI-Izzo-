// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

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
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {LiquidityAmounts} from "v4-core/test/utils/LiquidityAmounts.sol";
import {IHermes} from "./TroyLiquidity.sol";

/// @title TroyLiquidityQ
/// @notice Owner-only Uniswap v4 position wallet for Hermes sister pools quoted in any token
///         (KNTQ first), not only native HYPE. Same rules as TroyLiquidity: only the owner can
///         swap, add, remove or withdraw; positions are held by this contract (salt 0).
/// @dev    The owner funds it in native HYPE. `openSister` can first route the HYPE into the
///         quote token through a native/quote "hop" pool, then buys the coin with half of the
///         quote in the main pool and adds both sides full range to the sister pool.
contract TroyLiquidityQ is IUnlockCallback {
    using SafeERC20 for IERC20;
    using CurrencyLibrary for Currency;
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IPoolManager public immutable pm;
    address public immutable owner;

    enum Op { Swap, Modify, Nudge }

    /// @notice Everything `openSister` needs. `hop` is a native/quote pool (currency0 = 0,
    ///         currency1 = quote); leave `hop.currency1` = 0 when the quote is native HYPE.
    struct Open {
        PoolKey main;
        PoolKey sister;
        PoolKey hop;
        IHermes hermes;
        bool quoteIs0;          // the quote is currency0 of main and sister
        uint256 minQuoteOut;    // bound on the HYPE -> quote hop
        uint256 minTokenOut;    // bound on the quote -> coin swap
        uint128 minLiquidity;
        uint16 maxDevBps;       // sister price must sit this close to main after our swap
        uint256 deadline;
    }

    error NotOwner();
    error NotPM();
    error Slippage();
    error Expired();
    error NotRegistered();
    error PriceMismatch();
    error BadPair();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IPoolManager _pm, address _owner) payable {
        pm = _pm;
        owner = _owner;
    }

    receive() external payable {}

    // ------------------------------------------------------------------ helpers

    function _bal(Currency c) internal view returns (uint256) {
        return c.isAddressZero() ? address(this).balance : IERC20(Currency.unwrap(c)).balanceOf(address(this));
    }

    function _swap(PoolKey memory key, bool zeroForOne, uint256 amountIn) internal returns (uint256) {
        return abi.decode(pm.unlock(abi.encode(Op.Swap, key, abi.encode(zeroForOne, amountIn))), (uint256));
    }

    // ------------------------------------------------------------------ owner actions

    /// @notice Exact-input swap paid from this contract's balance; output stays here.
    function swap(PoolKey calldata key, bool zeroForOne, uint256 amountIn, uint256 minOut) external payable onlyOwner returns (uint256 out) {
        out = _swap(key, zeroForOne, amountIn);
        if (out < minOut) revert Slippage();
    }

    /// @notice Add (delta > 0) or remove (delta < 0) liquidity; 0 collects fees.
    function modify(PoolKey calldata key, int24 lo, int24 hi, int256 delta) external payable onlyOwner {
        pm.unlock(abi.encode(Op.Modify, key, abi.encode(lo, hi, delta)));
    }

    /// @notice Join (or, if new, register and open) the Hermes sister pool next to `o.main`,
    ///         funded by the HYPE this wallet holds.
    /// @dev    Guards (all on-chain): deadline; main and sister share both currencies; an existing
    ///         sister must be registered in Hermes to exactly this main pool with the same quote
    ///         side; after our swap the sister price must sit within `maxDevBps` of main;
    ///         min-outs on the hop and the swap; min liquidity on the position.
    function openSister(Open calldata o) external onlyOwner returns (uint128 liquidity, uint256 tokenOut) {
        if (block.timestamp > o.deadline) revert Expired();
        if (Currency.unwrap(o.main.currency0) != Currency.unwrap(o.sister.currency0)
            || Currency.unwrap(o.main.currency1) != Currency.unwrap(o.sister.currency1)) revert BadPair();
        Currency quote = o.quoteIs0 ? o.main.currency0 : o.main.currency1;

        // 1. HYPE -> quote through the hop pool, unless the quote is HYPE itself
        if (!quote.isAddressZero()) {
            if (!o.hop.currency0.isAddressZero() || Currency.unwrap(o.hop.currency1) != Currency.unwrap(quote)) revert BadPair();
            uint256 hype = address(this).balance;
            if (hype > 0) {
                uint256 got = _swap(o.hop, true, hype);
                if (got < o.minQuoteOut) revert Slippage();
            }
        }

        (uint160 sp,,,) = pm.getSlot0(o.sister.toId());
        if (sp != 0) _checkRegistered(o.main, o.sister, o.hermes, o.quoteIs0);

        // 2. half the quote buys the coin in the main pool (paying the quote side)
        tokenOut = _swap(o.main, o.quoteIs0, _bal(quote) / 2);
        if (tokenOut < o.minTokenOut) revert Slippage();

        // 3. open or join the sister at the main pool's price
        (uint160 mp,,,) = pm.getSlot0(o.main.toId());
        if (sp == 0) {
            o.hermes.register(o.sister, o.main, o.quoteIs0);
            pm.initialize(o.sister, mp);
            sp = mp;
        } else {
            sp = _nudge(o.sister, sp, mp, o.quoteIs0);
            _checkBand(sp, mp, o.maxDevBps);
        }
        liquidity = _addFullRange(o.sister, sp);
        if (liquidity < o.minLiquidity) revert Slippage();
    }

    /// @dev Same idea as TroyLiquidity._nudge, for either quote side: with liquidity, a dust swap
    ///      paid in the quote makes Hermes close the gap; without, a swap limited at the main price.
    function _nudge(PoolKey calldata sister, uint160 sp, uint160 mp, bool quoteIs0) internal returns (uint160) {
        if (pm.getLiquidity(sister.toId()) == 0) {
            if (sp != mp) {
                bool zeroForOne = sp > mp;
                uint256 budget = _bal(zeroForOne ? sister.currency0 : sister.currency1) / 2;
                pm.unlock(abi.encode(Op.Nudge, sister, abi.encode(zeroForOne, budget == 0 ? 1 : budget, mp)));
            }
        } else {
            uint160 lim = quoteIs0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1;
            pm.unlock(abi.encode(Op.Nudge, sister, abi.encode(quoteIs0, uint256(1e12), lim)));
        }
        (sp,,,) = pm.getSlot0(sister.toId());
        return sp;
    }

    function _checkRegistered(PoolKey calldata main, PoolKey calldata sister, IHermes hermes, bool quoteIs0) internal view {
        (PoolKey memory reg, bool q, bool set) = hermes.sisters(sister.toId());
        if (!set || q != quoteIs0 || PoolId.unwrap(reg.toId()) != PoolId.unwrap(main.toId())) revert NotRegistered();
    }

    function _checkBand(uint160 sp, uint160 mp, uint16 maxDevBps) internal pure {
        uint256 band = 10_000 + uint256(maxDevBps) / 2;
        if (uint256(sp) * 10_000 > uint256(mp) * band || uint256(mp) * 10_000 > uint256(sp) * band) revert PriceMismatch();
    }

    function _addFullRange(PoolKey calldata sister, uint160 sp) internal returns (uint128 liquidity) {
        int24 lo = TickMath.minUsableTick(sister.tickSpacing);
        int24 hi = TickMath.maxUsableTick(sister.tickSpacing);
        uint256 a0 = _bal(sister.currency0) * 98 / 100;
        uint256 a1 = _bal(sister.currency1) * 98 / 100;
        liquidity = LiquidityAmounts.getLiquidityForAmounts(sp, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), a0, a1);
        if (liquidity == 0) revert Slippage();
        pm.unlock(abi.encode(Op.Modify, sister, abi.encode(lo, hi, int256(uint256(liquidity)))));
    }

    /// @notice Remove the whole full-range position and send both currencies (and any HYPE
    ///         left over) to the owner.
    function exit(PoolKey calldata sister) external onlyOwner {
        int24 lo = TickMath.minUsableTick(sister.tickSpacing);
        int24 hi = TickMath.maxUsableTick(sister.tickSpacing);
        uint128 L = pm.getPositionLiquidity(sister.toId(), Position.calculatePositionKey(address(this), lo, hi, bytes32(0)));
        if (L > 0) pm.unlock(abi.encode(Op.Modify, sister, abi.encode(lo, hi, -int256(uint256(L)))));
        for (uint256 i; i < 2; i++) {
            Currency c = i == 0 ? sister.currency0 : sister.currency1;
            if (c.isAddressZero()) continue;
            uint256 b = _bal(c);
            if (b > 0) IERC20(Currency.unwrap(c)).safeTransfer(owner, b);
        }
        if (address(this).balance > 0) {
            (bool ok,) = owner.call{value: address(this).balance}("");
            require(ok, "send");
        }
    }

    /// @notice Send native HYPE (token = 0) or an ERC-20 from this contract to the owner.
    function withdraw(address token, uint256 amount) external onlyOwner {
        if (token == address(0)) {
            (bool ok,) = owner.call{value: amount}("");
            require(ok, "send");
        } else {
            IERC20(token).safeTransfer(owner, amount);
        }
    }

    /// @inheritdoc IUnlockCallback
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(pm)) revert NotPM();
        (Op op, PoolKey memory key, bytes memory args) = abi.decode(data, (Op, PoolKey, bytes));
        BalanceDelta d;
        uint256 out;
        if (op == Op.Swap) {
            (bool z, uint256 amountIn) = abi.decode(args, (bool, uint256));
            d = pm.swap(key, SwapParams(z, -int256(amountIn), z ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), "");
            int128 x = z ? d.amount1() : d.amount0();
            out = x > 0 ? uint256(uint128(x)) : 0;
        } else if (op == Op.Nudge) {
            (bool z, uint256 amountIn, uint160 limit) = abi.decode(args, (bool, uint256, uint160));
            d = pm.swap(key, SwapParams(z, -int256(amountIn), limit), "");
        } else {
            (int24 lo, int24 hi, int256 delta) = abi.decode(args, (int24, int24, int256));
            (d,) = pm.modifyLiquidity(key, ModifyLiquidityParams(lo, hi, delta, bytes32(0)), "");
        }
        _settle(key.currency0, d.amount0());
        _settle(key.currency1, d.amount1());
        return abi.encode(out);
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
