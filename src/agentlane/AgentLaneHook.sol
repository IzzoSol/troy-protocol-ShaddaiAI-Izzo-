// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {BaseHook} from "../hooks/BaseHook.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {LPFeeLibrary} from "v4-core/src/libraries/LPFeeLibrary.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/src/types/BeforeSwapDelta.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";

/// @notice The one read the lane needs from Troy Mandates: whether an address is an account the
///         factory itself deployed. `MandateFactory.isAccount` is written only inside `create()`.
interface IMandateRegistry {
    function isAccount(address account) external view returns (bool);
}

/// @notice The one read the lane needs from Troy Oracle (PoseidonFeed): Hyperliquid's oracle
///         price, 1e8 USD, 0 once the tick is older than the feed's maxAge (30 s).
interface ILaneOracle {
    function oraclePx(uint32 asset) external view returns (uint64);
}

/// @title AgentLaneHook (Troy agent lane)
/// @notice A dynamic-fee hook with a cheaper lane for swaps sent by Troy Mandates accounts.
///
///         1. AGENT LANE. A swap whose `sender` is a genuine Troy Mandates account (an account
///            the pinned MandateFactory deployed, checked with `isAccount`) pays `agentFee`
///            instead of `baseFee`, e.g. 0.15% instead of 0.30%. Such flow comes from an agent
///            trading a user's funds inside onchain limits (allowlisted pools, per-trade and
///            daily caps, slippage vs Troy Oracle), not from a searcher.
///         2. GAP PROTECTION FOR EVERYONE. When Troy Oracle's Hyperliquid price and the pool's
///            price differ, the swap that trades the pool back toward the oracle is arbitrage of
///            a stale price. Beyond the base fee (and `calmBps`) that swap pays the full `baseFee`
///            plus `captureBps` of the gap beyond it, whoever sends it. The agent discount never
///            applies to a swap that closes a gap wider than `agentFee` itself, so nobody can
///            use the lane to close a gap the lane's fee would leave profitable.
///         3. ORACLE GUARD (optional, off by default). With `guardBps` set, a swap that leaves
///            the pool more than `guardBps` away from the oracle AND further away than it found
///            it reverts. Swaps that bring the pool back are always allowed, so the pool can
///            follow a fast market. This bounds how far anyone can push the pool for a sandwich.
///         A stale or missing oracle price means: everyone pays `baseFee`, no surcharge, no
///         discount, no guard. A dead feed never blocks a swap and never opens a cheap lane.
///         Troy's cut: `cutBps` (at most 20%) of the SURCHARGE only, never of the base fee,
///         taken in afterSwap from the unspecified side as ERC-6909 claims. LPs keep the rest.
/// @dev Pools must use LPFeeLibrary.DYNAMIC_FEE_FLAG and be configured by the owner before they
///      are initialised. On a live pool, a config that can only lower fees or loosen the guard
///      applies at once; anything else waits CONFIG_DELAY and can then be applied by anyone.
contract AgentLaneHook is BaseHook {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using CurrencyLibrary for Currency;

    struct Config {
        uint32 asset;      // Troy Oracle asset id of the priced side (HYPE = 159)
        bool baseIs0;      // the priced asset is currency0 (else currency1); the other side is USD
        uint8 dec0;
        uint8 dec1;
        uint24 baseFee;    // pips (3000 = 0.30%), paid by everyone outside the agent lane
        uint24 agentFee;   // pips (1500 = 0.15%), paid by verified mandate accounts; <= baseFee
        uint24 maxFee;     // pips, cap on base + surcharge
        uint16 calmBps;    // a gap at or below this is noise: no surcharge
        uint16 captureBps; // share of the gap beyond the base fee charged to the trade closing it
        uint16 guardBps;   // 0 = off; else max post-swap distance from the oracle a swap may widen to
    }

    uint256 internal constant READ_GAS = 50_000;
    bytes32 internal constant CTX_SLOT = keccak256("troy.agentlane.swap.context");

    /// @notice Hard bounds no owner can exceed.
    uint16 public constant MAX_CUT_BPS = 2000;        // Troy keeps at most 20% of the surcharge
    uint16 public constant MAX_CAPTURE_BPS = 9000;    // the closing trade always nets >= 10% of the excess
    uint24 public constant HARD_MAX_BASE_FEE = 10_000; // 1%
    uint24 public constant HARD_MAX_FEE = 100_000;     // 10%
    uint16 public constant MAX_CALM_BPS = 500;
    uint16 public constant MIN_GUARD_BPS = 50;         // a guard tighter than 0.5% would freeze normal trading
    uint16 public constant MAX_GUARD_BPS = 5000;
    uint32 public constant CONFIG_DELAY = 1 days;

    /// @notice Troy Mandates factory whose accounts get the agent lane. Fixed for life.
    IMandateRegistry public immutable registry;
    /// @notice Troy Oracle (PoseidonFeed). Fixed for life.
    ILaneOracle public immutable oracle;

    address public owner;
    address public treasury;
    uint16 public cutBps;
    mapping(PoolId => uint40) public pendingConfigAt;
    mapping(PoolId => Config) internal _configs;
    mapping(PoolId => Config) internal _pendingConfigs;

    /// @param gapBps oracle vs pool before the swap, + = pool cheaper than the oracle
    event LaneFee(PoolId indexed id, address indexed sender, bool agent, int256 gapBps, uint24 fee);
    event ProtocolCut(PoolId indexed id, Currency currency, uint256 amount);
    event Configured(PoolId indexed id, Config cfg);
    event ConfigScheduled(PoolId indexed id, Config cfg, uint40 applyAt);
    event ConfigCancelled(PoolId indexed id);
    event TreasurySet(address treasury, uint16 cutBps);
    event OwnerSet(address owner);

    error NotOwner();
    error NotConfigured();
    error NotDynamicFee();
    error BadConfig();
    error PoolIsLive();
    error NothingScheduled();
    error TooEarly();
    /// @param gapAfterBps where the swap would have left the pool vs the oracle
    error OracleGuard(int256 gapAfterBps);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @param _pm the Uniswap v4 PoolManager
    /// @param _registry the Troy Mandates factory (live: 0x6f04...5E46 on Elysium)
    /// @param _oracle Troy Oracle (live: PoseidonFeed 0x289e...dB22)
    /// @param _owner configures pools
    /// @param _treasury receives Troy's cut as ERC-6909 claims (zero = no cut)
    /// @param _cutBps Troy's share of the surcharge, at most MAX_CUT_BPS
    constructor(
        IPoolManager _pm,
        IMandateRegistry _registry,
        ILaneOracle _oracle,
        address _owner,
        address _treasury,
        uint16 _cutBps
    ) BaseHook(_pm) {
        if (_cutBps > MAX_CUT_BPS || address(_registry) == address(0) || address(_oracle) == address(0)) {
            revert BadConfig();
        }
        registry = _registry;
        oracle = _oracle;
        owner = _owner;
        treasury = _treasury;
        cutBps = _cutBps;
        emit OwnerSet(_owner);
        emit TreasurySet(_treasury, _cutBps);
    }

    /// @inheritdoc BaseHook
    function getHookPermissions() public pure override returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeSwap = true;
        p.afterSwap = true;
        p.afterSwapReturnDelta = true;
    }

    // ---------------------------------------------------------------- config

    function _check(Config memory c) internal pure {
        if (
            c.maxFee == 0 || c.agentFee > c.baseFee || c.baseFee > c.maxFee || c.baseFee > HARD_MAX_BASE_FEE
                || c.maxFee > HARD_MAX_FEE || c.captureBps > MAX_CAPTURE_BPS || c.calmBps > MAX_CALM_BPS
                || (c.guardBps != 0 && (c.guardBps < MIN_GUARD_BPS || c.guardBps > MAX_GUARD_BPS)) || c.dec0 > 24
                || c.dec1 > 24
        ) revert BadConfig();
    }

    /// @dev Decimals are read from the token, never trusted from the caller. Native HYPE is 18.
    function _decimalsMatch(Currency cur, uint8 dec) internal view returns (bool) {
        if (cur.isAddressZero()) return dec == 18;
        (bool ok, bytes memory r) =
            Currency.unwrap(cur).staticcall{gas: READ_GAS}(abi.encodeWithSignature("decimals()"));
        return ok && r.length >= 32 && abi.decode(r, (uint256)) == dec;
    }

    /// @dev True when `n` cannot charge any swap more than `o`, nor refuse a swap `o` allows.
    function _onlyLowers(Config memory o, Config memory n) internal pure returns (bool) {
        bool guardLooser = n.guardBps == 0 || (o.guardBps != 0 && n.guardBps >= o.guardBps);
        return n.baseFee <= o.baseFee && n.agentFee <= o.agentFee && n.maxFee <= o.maxFee
            && n.captureBps <= o.captureBps && n.calmBps >= o.calmBps && guardLooser;
    }

    /// @notice Owner sets a pool's config, inside the hard bounds. Before the pool is initialised
    ///         it applies at once. On a live pool the asset, the side and the decimals never
    ///         change; a config that only lowers fees or loosens the guard applies at once,
    ///         anything else is scheduled for CONFIG_DELAY (see applyConfig).
    function setConfig(PoolKey calldata key, Config calldata cfg) external onlyOwner {
        _check(cfg);
        if (!_decimalsMatch(key.currency0, cfg.dec0) || !_decimalsMatch(key.currency1, cfg.dec1)) revert BadConfig();
        PoolId id = key.toId();
        (uint160 sqrtP,,,) = poolManager.getSlot0(id);
        if (sqrtP != 0) {
            Config memory old = _configs[id];
            if (cfg.asset != old.asset || cfg.baseIs0 != old.baseIs0 || cfg.dec0 != old.dec0 || cfg.dec1 != old.dec1) {
                revert PoolIsLive();
            }
            if (!_onlyLowers(old, cfg)) {
                uint40 applyAt = uint40(block.timestamp + CONFIG_DELAY);
                _pendingConfigs[id] = cfg;
                pendingConfigAt[id] = applyAt;
                emit ConfigScheduled(id, cfg, applyAt);
                return;
            }
        }
        _configs[id] = cfg;
        emit Configured(id, cfg);
    }

    /// @notice Apply a scheduled config once its delay has passed. Anyone can call.
    function applyConfig(PoolKey calldata key) external {
        PoolId id = key.toId();
        uint40 applyAt = pendingConfigAt[id];
        if (applyAt == 0) revert NothingScheduled();
        if (block.timestamp < applyAt) revert TooEarly();
        Config memory cfg = _pendingConfigs[id];
        delete _pendingConfigs[id];
        delete pendingConfigAt[id];
        _configs[id] = cfg;
        emit Configured(id, cfg);
    }

    /// @notice Owner drops a scheduled config.
    function cancelConfig(PoolKey calldata key) external onlyOwner {
        PoolId id = key.toId();
        if (pendingConfigAt[id] == 0) revert NothingScheduled();
        delete _pendingConfigs[id];
        delete pendingConfigAt[id];
        emit ConfigCancelled(id);
    }

    function beforeInitialize(address, PoolKey calldata key, uint160)
        external
        view
        override
        onlyPoolManager
        returns (bytes4)
    {
        if (!LPFeeLibrary.isDynamicFee(key.fee)) revert NotDynamicFee();
        if (_configs[key.toId()].maxFee == 0) revert NotConfigured();
        return BaseHook.beforeInitialize.selector;
    }

    // ------------------------------------------------------------------ swap

    /// @dev Prices the swap and leaves what afterSwap needs (cut, pool price, oracle price) in
    ///      transient storage.
    function beforeSwap(address sender, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolId id = key.toId();
        Config memory c = _configs[id];
        (uint24 fee, uint24 cut) = _priceSwap(id, c, sender, c.baseIs0 ? params.zeroForOne : !params.zeroForOne);
        return (BaseHook.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, (fee - cut) | LPFeeLibrary.OVERRIDE_FEE_FLAG);
    }

    /// @return fee the swap's fee in pips, cut Troy's part of it
    function _priceSwap(PoolId id, Config memory c, address sender, bool sellsBase)
        internal
        returns (uint24 fee, uint24 cut)
    {
        uint64 ref = _refPx(c);
        uint64 px = _poolPx(id, c);
        int256 gap = (ref != 0 && px != 0) ? _gapBps(ref, px) : int256(0);
        bool agent = ref != 0 && isMandateAccount(sender);
        fee = _fee(c, agent, ref != 0, gap, sellsBase);
        cut = (treasury == address(0) || fee <= c.baseFee) ? 0 : uint24((uint256(fee - c.baseFee) * cutBps) / 10_000);
        // context: set flag | cut (24 bits) | pool price before | oracle price
        uint256 ctx = 1 | (uint256(cut) << 8) | (uint256(px) << 32) | (uint256(ref) << 96);
        bytes32 slot = CTX_SLOT;
        assembly ("memory-safe") {
            tstore(slot, ctx)
        }
        emit LaneFee(id, sender, agent, gap, fee);
    }

    /// @dev Runs the oracle guard, then takes Troy's cut from the unspecified side.
    function afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, int128)
    {
        uint256 ctx;
        bytes32 slot = CTX_SLOT;
        assembly ("memory-safe") {
            ctx := tload(slot)
            tstore(slot, 0)
        }
        if (ctx == 0) return (BaseHook.afterSwap.selector, 0);
        PoolId id = key.toId();
        _guard(id, uint64(ctx >> 32), uint64(ctx >> 96));
        uint256 cut = (ctx >> 8) & 0xFFFFFF;
        if (cut == 0) return (BaseHook.afterSwap.selector, 0);
        return (BaseHook.afterSwap.selector, _takeCut(key, id, params, delta, cut));
    }

    /// @dev Oracle guard: refuse a swap that ends more than guardBps from the oracle AND further
    ///      from it than it started (or on the other side of it). Off with no price.
    function _guard(PoolId id, uint64 pxBefore, uint64 ref) internal view {
        Config memory c = _configs[id];
        if (c.guardBps == 0 || ref == 0 || pxBefore == 0) return;
        uint64 pxAfter = _poolPx(id, c);
        if (pxAfter == 0) return;
        int256 g0 = _gapBps(ref, pxBefore);
        int256 g1 = _gapBps(ref, pxAfter);
        uint256 a1 = _abs(g1);
        bool worse = a1 > _abs(g0) || (g0 != 0 && g1 != 0 && (g0 > 0) != (g1 > 0));
        if (a1 > c.guardBps && worse) revert OracleGuard(g1);
    }

    /// @dev Takes `cut` pips of the unspecified side for Troy as ERC-6909 claims, never a
    ///      transfer: a treasury that cannot receive a token can never block a swap.
    /// @return the amount charged to the swapper on top
    function _takeCut(PoolKey calldata key, PoolId id, SwapParams calldata params, BalanceDelta delta, uint256 cut)
        internal
        returns (int128)
    {
        bool unspecIs1 = (params.amountSpecified < 0) == params.zeroForOne;
        int128 raw = unspecIs1 ? delta.amount1() : delta.amount0();
        uint256 toTroy = (uint256(uint128(raw < 0 ? -raw : raw)) * cut) / LPFeeLibrary.MAX_LP_FEE;
        if (toTroy == 0) return 0;
        Currency cur = unspecIs1 ? key.currency1 : key.currency0;
        poolManager.mint(treasury, cur.toId(), toTroy);
        emit ProtocolCut(id, cur, toTroy);
        return int128(int256(toTroy));
    }

    // ------------------------------------------------------------------- fee

    /// @notice The fee rule, in pips.
    ///         - no oracle price: baseFee for everyone;
    ///         - the swap closes a gap wider than both calmBps and the base fee: baseFee +
    ///           captureBps x (gap - baseFee), for everyone;
    ///         - a verified mandate account pays agentFee, except on a swap that closes a gap
    ///           wider than agentFee itself (that trade could profit from the stale price at the
    ///           lane's fee, so it pays at least baseFee like everyone else);
    ///         - anyone else: baseFee.
    ///         Always capped at maxFee.
    /// @param gap oracle vs pool, bps, + = pool cheaper than the oracle (buying the asset closes it)
    /// @param sellsBase the swap sells the priced asset
    function feeFor(Config memory c, bool agent, bool priced, int256 gap, bool sellsBase)
        public
        pure
        returns (uint24)
    {
        return _fee(c, agent, priced, gap, sellsBase);
    }

    function _fee(Config memory c, bool agent, bool priced, int256 gap, bool sellsBase)
        internal
        pure
        returns (uint24)
    {
        if (!priced) return c.baseFee;
        uint256 g = _abs(gap);
        bool closing = (gap > 0 && !sellsBase) || (gap < 0 && sellsBase);
        uint256 baseBps = uint256(c.baseFee) / 100;
        uint256 f;
        if (closing && g > c.calmBps && g > baseBps) {
            f = uint256(c.baseFee) + ((g - baseBps) * 100 * c.captureBps) / 10_000;
        } else if (agent && !(closing && g * 100 > c.agentFee)) {
            f = c.agentFee;
        } else {
            f = c.baseFee;
        }
        return f > c.maxFee ? c.maxFee : uint24(f);
    }

    // ------------------------------------------------------------------ views

    /// @notice Whether `who` is an account the pinned Troy Mandates factory deployed. A failed or
    ///         malformed read is "no" (normal fee), never a revert.
    function isMandateAccount(address who) public view returns (bool) {
        (bool ok, bytes memory r) =
            address(registry).staticcall{gas: READ_GAS}(abi.encodeCall(IMandateRegistry.isAccount, (who)));
        return ok && r.length >= 32 && abi.decode(r, (uint256)) == 1;
    }

    /// @notice What a swap from `sender` would pay right now, before Troy's cut is split out.
    /// @return fee pips, agent whether the lane applies to `sender`, gapBps oracle vs pool
    function quoteFee(PoolKey calldata key, address sender, bool sellsBase)
        external
        view
        returns (uint24 fee, bool agent, int256 gapBps)
    {
        PoolId id = key.toId();
        Config memory c = _configs[id];
        uint64 ref = _refPx(c);
        uint64 px = _poolPx(id, c);
        if (ref != 0 && px != 0) gapBps = _gapBps(ref, px);
        agent = ref != 0 && isMandateAccount(sender);
        fee = _fee(c, agent, ref != 0, gapBps, sellsBase);
    }

    function configs(PoolId id) external view returns (Config memory) {
        return _configs[id];
    }

    function pendingConfigs(PoolId id) external view returns (Config memory) {
        return _pendingConfigs[id];
    }

    /// @notice Pool price of the priced asset in USD, 1e8.
    function poolPx(PoolId id, Config memory c) public view returns (uint64) {
        (uint160 sqrtP,,,) = poolManager.getSlot0(id);
        if (sqrtP == 0) return 0;
        uint256 pX128 = FullMath.mulDiv(sqrtP, sqrtP, 1 << 64); // currency1 per currency0, Q128
        uint256 px = c.baseIs0
            ? FullMath.mulDiv(pX128, 10 ** c.dec0 * 1e8, (10 ** c.dec1) << 128)
            : FullMath.mulDiv(10 ** c.dec1 * 1e8, 1 << 128, pX128 * 10 ** c.dec0);
        return px > type(uint64).max ? type(uint64).max : uint64(px);
    }

    // -------------------------------------------------------------- internal

    /// @dev Self-call so an overflow at an extreme pool price only drops the price (0).
    function _poolPx(PoolId id, Config memory c) internal view returns (uint64) {
        try this.poolPx(id, c) returns (uint64 p) {
            return p;
        } catch {
            return 0;
        }
    }

    /// @dev Gas-capped read; any failure, empty data or out-of-range value = no price.
    function _refPx(Config memory c) internal view returns (uint64) {
        (bool ok, bytes memory r) =
            address(oracle).staticcall{gas: READ_GAS}(abi.encodeCall(ILaneOracle.oraclePx, (c.asset)));
        if (!ok || r.length < 32) return 0;
        uint256 m = abi.decode(r, (uint256));
        return m > type(uint64).max ? 0 : uint64(m);
    }

    /// @dev (a - b) / b in bps.
    function _gapBps(uint64 a, uint64 b) internal pure returns (int256) {
        return (int256(uint256(a)) - int256(uint256(b))) * 10_000 / int256(uint256(b));
    }

    function _abs(int256 x) internal pure returns (uint256) {
        return x < 0 ? uint256(-x) : uint256(x);
    }

    // ---------------------------------------------------------------- admin

    /// @notice Set the treasury and Troy's share of the surcharge (at most 20%). Zero treasury =
    ///         no cut. This only splits the surcharge between LPs and Troy; it never changes
    ///         what a swapper pays.
    function setTreasury(address t, uint16 _cutBps) external onlyOwner {
        if (_cutBps > MAX_CUT_BPS) revert BadConfig();
        treasury = t;
        cutBps = _cutBps;
        emit TreasurySet(t, _cutBps);
    }

    /// @notice Hand the hook to a new owner. The zero address gives up ownership for good.
    function setOwner(address o) external onlyOwner {
        owner = o;
        emit OwnerSet(o);
    }
}
