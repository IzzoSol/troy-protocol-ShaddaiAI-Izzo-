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

/// @notice The part of HermesHook the wallet uses.
interface IHermes {
    /// @notice Register `sister` as the sister pool of `main` (see HermesHook.register).
    function register(PoolKey calldata sister, PoolKey calldata main, bool quoteIs0) external;
    /// @notice The registration of a sister pool (see HermesHook.sisters).
    function sisters(PoolId id) external view returns (PoolKey memory main, bool quoteIs0, bool set);
}

/// @title TroyLiquidity
/// @notice A minimal owner-only wallet for Uniswap v4 positions. Only the owner can swap, add,
///         remove or withdraw. Positions are held by this contract (salt 0) and nobody else can
///         touch them. Funds sit in this contract between steps; `withdraw` sends them out.
contract TroyLiquidity is IUnlockCallback {
    using SafeERC20 for IERC20;
    using CurrencyLibrary for Currency;
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    IPoolManager public immutable pm;
    address public immutable owner;

    enum Op { Swap, Modify, Nudge }

    error NotOwner();
    error NotPM();
    error Slippage();
    error Expired();
    error NotRegistered();   // the sister pool is not registered to this main pool
    error PriceMismatch();   // the sister pool's price is too far from the main pool's

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @dev payable: the website deploys and funds the wallet in one transaction
    constructor(IPoolManager _pm, address _owner) payable {
        pm = _pm;
        owner = _owner;
    }

    /// @notice Accepts native HYPE (funding, and HYPE taken out of the PoolManager).
    receive() external payable {}

    /// @notice Exact-input swap paid from this contract's balance; output stays here.
    function swap(PoolKey calldata key, bool zeroForOne, uint256 amountIn, uint256 minOut) external payable onlyOwner returns (uint256 out) {
        bytes memory r = pm.unlock(abi.encode(Op.Swap, key, abi.encode(zeroForOne, amountIn)));
        out = abi.decode(r, (uint256));
        if (out < minOut) revert Slippage();
    }

    /// @notice Add (delta > 0) or remove (delta < 0) liquidity; 0 collects fees. Paid from and
    ///         paid into this contract's balance.
    function modify(PoolKey calldata key, int24 lo, int24 hi, int256 delta) external payable onlyOwner {
        pm.unlock(abi.encode(Op.Modify, key, abi.encode(lo, hi, delta)));
    }

    /// @notice One call for the website: join (or, for the owner's own new pool, open) the Hermes
    ///         sister pool next to `main` with the HYPE this wallet holds. Native HYPE must be the
    ///         quote (currency0 = 0). Swaps half into the token in the main pool, then adds
    ///         full-range liquidity from both balances.
    /// @dev    Guards, all checked on-chain so a malicious page or pool cannot get around them:
    ///         - `deadline` stops a held transaction landing later at a worse price;
    ///         - an existing sister must be registered in Hermes to exactly this main pool, so a
    ///           pool someone else registered against a fake or empty main is refused;
    ///         - the sister's price must sit within `maxDevBps` of the main pool's price after our
    ///           swap, so a sister set to a fake price is refused;
    ///         - `minTokenOut` and `minLiquidity` bound the swap and the position.
    function openSister(
        PoolKey calldata main,
        PoolKey calldata sister,
        IHermes hermes,
        uint256 minTokenOut,
        uint128 minLiquidity,
        uint16 maxDevBps,
        uint256 deadline
    ) external onlyOwner returns (uint128 liquidity, uint256 tokenOut) {
        if (block.timestamp > deadline) revert Expired();
        require(main.currency0.isAddressZero() && sister.currency0.isAddressZero(), "HYPE pools only");
        require(Currency.unwrap(main.currency1) == Currency.unwrap(sister.currency1), "pair");
        (uint160 sp,,,) = pm.getSlot0(sister.toId());
        if (sp != 0) _checkRegistered(main, sister, hermes);
        tokenOut = abi.decode(pm.unlock(abi.encode(Op.Swap, main, abi.encode(true, address(this).balance / 2))), (uint256));
        if (tokenOut < minTokenOut) revert Slippage();
        (uint160 mp,,,) = pm.getSlot0(main.toId());
        if (sp == 0) {
            hermes.register(sister, main, true);
            pm.initialize(sister, mp);
            sp = mp;
        } else {
            sp = _nudge(sister, sp, mp);
            _checkBand(sp, mp, maxDevBps);
        }
        liquidity = _addFullRange(sister, sp);
        if (liquidity < minLiquidity) revert Slippage();
    }

    /// @dev Brings an existing sister pool to the main pool's price before we add to it.
    ///      With liquidity: a dust swap, which makes Hermes capture the gap (cashback to tx.origin).
    ///      No liquidity at the current price: a swap with the main price as its limit. Through
    ///      empty ticks that is free. If someone parked a position between the two prices, the
    ///      swap trades through it with up to half of this wallet's balance; every unit trades
    ///      at a better price than the main pool's, so parking a position there cannot block
    ///      the wallet and costs whoever parked it.
    function _nudge(PoolKey calldata sister, uint160 sp, uint160 mp) internal returns (uint160) {
        if (pm.getLiquidity(sister.toId()) == 0) {
            if (sp != mp) {
                bool zeroForOne = sp > mp;
                uint256 budget = (zeroForOne ? address(this).balance : IERC20(Currency.unwrap(sister.currency1)).balanceOf(address(this))) / 2;
                pm.unlock(abi.encode(Op.Nudge, sister, abi.encode(zeroForOne, budget == 0 ? 1 : budget, mp)));
            }
        } else {
            pm.unlock(abi.encode(Op.Nudge, sister, abi.encode(true, uint256(1e12), TickMath.MIN_SQRT_PRICE + 1)));
        }
        (sp,,,) = pm.getSlot0(sister.toId());
        return sp;
    }

    function _checkRegistered(PoolKey calldata main, PoolKey calldata sister, IHermes hermes) internal view {
        (PoolKey memory reg, bool quoteIs0, bool set) = hermes.sisters(sister.toId());
        if (!set || !quoteIs0 || PoolId.unwrap(reg.toId()) != PoolId.unwrap(main.toId())) revert NotRegistered();
    }

    /// @dev price = sqrtP^2, so a price band of maxDevBps is about maxDevBps / 2 on sqrtP
    function _checkBand(uint160 sp, uint160 mp, uint16 maxDevBps) internal pure {
        uint256 band = 10_000 + uint256(maxDevBps) / 2;
        if (uint256(sp) * 10_000 > uint256(mp) * band || uint256(mp) * 10_000 > uint256(sp) * band) revert PriceMismatch();
    }

    function _addFullRange(PoolKey calldata sister, uint160 sp) internal returns (uint128 liquidity) {
        int24 lo = TickMath.minUsableTick(sister.tickSpacing);
        int24 hi = TickMath.maxUsableTick(sister.tickSpacing);
        uint256 h = address(this).balance * 98 / 100;
        uint256 t = IERC20(Currency.unwrap(sister.currency1)).balanceOf(address(this)) * 98 / 100;
        liquidity = LiquidityAmounts.getLiquidityForAmounts(sp, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), h, t);
        if (liquidity == 0) revert Slippage();
        pm.unlock(abi.encode(Op.Modify, sister, abi.encode(lo, hi, int256(uint256(liquidity)))));
    }

    /// @notice Remove the whole full-range position from `sister` and send everything this
    ///         wallet holds (HYPE and the token) to the owner.
    function exit(PoolKey calldata sister) external onlyOwner {
        int24 lo = TickMath.minUsableTick(sister.tickSpacing);
        int24 hi = TickMath.maxUsableTick(sister.tickSpacing);
        uint128 L = pm.getPositionLiquidity(sister.toId(), Position.calculatePositionKey(address(this), lo, hi, bytes32(0)));
        if (L > 0) pm.unlock(abi.encode(Op.Modify, sister, abi.encode(lo, hi, -int256(uint256(L)))));
        uint256 t = IERC20(Currency.unwrap(sister.currency1)).balanceOf(address(this));
        if (t > 0) IERC20(Currency.unwrap(sister.currency1)).safeTransfer(owner, t);
        (bool ok,) = owner.call{value: address(this).balance}("");
        require(ok, "send");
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
    /// @dev Only reachable from this contract's owner-only functions: the PoolManager calls
    ///      back whoever called unlock.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(pm)) revert NotPM();
        (Op op, PoolKey memory key, bytes memory args) = abi.decode(data, (Op, PoolKey, bytes));
        BalanceDelta d;
        uint256 out;
        if (op == Op.Swap) {
            (bool z, uint256 amountIn) = abi.decode(args, (bool, uint256));
            d = pm.swap(key, SwapParams(z, -int256(amountIn), z ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), "");
            int128 o = z ? d.amount1() : d.amount0();
            out = o > 0 ? uint256(uint128(o)) : 0;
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
