// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {BaseHook} from "./hooks/BaseHook.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {FixedPoint96} from "v4-core/src/libraries/FixedPoint96.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {BalanceDelta, BalanceDeltaLibrary} from "v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";

import {TroyGate} from "./TroyGate.sol";
import {ICoreCallback, ICoreRead} from "./interfaces/IElysiumCore.sol";

/// @title TroyHedgeHook
/// @notice Troy Pools: a HYPE pool whose HYPE exposure is shorted on HyperCore, so LPs earn
///         swap fees without carrying HYPE's price. After every swap or liquidity change the
///         hook measures the HYPE the pool holds and, if the hedge has drifted past a
///         threshold, sends a corrective order through TroyGate.
/// @dev Full-range liquidity only, so pool HYPE = L * 2^96 / sqrtP (HYPE as currency0) or
///      L * sqrtP / 2^96 (HYPE as currency1). Hedge orders never block a swap: a mandate
///      breach or a gate error is caught and logged. Fills are asynchronous; the hedge
///      counts confirmed fills plus in-flight size so it never double-orders.
contract TroyHedgeHook is BaseHook, ICoreCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint8 internal constant TIF_IOC = 3;

    TroyGate public immutable gate;
    ICoreRead public immutable coreRead;
    uint32 public immutable asset;          // HyperCore perp asset id for HYPE
    bool public immutable hedgeIsCurrency0; // which pool side is HYPE
    uint256 public immutable unitScale;     // token units per 1e-8 HYPE (1e10 for 18 decimals)

    address public owner;
    uint16 public thresholdBps = 200;       // rehedge when off target by 2%
    uint64 public minOrderSz = 1e8;         // 1 HYPE
    uint32 public cooldown = 2;             // seconds between hedge orders
    uint16 public slippageBps = 50;         // IOC limit price band around mark

    /// @notice The one pool this hook hedges, named once by the owner (see setPool).
    PoolId public poolId;
    bool public poolSet;

    int64 public hedge;                     // confirmed HyperCore position, 1e8 (negative = short)
    int64 public pending;                   // in-flight signed size, 1e8
    uint64 public lastOrderAt;
    mapping(uint64 nonce => int64 signedSz) public inflight;

    event HedgeOrder(uint64 indexed nonce, int64 signedSz, int64 target);
    event HedgeSkipped(bytes reason);
    event HedgeFilled(uint64 indexed nonce, int64 filled, int64 hedge);
    event PoolSet(PoolId indexed id);
    event ParamsSet(uint16 thresholdBps, uint64 minOrderSz, uint32 cooldown, uint16 slippageBps);

    error OnlyFullRange();
    error NotGate();
    error NotOwner();
    error OnlySelf();
    error WrongPool();
    error PoolAlreadySet();
    error BadParams();

    /// @param _pm the Uniswap v4 PoolManager
    /// @param _gate the TroyGate hedge orders go through
    /// @param _asset HyperCore perp asset id of the hedged token
    /// @param _hedgeIsCurrency0 whether the hedged token is the pool's currency0
    /// @param _tokenDecimals decimals of the hedged token (at least 8)
    /// @param _owner names the pool and tunes the parameters
    constructor(
        IPoolManager _pm,
        TroyGate _gate,
        uint32 _asset,
        bool _hedgeIsCurrency0,
        uint8 _tokenDecimals,
        address _owner
    ) BaseHook(_pm) {
        gate = _gate;
        coreRead = _gate.coreRead();
        asset = _asset;
        hedgeIsCurrency0 = _hedgeIsCurrency0;
        unitScale = 10 ** (_tokenDecimals - 8);
        owner = _owner;
    }

    /// @inheritdoc BaseHook
    function getHookPermissions() public pure override returns (Hooks.Permissions memory p) {
        p.beforeAddLiquidity = true;
        p.afterAddLiquidity = true;
        p.afterRemoveLiquidity = true;
        p.afterSwap = true;
    }

    // ------------------------------------------------------------ callbacks

    /// @dev Full-range positions only: the hedge maths assumes it.
    function beforeAddLiquidity(address, PoolKey calldata key, ModifyLiquidityParams calldata params, bytes calldata)
        external
        view
        override
        onlyPoolManager
        returns (bytes4)
    {
        if (
            params.tickLower != TickMath.minUsableTick(key.tickSpacing)
                || params.tickUpper != TickMath.maxUsableTick(key.tickSpacing)
        ) revert OnlyFullRange();
        return BaseHook.beforeAddLiquidity.selector;
    }

    /// @dev Rehedges after liquidity is added.
    function afterAddLiquidity(
        address,
        PoolKey calldata key,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external override onlyPoolManager returns (bytes4, BalanceDelta) {
        _tryRebalance(key);
        return (BaseHook.afterAddLiquidity.selector, BalanceDeltaLibrary.ZERO_DELTA);
    }

    /// @dev Rehedges after liquidity is removed. Can never block the removal.
    function afterRemoveLiquidity(
        address,
        PoolKey calldata key,
        ModifyLiquidityParams calldata,
        BalanceDelta,
        BalanceDelta,
        bytes calldata
    ) external override onlyPoolManager returns (bytes4, BalanceDelta) {
        _tryRebalance(key);
        return (BaseHook.afterRemoveLiquidity.selector, BalanceDeltaLibrary.ZERO_DELTA);
    }

    /// @dev Rehedges after a swap. Can never block the swap.
    function afterSwap(address, PoolKey calldata key, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, int128)
    {
        _tryRebalance(key);
        return (BaseHook.afterSwap.selector, 0);
    }

    /// @notice Anyone can poke a rehedge of the hook's pool, e.g. after a missed fill.
    function rebalance(PoolKey calldata key) external {
        if (!_isPool(key)) revert WrongPool();
        _rebalance(key);
    }

    /// @dev The rehedge as a self-call, so that nothing in it (a failed read, an overflow at an
    ///      extreme price) can revert a swap or, worse, a liquidity removal.
    function rebalanceFromHook(PoolKey calldata key) external {
        if (msg.sender != address(this)) revert OnlySelf();
        _rebalance(key);
    }

    function _tryRebalance(PoolKey calldata key) internal {
        // other pools may be created with this hook; only the named pool moves the hedge
        if (!_isPool(key)) return;
        try this.rebalanceFromHook(key) {} catch (bytes memory reason) {
            emit HedgeSkipped(reason);
        }
    }

    function _isPool(PoolKey calldata key) internal view returns (bool) {
        return poolSet && PoolId.unwrap(key.toId()) == PoolId.unwrap(poolId);
    }

    // -------------------------------------------------------------- hedging

    /// @notice HYPE held by the pool, in HyperCore size units (1e8).
    function poolHype(PoolKey calldata key) public view returns (uint64) {
        PoolId id = key.toId();
        uint128 L = poolManager.getLiquidity(id);
        if (L == 0) return 0;
        (uint160 sqrtP,,,) = poolManager.getSlot0(id);
        uint256 amt = hedgeIsCurrency0
            ? FullMath.mulDiv(uint256(L), FixedPoint96.Q96, sqrtP)
            : FullMath.mulDiv(uint256(L), sqrtP, FixedPoint96.Q96);
        return uint64(amt / unitScale);
    }

    /// @return target signed hedge (negative = short) and the order that would close the gap
    function quote(PoolKey calldata key) public view returns (int64 target, int64 gap) {
        target = -int64(poolHype(key));
        gap = target - (hedge + pending);
    }

    function _rebalance(PoolKey calldata key) internal {
        (int64 target, int64 gap) = quote(key);
        uint64 size = uint64(gap < 0 ? -gap : gap);
        if (size < minOrderSz) return;
        uint64 base = uint64(target < 0 ? -target : target);
        if (base > 0 && uint256(size) * 10_000 < uint256(base) * thresholdBps) return;
        if (lastOrderAt != 0 && block.timestamp < lastOrderAt + cooldown) return;

        uint64 mark = coreRead.markPx(asset);
        if (mark == 0) {
            emit HedgeSkipped("no mark");
            return;
        }
        bool isBuy = gap > 0; // buying covers part of the short
        uint256 band = (uint256(mark) * slippageBps) / 10_000;
        uint256 limit = isBuy ? uint256(mark) + band : uint256(mark) - band;
        uint64 px = limit > type(uint64).max ? type(uint64).max : uint64(limit);

        try gate.submitOrder(asset, isBuy, px, size, isBuy, TIF_IOC) returns (uint64 nonce) {
            if (nonce == 0) {
                emit HedgeSkipped("halted");
                return;
            }
            inflight[nonce] = gap;
            pending += gap;
            lastOrderAt = uint64(block.timestamp);
            emit HedgeOrder(nonce, gap, target);
        } catch (bytes memory reason) {
            emit HedgeSkipped(reason);
        }
    }

    /// @inheritdoc ICoreCallback
    function onCoreResult(uint64 nonce, bool ok, bytes calldata result) external {
        if (msg.sender != address(gate)) revert NotGate();
        int64 want = inflight[nonce];
        if (want == 0) return;
        delete inflight[nonce];
        pending -= want;
        uint64 filled = ok && result.length >= 32 ? abi.decode(result, (uint64)) : 0;
        uint64 cap = uint64(want < 0 ? -want : want);
        if (filled > cap) filled = cap;
        int64 signedFill = want < 0 ? -int64(filled) : int64(filled);
        hedge += signedFill;
        emit HedgeFilled(nonce, signedFill, hedge);
    }

    // ---------------------------------------------------------------- admin

    /// @notice Owner names the pool this hook hedges. Once: the hedge target must not be movable.
    function setPool(PoolKey calldata key) external {
        if (msg.sender != owner) revert NotOwner();
        if (poolSet) revert PoolAlreadySet();
        if (address(key.hooks) != address(this)) revert WrongPool();
        poolId = key.toId();
        poolSet = true;
        emit PoolSet(poolId);
    }

    /// @notice Owner tunes the rehedge threshold, minimum order, cooldown and IOC price band.
    function setParams(uint16 _thresholdBps, uint64 _minOrderSz, uint32 _cooldown, uint16 _slippageBps) external {
        if (msg.sender != owner) revert NotOwner();
        if (_thresholdBps > 10_000 || _slippageBps > 1_000) revert BadParams();
        thresholdBps = _thresholdBps;
        minOrderSz = _minOrderSz;
        cooldown = _cooldown;
        slippageBps = _slippageBps;
        emit ParamsSet(_thresholdBps, _minOrderSz, _cooldown, _slippageBps);
    }

    /// @notice Owner drops the gate mandate written for this hook (see TroyGate.release), so a
    ///         mandate a stranger wrote first can be replaced.
    function releaseMandate() external {
        if (msg.sender != owner) revert NotOwner();
        gate.release();
    }
}
