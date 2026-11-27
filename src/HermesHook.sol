// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {BaseHook} from "./hooks/BaseHook.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Hooks} from "v4-core/src/libraries/Hooks.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {FixedPoint96} from "v4-core/src/libraries/FixedPoint96.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";

/// @title HermesHook
/// @notice Arbitrage capture for any token on Elysium, memes included, with zero capital.
///         Anyone opens a SISTER pool (same pair) next to a token's existing pool, which can be
///         any pad's pool with any hook. On every swap in the sister pool, Hermes:
///           - before the swap: closes any gap that trading in the main pool opened, and
///           - after the swap: closes the gap this swap opened,
///         by buying the token where it is cheap and selling it where it is dear, inside the
///         same transaction (v4 flash accounting: no inventory, no capital). The profit lands
///         in the quote currency and is split: LPs of the sister pool (donated as fees), Troy
///         (ERC-6909 claims), and a cashback to the trader whose swap triggered it.
/// @dev Each arbitrage runs in a self-call wrapped in try/catch and reverts unless it profits
///      at least `minProfit`, so a failed or unprofitable attempt changes nothing and the
///      trader's swap always goes through. The hook's own swaps on its own pool skip its
///      callbacks (v4 does not call a hook on swaps the hook itself sends).
contract HermesHook is BaseHook, IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;
    using CurrencyLibrary for Currency;

    struct Sister {
        PoolKey main;    // the token's existing pool (any fee, any hook)
        bool quoteIs0;   // the quote currency (HYPE / USDC) is currency0; the token is the other side
        bool set;
    }

    struct Split {
        uint16 lpBps;       // donated to the sister pool's LPs
        uint16 troyBps;     // to the treasury as claims
        uint16 cashbackBps; // to the trader (tx.origin)
    }

    address public owner;
    address public treasury;
    Split public split = Split(5000, 4000, 1000);
    uint256 public minProfit = 1; // quote units, guards against dust churn
    uint256 public constant CAPTURE_GAS = 800_000; // a hostile main pool can never eat the trader's gas
    uint32 public constant DRIP_SECS = 600;         // LP share vests over 10 minutes (anti-JIT)
    mapping(PoolId => Sister) public sisters;
    mapping(address => bool) public approvedMainHook; // pad hooks a sister may point at

    struct Drip {
        uint128 pending; // quote held as this hook's ERC-6909 claims, not yet donated
        uint40 last;
    }
    mapping(PoolId => Drip) public drips;

    // public ledger
    mapping(Currency => uint256) public totalCaptured;
    mapping(Currency => uint256) public totalToLPs;
    mapping(Currency => uint256) public totalToTroy;
    mapping(Currency => uint256) public totalCashback;

    event SisterRegistered(PoolId indexed sister, PoolId indexed main, bool quoteIs0, address by);
    event MainHookSet(address indexed hook, bool ok);
    event SplitSet(uint16 lpBps, uint16 troyBps, uint16 cashbackBps);
    event ParamsSet(address treasury, uint256 minProfit);
    event OwnerSet(address owner);
    event DripSettled(PoolId indexed sister, Currency quote, uint256 amount);
    event Captured(PoolId indexed sister, Currency quote, uint256 profit, uint256 toLPs, uint256 toTroy, uint256 cashback, address trader);

    error NotOwner();
    error BadSister();
    error NotRegistered();
    error Unprofitable();
    error OnlySelf();
    error BadSplit();
    error PastUserLimit();

    /// @param _pm the Uniswap v4 PoolManager
    /// @param _owner approves main-pool hooks, repoints registrations, sets the split
    /// @param _treasury receives Troy's share as ERC-6909 claims
    constructor(IPoolManager _pm, address _owner, address _treasury) BaseHook(_pm) {
        owner = _owner;
        treasury = _treasury;
        emit OwnerSet(_owner);
        emit ParamsSet(_treasury, minProfit);
    }

    /// @inheritdoc BaseHook
    function getHookPermissions() public pure override returns (Hooks.Permissions memory p) {
        p.beforeInitialize = true;
        p.beforeSwap = true;
        p.afterSwap = true;
    }

    // ------------------------------------------------------------- registration

    /// @notice Anyone registers a sister pool for a token's existing pool, before initialising it.
    ///         Both pools must hold the same two currencies; the main pool must be live.
    function register(PoolKey calldata sister, PoolKey calldata main, bool quoteIs0) external {
        PoolId sid = sister.toId();
        if (sisters[sid].set) revert BadSister();
        _checkMain(sister, main);
        (uint160 own,,,) = poolManager.getSlot0(sid);
        if (own != 0) revert BadSister(); // register before initialise
        sisters[sid] = Sister(main, quoteIs0, true);
        emit SisterRegistered(sid, main.toId(), quoteIs0, msg.sender);
    }

    /// @dev Same currencies, main pool live, and the main pool has no hook or an approved one
    ///      (a hostile main hook could otherwise make every sister swap revert).
    function _checkMain(PoolKey calldata sister, PoolKey calldata main) internal view {
        if (address(sister.hooks) != address(this) || address(main.hooks) == address(this)) revert BadSister();
        if (address(main.hooks) != address(0) && !approvedMainHook[address(main.hooks)]) revert BadSister();
        if (Currency.unwrap(sister.currency0) != Currency.unwrap(main.currency0)
            || Currency.unwrap(sister.currency1) != Currency.unwrap(main.currency1)) revert BadSister();
        (uint160 sp,,,) = poolManager.getSlot0(main.toId());
        if (sp == 0) revert BadSister();
    }

    /// @notice Owner fixes a squatted or wrong registration (bad main pool or flipped quote side).
    /// @dev The pending LP drip is held in the old quote currency. If the quote side flips, the
    ///      whole drip is paid out first (see unlockCallback): left in place, the next swap
    ///      would try to pay it in the new currency and revert.
    function repoint(PoolKey calldata sister, PoolKey calldata main, bool quoteIs0) external {
        if (msg.sender != owner) revert NotOwner();
        _checkMain(sister, main);
        PoolId sid = sister.toId();
        Sister memory old = sisters[sid];
        if (old.set && old.quoteIs0 != quoteIs0 && drips[sid].pending != 0) {
            poolManager.unlock(abi.encode(sister, old.quoteIs0));
        }
        sisters[sid] = Sister(main, quoteIs0, true);
        emit SisterRegistered(sid, main.toId(), quoteIs0, msg.sender);
    }

    /// @inheritdoc IUnlockCallback
    /// @dev Only reached from repoint(): the PoolManager calls back whoever called unlock. Pays
    ///      a sister's whole pending drip to its in-range LPs now, or to the treasury when no
    ///      liquidity is in range to receive it.
    function unlockCallback(bytes calldata data) external onlyPoolManager returns (bytes memory) {
        (PoolKey memory key, bool quoteIs0) = abi.decode(data, (PoolKey, bool));
        PoolId id = key.toId();
        uint256 amt = drips[id].pending;
        delete drips[id];
        Currency quote = quoteIs0 ? key.currency0 : key.currency1;
        if (poolManager.getLiquidity(id) == 0) {
            poolManager.transfer(treasury, quote.toId(), amt);
        } else {
            poolManager.burn(address(this), quote.toId(), amt); // claims -> credit
            if (quoteIs0) poolManager.donate(key, amt, 0, "");
            else poolManager.donate(key, 0, amt, "");
        }
        emit DripSettled(id, quote, amt);
        return "";
    }

    /// @notice Owner approves (or removes) a pad hook that sister pools may point at.
    function setMainHook(address h, bool ok) external {
        if (msg.sender != owner) revert NotOwner();
        approvedMainHook[h] = ok;
        emit MainHookSet(h, ok);
    }

    /// @dev A sister pool must be registered before it is initialised.
    function beforeInitialize(address, PoolKey calldata key, uint160) external view override onlyPoolManager returns (bytes4) {
        if (!sisters[key.toId()].set) revert NotRegistered();
        return BaseHook.beforeInitialize.selector;
    }

    // --------------------------------------------------------------------- swap

    /// @dev Closes any gap the main pool opened since the last sister swap, before this swap runs.
    function beforeSwap(address, PoolKey calldata key, SwapParams calldata params, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        // never move the price past the trader's own limit
        _tryCapture(key, true, params.zeroForOne, params.sqrtPriceLimitX96);
        return (BaseHook.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, 0);
    }

    /// @dev Closes the gap this swap opened.
    function afterSwap(address, PoolKey calldata key, SwapParams calldata, BalanceDelta, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, int128)
    {
        _tryCapture(key, false, false, 0);
        return (BaseHook.afterSwap.selector, 0);
    }

    function _tryCapture(PoolKey calldata key, bool checkLimit, bool userZeroForOne, uint160 userLimit) internal {
        Sister memory s = sisters[key.toId()];
        if (!s.set) return;
        _flush(key, s.quoteIs0);
        try this.capture{gas: CAPTURE_GAS}(key, s.main, s.quoteIs0, checkLimit, userZeroForOne, userLimit) returns (uint256 profit) {
            if (profit > 0) _distribute(key, s.quoteIs0, profit);
        } catch {}
    }

    /// @notice The arbitrage itself. Only callable by this contract (inside a swap's unlock).
    ///         Moves the token between the two pools until their prices meet net of both pool
    ///         fees, and reverts unless the quote currency comes out at least `minProfit` ahead.
    /// @return profit in quote units, owed to this hook as a positive delta
    function capture(
        PoolKey calldata sister,
        PoolKey calldata main,
        bool quoteIs0,
        bool checkLimit,
        bool userZeroForOne,
        uint160 userLimit
    ) external returns (uint256 profit) {
        if (msg.sender != address(this)) revert OnlySelf();
        (int256 q, int256 t) = _arb(sister, main, quoteIs0);
        // the token must net to exactly zero: a partial fill (price limit hit, thin range, a
        // skimming main hook) would leave an unsettled delta, so the whole attempt rolls back
        if (t != 0 || q <= 0 || uint256(q) < minProfit) revert Unprofitable();
        if (checkLimit) {
            (uint160 after_,,,) = poolManager.getSlot0(sister.toId());
            if (userZeroForOne ? after_ <= userLimit : after_ >= userLimit) revert PastUserLimit();
        }
        profit = uint256(q);
    }

    /// @return q quote delta (profit if positive), t token delta (must be zero)
    function _arb(PoolKey calldata sister, PoolKey calldata main, bool quoteIs0) internal returns (int256 q, int256 t) {
        (bool sisterCheap, uint256 amt, uint160 sC, uint160 sD) = _plan(sister, main, quoteIs0);
        if (amt == 0) revert Unprofitable();
        (PoolKey calldata cheap, PoolKey calldata dear) = sisterCheap ? (sister, main) : (main, sister);
        // leg 1: take exactly `amt` token out of the cheap pool, never pushing it past the dear
        // pool's price (token c0: pay c1 for c0 = !zeroForOne; token c1: pay c0 for c1 = zeroForOne)
        BalanceDelta d1 = poolManager.swap(cheap, SwapParams(quoteIs0, int256(amt), sD), "");
        // leg 2: sell that exact amount into the dear pool, never below the cheap pool's start price
        BalanceDelta d2 = poolManager.swap(dear, SwapParams(!quoteIs0, -int256(amt), sC), "");
        q = quoteIs0 ? int256(d1.amount0()) + int256(d2.amount0()) : int256(d1.amount1()) + int256(d2.amount1());
        t = quoteIs0 ? int256(d1.amount1()) + int256(d2.amount1()) : int256(d1.amount0()) + int256(d2.amount0());
    }

    struct PoolState {
        uint160 sqrtP;
        uint128 liq;
        uint24 fee;
    }

    function _state(PoolKey calldata k) internal view returns (PoolState memory st) {
        PoolId id = k.toId();
        (st.sqrtP,,, st.fee) = poolManager.getSlot0(id);
        st.liq = poolManager.getLiquidity(id);
    }

    /// @return sisterCheap whether the token is cheaper in the sister pool, amt the token amount,
    ///         sC / sD the cheap and dear pools' sqrt prices (used as each leg's price limit)
    function _plan(PoolKey calldata sister, PoolKey calldata main, bool quoteIs0)
        internal
        view
        returns (bool sisterCheap, uint256 amt, uint160 sC, uint160 sD)
    {
        PoolState memory S = _state(sister);
        PoolState memory M = _state(main);
        if (S.liq == 0 || M.liq == 0 || S.sqrtP == M.sqrtP) return (false, 0, 0, 0);
        // token c0 (quote c1): lower sqrtP = cheaper token. token c1 (quote c0): higher sqrtP = cheaper.
        sisterCheap = quoteIs0 ? S.sqrtP > M.sqrtP : S.sqrtP < M.sqrtP;
        (PoolState memory C, PoolState memory D) = sisterCheap ? (S, M) : (M, S);
        sC = C.sqrtP;
        sD = D.sqrtP;
        amt = _size(quoteIs0, C.sqrtP, D.sqrtP, C.liq, D.liq, C.fee, D.fee) * 9 / 10; // stay inside active ranges
    }

    /// @dev Token amount that brings both pools' marginal prices together net of both fees, for
    ///      in-range liquidity. a = sqrtP / 2^96 (real), k = sqrt((1-f_c)(1-f_d)).
    ///      Token c0 (quote c1). Buying dx c0 from the cheap pool: 1/a_c' = 1/a_c - dx/L_c;
    ///      selling dx into the dear pool: 1/a_d' = 1/a_d + dx(1-f_d)/L_d; optimum a_c' = k a_d':
    ///        dx = (1/a_c - 1/(k a_d)) / (1/L_c + (1-f_d)/(k L_d))
    ///      Token c1 (quote c0). Buying dy c1 from the cheap pool: a_c' = a_c - dy/L_c;
    ///      selling into the dear pool: a_d' = a_d + dy(1-f_d)/L_d; optimum a_d' = k a_c':
    ///        dy = (k a_c - a_d) / ((1-f_d)/L_d + k/L_c)
    ///      Numerators are kept at 1e18, denominators at 1e36.
    function _size(bool quoteIs0, uint160 sC, uint160 sD, uint128 lC, uint128 lD, uint24 fC, uint24 fD)
        internal
        pure
        returns (uint256)
    {
        uint256 oneD = 1e6 - fD;
        uint256 k = Math.sqrt((1e6 - fC) * oneD * 1e24); // k * 1e18
        if (!quoteIs0) {
            uint256 uC = FullMath.mulDiv(FixedPoint96.Q96, 1e18, sC);                // (1/a_c) * 1e18
            uint256 uDk = FullMath.mulDiv(FullMath.mulDiv(FixedPoint96.Q96, 1e18, sD), 1e18, k); // (1/(k a_d)) * 1e18
            if (uC <= uDk) return 0;
            uint256 den = 1e36 / uint256(lC) + FullMath.mulDiv(oneD * 1e30, 1e18, k * uint256(lD));
            if (den == 0) return 0;
            return FullMath.mulDiv(uC - uDk, 1e18, den);
        } else {
            uint256 kS = FullMath.mulDiv(sC, k, 1e18);
            if (kS <= sD) return 0;
            uint256 num = FullMath.mulDiv(kS - sD, 1e18, FixedPoint96.Q96);           // (k a_c - a_d) * 1e18
            uint256 den = oneD * 1e30 / uint256(lD) + k * 1e18 / uint256(lC);
            if (den == 0) return 0;
            return FullMath.mulDiv(num, 1e18, den);
        }
    }

    /// @dev Donates the vested part of the pending LP share: pending x elapsed / DRIP_SECS.
    function _flush(PoolKey calldata key, bool quoteIs0) internal {
        PoolId id = key.toId();
        Drip memory d = drips[id];
        if (d.pending == 0) return;
        uint256 elapsed = block.timestamp - d.last;
        if (elapsed == 0) return;
        uint256 amt = elapsed >= DRIP_SECS ? d.pending : uint256(d.pending) * elapsed / DRIP_SECS;
        if (amt == 0 || poolManager.getLiquidity(id) == 0) return;
        Currency quote = quoteIs0 ? key.currency0 : key.currency1;
        poolManager.burn(address(this), quote.toId(), amt); // claims -> credit
        if (quoteIs0) poolManager.donate(key, amt, 0, "");
        else poolManager.donate(key, 0, amt, "");
        drips[id] = Drip(d.pending - uint128(amt), uint40(block.timestamp));
    }

    function _distribute(PoolKey calldata key, bool quoteIs0, uint256 profit) internal {
        Currency quote = quoteIs0 ? key.currency0 : key.currency1;
        Split memory sp = split;
        uint256 toLPs = profit * sp.lpBps / 10_000;
        uint256 back = profit * sp.cashbackBps / 10_000;
        uint256 toTroy = profit - toLPs - back;
        // LP share is held as claims and dripped into the pool over DRIP_SECS (see _flush), so a
        // just-in-time position added for one block only catches a sliver of it
        if (toLPs > 0) {
            poolManager.mint(address(this), quote.toId(), toLPs);
            Drip storage d = drips[key.toId()];
            if (d.last == 0) d.last = uint40(block.timestamp);
            d.pending += uint128(toLPs);
        }
        // cashback as ERC-6909 claims too: a trader that cannot receive native HYPE can never
        // block a swap. tx.origin is the wallet behind the router.
        if (back > 0) poolManager.mint(tx.origin, quote.toId(), back);
        if (toTroy > 0) poolManager.mint(treasury, quote.toId(), toTroy);
        totalCaptured[quote] += profit;
        totalToLPs[quote] += toLPs;
        totalToTroy[quote] += toTroy;
        totalCashback[quote] += back;
        emit Captured(key.toId(), quote, profit, toLPs, toTroy, back, tx.origin);
    }

    // -------------------------------------------------------------------- admin

    /// @notice Owner sets how captured profit is split. Must sum to 100%; Troy's share is capped at 60%.
    function setSplit(uint16 lpBps, uint16 troyBps, uint16 cashbackBps) external {
        if (msg.sender != owner) revert NotOwner();
        if (uint256(lpBps) + troyBps + cashbackBps != 10_000 || troyBps > 6000) revert BadSplit();
        split = Split(lpBps, troyBps, cashbackBps);
        emit SplitSet(lpBps, troyBps, cashbackBps);
    }

    /// @notice Owner sets the treasury and the smallest profit (quote units) worth capturing.
    function setParams(address t, uint256 _minProfit) external {
        if (msg.sender != owner) revert NotOwner();
        treasury = t;
        minProfit = _minProfit;
        emit ParamsSet(t, _minProfit);
    }

    /// @notice Hand the hook to a new owner. The zero address gives up ownership for good.
    function setOwner(address o) external {
        if (msg.sender != owner) revert NotOwner();
        owner = o;
        emit OwnerSet(o);
    }
}
