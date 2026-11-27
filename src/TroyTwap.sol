// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";

import {TroyGate} from "./TroyGate.sol";
import {ICoreCallback, ICoreRead, ICoreBridge} from "./interfaces/IElysiumCore.sol";

/// @title TroyTwap
/// @notice Cross-venue TWAP for one market (a base asset that trades in an Elysium v4 pool AND
///         on HyperCore, against a USD quote token). A user deposits a large order and splits it
///         into slices. On each slice:
///           1. read HyperCore's average fill price for the slice (book depth included)
///           2. swap in the Elysium pool, but only down to the better of HyperCore's all-in
///              price and the user's limit: the pool takes every unit it can do cheaper
///           3. send what is left to HyperCore as an IOC order through TroyGate (mandate
///              checks + Troy's builder fee), if HyperCore is within the user's limit
///         Pool fills reach the user in the same transaction. HyperCore fills arrive later via
///         the gate's callback; unfilled size goes back into the order.
/// @dev The HyperCore leg needs tokens on HyperCore (ICoreBridge, an assumption: Kinetiq has not
///      published how tokens move). TroyGate's mandate for this contract should cap order size
///      and daily notional; spot buys are withdrawn, so the gate's position counter only grows
///      and its position cap should be set high.
contract TroyTwap is IUnlockCallback, ICoreCallback {
    using SafeERC20 for IERC20;
    using StateLibrary for IPoolManager;
    using PoolIdLibrary for PoolKey;

    struct Order {
        address owner;
        bool buyBase;        // true: spend quote, receive base
        bool open;
        uint32 slicesLeft;
        uint32 interval;     // seconds between slices
        uint40 nextAt;
        uint64 limitPx;      // USD 1e8 per base: max for buys, min for sells
        uint128 remainingIn; // not yet sliced, on Elysium
        uint128 inFlight;    // sent to HyperCore, awaiting result
        uint128 outPool;     // received from the pool
        uint128 outCore;     // received from HyperCore
    }

    struct Pending {
        uint64 orderId;
        uint128 amountIn;
        uint64 sz;
        uint64 px;
    }

    uint8 internal constant TIF_IOC = 3;

    IPoolManager public immutable manager;
    TroyGate public immutable gate;
    ICoreRead public immutable coreRead;
    ICoreBridge public immutable bridge;
    uint32 public immutable asset;     // HyperCore spot asset id of the base
    IERC20 public immutable base;
    IERC20 public immutable quote;
    bool public immutable baseIs0;     // base is currency0 of the pool
    uint256 internal immutable baseUnit;  // token units per 1e-8 base (HyperCore size unit)
    uint256 internal immutable quoteOne;  // 10 ** quote decimals

    PoolKey public poolKey;
    address public admin;
    uint16 public coreCostBps = 5;     // taker + builder fee estimate added to HyperCore's price
    uint16 public bandBps = 30;        // IOC limit band around HyperCore's quote
    uint128 public minCoreIn;          // smallest remainder worth sending to HyperCore

    uint64 public nextId = 1;
    mapping(uint64 => Order) public orders;
    mapping(uint64 nonce => Pending) public pending;

    event Created(uint64 indexed id, address indexed owner, bool buyBase, uint128 amountIn, uint32 slices, uint32 interval, uint64 limitPx);
    event Slice(uint64 indexed id, uint128 slice, uint128 poolIn, uint128 poolOut, uint128 coreIn, uint64 nonce, uint64 corePx);
    event CoreSettled(uint64 indexed id, uint64 indexed nonce, uint64 filledSz, uint128 out, uint128 refund);
    event Closed(uint64 indexed id, uint128 refund);
    event ParamsSet(uint16 coreCostBps, uint16 bandBps, uint128 minCoreIn);

    error NotOwner();
    error NotAdmin();
    error NotGate();
    error NotManager();
    error Closed_();
    error TooEarly();
    error BadOrder();

    /// @param _manager the Uniswap v4 PoolManager
    /// @param _gate the TroyGate HyperCore orders go through
    /// @param _bridge moves tokens between this contract and its HyperCore account
    /// @param _key the Elysium pool for the market
    /// @param _asset HyperCore spot asset id of the base
    /// @param _baseIs0 whether the base is the pool's currency0
    /// @param baseDecimals decimals of the base token (at least 8)
    /// @param quoteDecimals decimals of the quote token
    constructor(
        IPoolManager _manager,
        TroyGate _gate,
        ICoreBridge _bridge,
        PoolKey memory _key,
        uint32 _asset,
        bool _baseIs0,
        uint8 baseDecimals,
        uint8 quoteDecimals
    ) {
        manager = _manager;
        gate = _gate;
        coreRead = _gate.coreRead();
        bridge = _bridge;
        poolKey = _key;
        asset = _asset;
        baseIs0 = _baseIs0;
        base = IERC20(Currency.unwrap(_baseIs0 ? _key.currency0 : _key.currency1));
        quote = IERC20(Currency.unwrap(_baseIs0 ? _key.currency1 : _key.currency0));
        baseUnit = 10 ** (baseDecimals - 8);
        quoteOne = 10 ** quoteDecimals;
        admin = msg.sender;
    }

    // ---------------------------------------------------------------- orders

    /// @notice Deposit `amountIn` and open an order cut into `slices`, one every `interval` seconds.
    /// @param buyBase true: spend quote for base; false: sell base for quote
    /// @param limitPx USD 1e8 per base: the most a buy pays, the least a sell accepts
    /// @return id the order id
    function create(bool buyBase, uint128 amountIn, uint32 slices, uint32 interval, uint64 limitPx)
        external
        returns (uint64 id)
    {
        if (amountIn == 0 || slices == 0 || limitPx == 0) revert BadOrder();
        (buyBase ? quote : base).safeTransferFrom(msg.sender, address(this), amountIn);
        id = nextId++;
        orders[id] = Order({
            owner: msg.sender, buyBase: buyBase, open: true, slicesLeft: slices, interval: interval,
            nextAt: uint40(block.timestamp), limitPx: limitPx, remainingIn: amountIn, inFlight: 0, outPool: 0, outCore: 0
        });
        emit Created(id, msg.sender, buyBase, amountIn, slices, interval, limitPx);
    }

    /// @notice Stop the order and return what has not been sliced. In-flight HyperCore size
    ///         settles later and goes straight to the owner.
    function cancel(uint64 id) external {
        Order storage o = orders[id];
        if (o.owner != msg.sender) revert NotOwner();
        _close(id, o);
    }

    /// @notice Anyone can run a due slice (Troy runs a keeper; any bot can).
    function execute(uint64 id) external {
        Order storage o = orders[id];
        if (!o.open) revert Closed_();
        if (block.timestamp < o.nextAt) revert TooEarly();

        uint128 slice = o.slicesLeft <= 1 ? o.remainingIn : o.remainingIn / o.slicesLeft;
        o.slicesLeft -= 1;
        o.nextAt = uint40(block.timestamp + o.interval);

        // 1. HyperCore's price for this slice, all costs in
        (uint64 corePx, uint64 coreAllIn) = _coreQuote(o.buyBase, slice);
        bool coreUsable = coreAllIn != 0 && (o.buyBase ? coreAllIn <= o.limitPx : coreAllIn >= o.limitPx);

        // 2. pool first, down to the better of HyperCore and the limit
        uint64 poolLimit = !coreUsable ? o.limitPx : (o.buyBase ? _min(coreAllIn, o.limitPx) : _max(coreAllIn, o.limitPx));
        (uint128 poolIn, uint128 poolOut) = _swapPool(o.buyBase, slice, poolLimit, o.owner);
        o.remainingIn -= poolIn;
        o.outPool += poolOut;

        // 3. the rest to HyperCore
        uint128 rest = slice - poolIn;
        uint64 nonce;
        if (coreUsable && rest > 0 && rest >= minCoreIn) {
            nonce = _sendToCore(id, o, rest, corePx);
        }
        emit Slice(id, slice, poolIn, poolOut, nonce == 0 ? 0 : rest, nonce, corePx);

        if (o.slicesLeft == 0) _close(id, o);
    }

    // ----------------------------------------------------------- HyperCore leg

    function _coreQuote(bool buyBase, uint128 slice) internal view returns (uint64 px, uint64 allIn) {
        uint64 mark;
        try coreRead.markPx(asset) returns (uint64 m) { mark = m; } catch { return (0, 0); }
        if (mark == 0) return (0, 0);
        uint64 sz = buyBase ? _quoteToSz(slice, mark) : uint64(slice / baseUnit);
        if (sz == 0) return (0, 0);
        try coreRead.quoteImpact(asset, buyBase, sz) returns (uint64 q) { px = q; } catch { return (0, 0); }
        if (px == 0) return (0, 0);
        allIn = buyBase ? uint64(uint256(px) * (10_000 + coreCostBps) / 10_000) : uint64(uint256(px) * (10_000 - coreCostBps) / 10_000);
    }

    function _sendToCore(uint64 id, Order storage o, uint128 rest, uint64 corePx) internal returns (uint64 nonce) {
        // IOC limit: HyperCore's quote plus a band, never past the user's limit
        uint64 px = o.buyBase
            ? _min(uint64(uint256(corePx) * (10_000 + bandBps) / 10_000), o.limitPx)
            : _max(uint64(uint256(corePx) * (10_000 - bandBps) / 10_000), o.limitPx);
        // size at the limit price, so a buy can never spend more than `rest`
        uint64 sz = o.buyBase ? _quoteToSz(rest, px) : uint64(rest / baseUnit);
        if (sz == 0) return 0;
        IERC20 tokenIn = o.buyBase ? quote : base;
        tokenIn.forceApprove(address(bridge), rest);
        bridge.toCore(address(tokenIn), rest);
        try gate.submitOrder(asset, o.buyBase, px, sz, false, TIF_IOC) returns (uint64 n) {
            nonce = n;
        } catch {}
        if (nonce == 0) {
            // gate refused or halted: bring the tokens back, they stay in the order
            bridge.fromCore(address(tokenIn), rest, address(this));
            return 0;
        }
        o.remainingIn -= rest;
        o.inFlight += rest;
        pending[nonce] = Pending(id, rest, sz, px);
    }

    /// @inheritdoc ICoreCallback
    /// @dev result = abi.encode(uint64 filledSz[, uint64 avgPx]). Without avgPx the limit price
    ///      is assumed, which can only over-count what was spent (the refund is conservative).
    function onCoreResult(uint64 nonce, bool ok, bytes calldata result) external {
        if (msg.sender != address(gate)) revert NotGate();
        Pending memory pd = pending[nonce];
        if (pd.orderId == 0) return;
        delete pending[nonce];
        Order storage o = orders[pd.orderId];

        uint64 filled;
        uint64 avgPx = pd.px;
        if (ok && result.length >= 32) {
            filled = abi.decode(result[:32], (uint64));
            if (result.length >= 64) {
                uint64 a = abi.decode(result[32:64], (uint64));
                if (a != 0) avgPx = a;
            }
        }
        if (filled > pd.sz) filled = pd.sz;

        uint128 out;
        uint128 spent;
        if (o.buyBase) {
            out = uint128(uint256(filled) * baseUnit);
            spent = uint128(_szToQuote(filled, avgPx));
        } else {
            out = uint128(_szToQuote(filled, avgPx));
            spent = uint128(uint256(filled) * baseUnit);
        }
        if (spent > pd.amountIn) spent = pd.amountIn;
        uint128 refund = pd.amountIn - spent;
        o.inFlight -= pd.amountIn;
        o.outCore += out;

        if (out > 0) bridge.fromCore(address(o.buyBase ? base : quote), out, o.owner);
        if (refund > 0) {
            if (o.open) {
                bridge.fromCore(address(o.buyBase ? quote : base), refund, address(this));
                o.remainingIn += refund;
            } else {
                bridge.fromCore(address(o.buyBase ? quote : base), refund, o.owner);
            }
        }
        emit CoreSettled(pd.orderId, nonce, filled, out, refund);
    }

    // ------------------------------------------------------------- pool leg

    function _swapPool(bool buyBase, uint128 amountIn, uint64 limitPx, address to) internal returns (uint128 spent, uint128 got) {
        bool zeroForOne = buyBase ? !baseIs0 : baseIs0;
        uint160 lim = sqrtPriceAt(limitPx);
        (uint160 cur,,,) = manager.getSlot0(poolKey.toId());
        // pool already past the limit: nothing to do here
        if (zeroForOne ? lim >= cur : lim <= cur) return (0, 0);
        bytes memory r = manager.unlock(abi.encode(zeroForOne, amountIn, lim, to));
        (spent, got) = abi.decode(r, (uint128, uint128));
    }

    /// @inheritdoc IUnlockCallback
    /// @dev Only reachable from execute(): the PoolManager calls back whoever called unlock.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert NotManager();
        (bool zeroForOne, uint128 amountIn, uint160 lim, address to) = abi.decode(data, (bool, uint128, uint160, address));
        BalanceDelta d = manager.swap(poolKey, SwapParams(zeroForOne, -int256(uint256(amountIn)), lim), "");
        int128 a0 = d.amount0();
        int128 a1 = d.amount1();
        (Currency payC, Currency getC) = zeroForOne ? (poolKey.currency0, poolKey.currency1) : (poolKey.currency1, poolKey.currency0);
        uint128 pay = uint128(-(zeroForOne ? a0 : a1));
        uint128 got = uint128(zeroForOne ? a1 : a0);
        if (pay > 0) {
            manager.sync(payC);
            IERC20(Currency.unwrap(payC)).safeTransfer(address(manager), pay);
            manager.settle();
        }
        if (got > 0) manager.take(getC, to, got);
        return abi.encode(pay, got);
    }

    /// @notice USD 1e8 per base -> pool sqrtPriceX96, clamped to the valid range.
    function sqrtPriceAt(uint64 px) public view returns (uint160) {
        uint256 baseOne = baseUnit * 1e8;
        uint256 ratioX192 = baseIs0
            ? FullMath.mulDiv(uint256(px) * quoteOne, 1 << 192, 1e8 * baseOne)
            : FullMath.mulDiv(1e8 * baseOne, 1 << 192, uint256(px) * quoteOne);
        uint256 s = Math.sqrt(ratioX192);
        if (s <= TickMath.MIN_SQRT_PRICE) return TickMath.MIN_SQRT_PRICE + 1;
        if (s >= TickMath.MAX_SQRT_PRICE) return TickMath.MAX_SQRT_PRICE - 1;
        return uint160(s);
    }

    /// @notice The full state of an order.
    function getOrder(uint64 id) external view returns (Order memory) {
        return orders[id];
    }

    // ---------------------------------------------------------------- helpers

    function _close(uint64 id, Order storage o) internal {
        if (!o.open) return;
        o.open = false;
        uint128 r = o.remainingIn;
        o.remainingIn = 0;
        if (r > 0) (o.buyBase ? quote : base).safeTransfer(o.owner, r);
        emit Closed(id, r);
    }

    function _quoteToSz(uint256 quoteAmt, uint64 px) internal view returns (uint64) {
        // quote units -> USD 1e8 -> base size 1e8
        return uint64(FullMath.mulDiv(quoteAmt, 1e16, quoteOne * px));
    }

    function _szToQuote(uint64 sz, uint64 px) internal view returns (uint256) {
        return FullMath.mulDiv(uint256(sz) * px, quoteOne, 1e16);
    }

    function _min(uint64 a, uint64 b) internal pure returns (uint64) { return a < b ? a : b; }
    function _max(uint64 a, uint64 b) internal pure returns (uint64) { return a > b ? a : b; }

    // ------------------------------------------------------------------ admin

    /// @notice Admin drops the gate mandate written for this contract (see TroyGate.release), so
    ///         a mandate a stranger wrote first can be replaced.
    function releaseMandate() external {
        if (msg.sender != admin) revert NotAdmin();
        gate.release();
    }

    /// @notice Admin tunes the HyperCore cost estimate, the IOC band and the smallest remainder
    ///         worth sending to HyperCore.
    function setParams(uint16 _coreCostBps, uint16 _bandBps, uint128 _minCoreIn) external {
        if (msg.sender != admin) revert NotAdmin();
        coreCostBps = _coreCostBps;
        bandBps = _bandBps;
        minCoreIn = _minCoreIn;
        emit ParamsSet(_coreCostBps, _bandBps, _minCoreIn);
    }
}
