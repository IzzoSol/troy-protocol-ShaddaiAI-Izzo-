// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";

import {IMandateOracle, IMandateFactory} from "./IMandate.sol";

/// @title MandateAccount (Troy Mandates)
/// @notice One account per user mandate. The owner deposits HYPE and tokens and names an
///         agent (a bot address). The agent can do exactly one thing: swap the account's own
///         funds through allowlisted Uniswap v4 pools on Elysium, back into this account, inside
///         limits checked here on every trade. It can never withdraw, approve, or send funds
///         anywhere. The owner can withdraw everything at any time, also while paused or halted.
/// @dev Trust model:
///      - owner: full control, immutable. Funds only ever leave to the owner, plus the
///        protocol fee (at most 10 bps of a trade's output) to the treasury the factory names.
///      - agent: adversarial by assumption. Worst case it trades badly within the limits.
///      - oracle and PoolManager: fixed at deploy, never changeable by anyone.
///      - protocol owner (on the factory): can only set the fee (<= 10 bps) and its treasury.
///      Extension point for HyperCore: `_agentGate`, `_consumeDaily` and the drawdown checks are
///      venue-neutral; a future `coreOrder` would run the same gate, consume the same daily
///      budget, and forward to TroyGate with this account as the operator (see docs/mandates.md).
contract MandateAccount is IUnlockCallback, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    // ------------------------------------------------------------------ types

    /// @notice How a token is priced. None = no oracle price (counts as zero in account value).
    enum PriceKind {
        None,
        Stable, // $1.00, for USDC-like tokens the owner trusts to hold the peg
        Feed // Troy Oracle asset id
    }

    struct TokenCfg {
        bool listed; // in `tokens` (counted in account value)
        bool allowed; // the agent may trade it
        PriceKind kind;
        uint32 asset; // feed asset id, for kind == Feed
        uint8 decimals;
    }

    struct PoolCfg {
        bool allowed;
        bool unpricedOk; // owner opt-in: trade even though a side has no oracle price
        uint64 maxUnpricedUsd; // per-trade cap for such trades, USD 1e6
    }

    struct Limits {
        uint64 maxTradeUsd; // USD 1e6, per trade
        uint64 maxDailyUsd; // USD 1e6, rolling 24 h (one-hour buckets)
        uint16 maxSlippageBps; // vs the oracle-implied output, after the protocol fee
        uint16 maxDrawdownBps; // halt when value falls this far below the high-water mark; 0 = off
        uint32 cooldown; // seconds between agent trades; 0 = none
        uint40 expiry; // unix seconds; the agent cannot trade after it
    }

    /// @dev Working state of one trade, kept in memory to stay under the stack limit.
    struct T {
        Currency cIn;
        Currency cOut;
        uint256 pxIn;
        uint256 pxOut;
        uint256 decIn;
        uint256 decOut;
        bool unpriced;
        uint256 unpricedCap;
        uint256 paid;
        uint256 gross;
        uint256 fee;
        uint256 out;
        uint256 usd;
        uint256 fair;
    }

    // ------------------------------------------------------------ constants

    uint16 public constant MAX_FEE_BPS = 10;
    uint16 public constant MAX_SLIPPAGE_BPS = 5000;
    uint256 public constant MAX_TOKENS = 16;
    uint256 public constant MAX_HOPS = 3;
    uint64 public constant MAX_DAILY_USD = 1e18; // $1T in USD 1e6; keeps the hourly buckets in range

    // ---------------------------------------------------------------- storage

    IPoolManager public immutable pm;
    IMandateOracle public immutable oracle;
    IMandateFactory public immutable factory;
    address public immutable owner;

    address public agent;
    bool public paused;
    bool public halted;
    uint40 public lastTradeAt;
    Limits public limits;
    /// @notice High-water mark of the account value, USD 1e6. 0 = re-anchor at the next check.
    uint256 public highWater;

    mapping(address token => TokenCfg) public tokenCfg;
    address[] public tokens;
    mapping(PoolId => PoolCfg) public poolCfg;

    /// @dev 24 hourly buckets, 4 per slot: [uint24 hour | uint40 whole dollars] each.
    uint256[6] internal _buckets;

    // ----------------------------------------------------------------- events

    event AgentSet(address indexed previous, address indexed agent);
    event Revoked(address indexed agent);
    event LimitsSet(
        uint64 maxTradeUsd, uint64 maxDailyUsd, uint16 maxSlippageBps, uint16 maxDrawdownBps, uint32 cooldown, uint40 expiry
    );
    event TokenSet(address indexed token, bool allowed, PriceKind kind, uint32 asset, uint8 decimals);
    event TokenUnlisted(address indexed token);
    event PoolSet(
        PoolId indexed id, address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks,
        bool allowed, bool unpricedOk, uint64 maxUnpricedUsd
    );
    event PausedSet(bool paused);
    event Deposited(address indexed token, address indexed from, uint256 amount);
    event Withdrawn(address indexed token, uint256 amount);
    event Trade(
        address indexed agent,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut, // net, received by the account
        uint256 protocolFee,
        uint256 fairOut, // oracle-implied output; 0 when the trade has no oracle check
        uint256 pxIn, // 1e8 USD, 0 = unpriced
        uint256 pxOut,
        uint256 notionalUsd, // USD 1e6
        uint8 hops
    );
    event Halted(uint256 value, uint256 highWater);
    event HaltReset(uint256 value);
    event HighWaterSet(uint256 highWater);

    // ----------------------------------------------------------------- errors

    error NotOwner();
    error NotAgent();
    error NotPM();
    error IsPaused();
    error IsHalted();
    error MandateExpired();
    error DeadlinePassed();
    error CooldownActive();
    error BadAmount();
    error BadPath();
    error TokenNotAllowed();
    error PoolNotAllowed();
    error UnpricedNotAllowed();
    error UnpricedCap();
    error NoPrice();
    error OracleStale();
    error TradeTooBig();
    error DailyLimit();
    error SlippageVsOracle();
    error BelowMinOut();
    error DrawdownBreach();
    error BadParams();
    error TooManyTokens();
    error SendFailed();
    error UnexpectedDebt();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    constructor(IPoolManager _pm, IMandateOracle _oracle, address _owner) payable {
        pm = _pm;
        oracle = _oracle;
        factory = IMandateFactory(msg.sender);
        owner = _owner;
        if (msg.value > 0) emit Deposited(address(0), _owner, msg.value);
    }

    /// @notice Native HYPE in: deposits, and HYPE the PoolManager pays out on swaps.
    receive() external payable {}

    // ================================================================ owner

    /// @notice Name a new agent (0 = none). Starts a new mandate: the high-water mark re-anchors
    ///         at the next check. A halt stays until `resetHalt`.
    function setAgent(address a) external onlyOwner nonReentrant {
        emit AgentSet(agent, a);
        if (a == address(0) && agent != address(0)) emit Revoked(agent);
        agent = a;
        _setHighWater(0);
    }

    /// @notice Remove the agent immediately.
    function revoke() external onlyOwner nonReentrant {
        emit Revoked(agent);
        emit AgentSet(agent, address(0));
        agent = address(0);
    }

    function setLimits(Limits calldata l) external onlyOwner nonReentrant {
        if (l.maxSlippageBps > MAX_SLIPPAGE_BPS || l.maxDrawdownBps >= 10_000 || l.maxDailyUsd > MAX_DAILY_USD) {
            revert BadParams();
        }
        // turning the drawdown rule on starts a fresh mark (an old one may be long out of date)
        if (limits.maxDrawdownBps == 0 && l.maxDrawdownBps != 0) _setHighWater(0);
        limits = l;
        emit LimitsSet(l.maxTradeUsd, l.maxDailyUsd, l.maxSlippageBps, l.maxDrawdownBps, l.cooldown, l.expiry);
    }

    /// @notice Allow or block a token for the agent and say how it is priced. Native HYPE is
    ///         address(0). A token stays listed (counted in account value) until `unlistToken`.
    function setToken(address token, bool allowed, PriceKind kind, uint32 asset) external onlyOwner nonReentrant {
        TokenCfg storage c = tokenCfg[token];
        if (!c.listed) {
            if (tokens.length >= MAX_TOKENS) revert TooManyTokens();
            tokens.push(token);
            c.listed = true;
            uint8 d = token == address(0) ? 18 : IERC20Metadata(token).decimals();
            if (d > 30) revert BadParams();
            c.decimals = d;
        }
        c.allowed = allowed;
        c.kind = kind;
        c.asset = asset;
        emit TokenSet(token, allowed, kind, asset, c.decimals);
    }

    /// @notice Drop a token from the list without calling it: blocks it for the agent and stops
    ///         counting it in account value. Escape hatch for a token whose calls misbehave.
    function unlistToken(address token) external onlyOwner nonReentrant {
        if (!tokenCfg[token].listed) return;
        delete tokenCfg[token];
        uint256 n = tokens.length;
        for (uint256 i; i < n; ++i) {
            if (tokens[i] == token) {
                tokens[i] = tokens[n - 1];
                tokens.pop();
                break;
            }
        }
        emit TokenUnlisted(token);
    }

    /// @notice Allow or block one pool. `unpricedOk` opts in to trades where a side of the pool
    ///         has no oracle price; such trades are capped at `maxUnpricedUsd` each and protected
    ///         only by the agent's minOut.
    function setPool(PoolKey calldata key, bool allowed, bool unpricedOk, uint64 maxUnpricedUsd)
        external
        onlyOwner
        nonReentrant
    {
        PoolId id = key.toId();
        poolCfg[id] = PoolCfg(allowed, unpricedOk, maxUnpricedUsd);
        emit PoolSet(
            id,
            Currency.unwrap(key.currency0),
            Currency.unwrap(key.currency1),
            key.fee,
            key.tickSpacing,
            address(key.hooks),
            allowed,
            unpricedOk,
            maxUnpricedUsd
        );
    }

    function setPaused(bool p) external onlyOwner nonReentrant {
        paused = p;
        emit PausedSet(p);
    }

    /// @notice Lift a drawdown halt after review. The high-water mark re-anchors to the current
    ///         value at the next check.
    function resetHalt() external onlyOwner nonReentrant {
        halted = false;
        _setHighWater(0);
        (uint256 v,) = _tryValue();
        emit HaltReset(v);
    }

    /// @notice Owner deposit with an audit event. Native HYPE: token = 0 and send value. A plain
    ///         transfer also works; it just has no event and lifts the mark at the next check.
    function deposit(address token, uint256 amount) external payable onlyOwner nonReentrant {
        (uint256 v0, bool ok0) = _tryValue();
        if (token == address(0)) {
            if (msg.value != amount) revert BadAmount();
        } else {
            if (msg.value != 0) revert BadAmount();
            IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        }
        _rescale(v0, ok0);
        emit Deposited(token, msg.sender, amount);
    }

    /// @notice Withdraw to the owner. Works at any time: paused, halted, expired, stale oracle.
    function withdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        (uint256 v0, bool ok0) = _tryValue();
        _send(token, amount);
        _rescale(v0, ok0);
        emit Withdrawn(token, amount);
    }

    /// @notice Withdraw the whole balance of each token given.
    function withdrawAll(address[] calldata list) external onlyOwner nonReentrant {
        (uint256 v0, bool ok0) = _tryValue();
        for (uint256 i; i < list.length; ++i) {
            address t = list[i];
            uint256 b = t == address(0) ? address(this).balance : IERC20(t).balanceOf(address(this));
            if (b > 0) {
                _send(t, b);
                emit Withdrawn(t, b);
            }
        }
        _rescale(v0, ok0);
    }

    /// @notice Batch owner calls (setup in one transaction). Each call runs as the owner.
    function multicall(bytes[] calldata calls) external onlyOwner {
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory r) = address(this).delegatecall(calls[i]);
            if (!ok) {
                assembly {
                    revert(add(r, 32), mload(r))
                }
            }
        }
    }

    // ============================================================== keepers

    /// @notice Anyone (a keeper, the Troy MCP) can apply the drawdown rule: halts the agent if
    ///         the account is below its line, otherwise lifts the high-water mark if it grew.
    function checkHalt() external nonReentrant returns (bool) {
        if (limits.maxDrawdownBps == 0 || halted) return halted;
        return _drawdownPre(accountValue());
    }

    // =============================================================== agent

    /// @notice Exact-input swap in one pool. `zeroForOne` = sell currency0 for currency1.
    /// @return out what the account received, after the protocol fee (0 if this call halted)
    function swap(PoolKey calldata key, bool zeroForOne, uint256 amountIn, uint256 minOut, uint256 deadline)
        external
        nonReentrant
        returns (uint256 out)
    {
        PoolKey[] memory path = new PoolKey[](1);
        path[0] = key;
        return _trade(zeroForOne ? key.currency0 : key.currency1, path, amountIn, minOut, deadline);
    }

    /// @notice Exact-input swap along up to three pools. `tokenIn` is sold in path[0]; each next
    ///         pool must contain the previous pool's output.
    function swapPath(address tokenIn, PoolKey[] calldata path, uint256 amountIn, uint256 minOut, uint256 deadline)
        external
        nonReentrant
        returns (uint256 out)
    {
        return _trade(Currency.wrap(tokenIn), path, amountIn, minOut, deadline);
    }

    /// @dev Venue-neutral gate every agent action passes. A future HyperCore order path reuses it.
    function _agentGate(uint256 deadline) internal view returns (Limits memory l) {
        if (msg.sender != agent || msg.sender == address(0)) revert NotAgent();
        if (paused) revert IsPaused();
        if (halted) revert IsHalted();
        l = limits;
        if (block.timestamp > l.expiry) revert MandateExpired();
        if (block.timestamp > deadline) revert DeadlinePassed();
        if (lastTradeAt != 0 && block.timestamp < uint256(lastTradeAt) + l.cooldown) revert CooldownActive();
    }

    function _trade(Currency cIn, PoolKey[] memory path, uint256 amountIn, uint256 minOut, uint256 deadline)
        internal
        returns (uint256)
    {
        Limits memory l = _agentGate(deadline);
        if (amountIn == 0 || amountIn > uint256(uint128(type(int128).max))) revert BadAmount();

        T memory t;
        t.cIn = cIn;
        (Currency[] memory cs, bool[] memory zf) = _walkPath(t, path);
        t.cOut = cs[path.length];

        TokenCfg memory ci = tokenCfg[Currency.unwrap(t.cIn)];
        TokenCfg memory co = tokenCfg[Currency.unwrap(t.cOut)];
        t.pxIn = _px(ci);
        t.pxOut = _px(co);
        t.decIn = ci.decimals;
        t.decOut = co.decimals;
        if (t.pxIn == 0 && t.pxOut == 0) revert NoPrice();

        // drawdown before the trade: a breach here halts and the halt sticks (no revert)
        if (l.maxDrawdownBps != 0 && _drawdownPre(accountValue())) return 0;

        _execute(t, cs, path, zf, amountIn);
        t.out = t.gross - t.fee;
        if (t.out < minOut) revert BelowMinOut();

        // notional from the priced side, rounded up
        t.usd = t.pxIn != 0 ? _usd(t.paid, t.pxIn, t.decIn) : _usd(t.gross, t.pxOut, t.decOut);
        if (t.usd > l.maxTradeUsd) revert TradeTooBig();
        if (t.unpriced && t.usd > t.unpricedCap) revert UnpricedCap();
        _consumeDaily(t.usd, l.maxDailyUsd);

        if (t.pxIn != 0 && t.pxOut != 0) {
            t.fair = Math.mulDiv(t.paid, t.pxIn * 10 ** t.decOut, t.pxOut * 10 ** t.decIn);
            if (t.out * 10_000 < t.fair * (10_000 - l.maxSlippageBps)) revert SlippageVsOracle();
        }

        // drawdown after the trade: a trade that would cross the line is refused
        if (l.maxDrawdownBps != 0 && _breach(accountValue(), l.maxDrawdownBps)) revert DrawdownBreach();

        lastTradeAt = uint40(block.timestamp);
        _emitTrade(t, path.length);
        return t.out;
    }

    function _emitTrade(T memory t, uint256 hops) internal {
        emit Trade(
            msg.sender,
            Currency.unwrap(t.cIn),
            Currency.unwrap(t.cOut),
            t.paid,
            t.out,
            t.fee,
            t.fair,
            t.pxIn,
            t.pxOut,
            t.usd,
            uint8(hops)
        );
    }

    function _execute(T memory t, Currency[] memory cs, PoolKey[] memory path, bool[] memory zf, uint256 amountIn)
        internal
    {
        (uint16 feeBps, address treasury) = _fee();
        (t.paid, t.gross, t.fee) = abi.decode(
            pm.unlock(abi.encode(cs, path, zf, amountIn, feeBps, treasury)), (uint256, uint256, uint256)
        );
    }

    /// @dev Checks the path: 1..3 hops, every pool allowlisted, every currency allowlisted and
    ///      distinct, each pool continuing from the last one's output. Hops that touch a currency
    ///      without a price need the pool's opt-in, and the smallest such cap applies.
    function _walkPath(T memory t, PoolKey[] memory path) internal view returns (Currency[] memory cs, bool[] memory zf) {
        uint256 n = path.length;
        if (n == 0 || n > MAX_HOPS) revert BadPath();
        cs = new Currency[](n + 1);
        zf = new bool[](n);
        cs[0] = t.cIn;
        if (!tokenCfg[Currency.unwrap(t.cIn)].allowed) revert TokenNotAllowed();
        t.unpricedCap = type(uint256).max;
        for (uint256 i; i < n; ++i) {
            PoolKey memory k = path[i];
            PoolCfg memory pc = poolCfg[k.toId()];
            if (!pc.allowed) revert PoolNotAllowed();
            if (Currency.unwrap(k.currency0) == Currency.unwrap(cs[i])) {
                zf[i] = true;
                cs[i + 1] = k.currency1;
            } else if (Currency.unwrap(k.currency1) == Currency.unwrap(cs[i])) {
                cs[i + 1] = k.currency0;
            } else {
                revert BadPath();
            }
            TokenCfg memory nx = tokenCfg[Currency.unwrap(cs[i + 1])];
            if (!nx.allowed) revert TokenNotAllowed();
            for (uint256 j; j <= i; ++j) {
                if (Currency.unwrap(cs[j]) == Currency.unwrap(cs[i + 1])) revert BadPath();
            }
            if (tokenCfg[Currency.unwrap(k.currency0)].kind == PriceKind.None || tokenCfg[Currency.unwrap(k.currency1)].kind == PriceKind.None) {
                if (!pc.unpricedOk) revert UnpricedNotAllowed();
                t.unpriced = true;
                if (pc.maxUnpricedUsd < t.unpricedCap) t.unpricedCap = pc.maxUnpricedUsd;
            }
        }
    }

    // ======================================================== v4 callback

    /// @inheritdoc IUnlockCallback
    /// @dev Only reachable inside an agent trade: the PoolManager calls back whoever called
    ///      unlock, and the reentrancy flag is set only during swap/swapPath.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(pm) || !_reentrancyGuardEntered()) revert NotPM();
        (Currency[] memory cs, PoolKey[] memory path, bool[] memory zf, uint256 amountIn, uint16 feeBps, address tr) =
            abi.decode(data, (Currency[], PoolKey[], bool[], uint256, uint16, address));
        uint256 n = path.length;
        int256[] memory net = new int256[](n + 1);
        int256 spec = -int256(amountIn);
        for (uint256 i; i < n; ++i) {
            bool z = zf[i];
            BalanceDelta d = pm.swap(
                path[i], SwapParams(z, spec, z ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1), ""
            );
            (int128 dIn, int128 dOut) = z ? (d.amount0(), d.amount1()) : (d.amount1(), d.amount0());
            net[i] += dIn;
            net[i + 1] += dOut;
            if (dOut <= 0) revert BadAmount();
            spec = -int256(dOut);
        }
        // input: we owe at most amountIn
        if (net[0] >= 0 || uint256(-net[0]) > amountIn) revert UnexpectedDebt();
        uint256 paid = uint256(-net[0]);
        // intermediates: partial fills can leave a positive remainder, which comes home
        for (uint256 k = 1; k < n; ++k) {
            if (net[k] < 0) revert UnexpectedDebt();
            if (net[k] > 0) pm.take(cs[k], address(this), uint256(net[k]));
        }
        uint256 gross = uint256(net[n]);
        uint256 fee = tr == address(0) ? 0 : gross * feeBps / 10_000;
        if (fee > 0) pm.take(cs[n], tr, fee);
        pm.take(cs[n], address(this), gross - fee);
        _pay(cs[0], paid);
        return abi.encode(paid, gross, fee);
    }

    function _pay(Currency c, uint256 amount) internal {
        if (Currency.unwrap(c) == address(0)) {
            pm.settle{value: amount}();
        } else {
            pm.sync(c);
            IERC20(Currency.unwrap(c)).safeTransfer(address(pm), amount);
            pm.settle();
        }
    }

    // ========================================================= accounting

    /// @notice Account value in USD 1e6: every listed, priced token at the oracle price. Tokens
    ///         without a price count as zero. Reverts if a priced token with a balance is stale.
    function accountValue() public view returns (uint256 v) {
        uint256 n = tokens.length;
        for (uint256 i; i < n; ++i) {
            address tk = tokens[i];
            TokenCfg memory c = tokenCfg[tk];
            if (c.kind == PriceKind.None) continue;
            uint256 b = tk == address(0) ? address(this).balance : IERC20(tk).balanceOf(address(this));
            if (b == 0) continue;
            v += Math.mulDiv(b, _px(c), 10 ** (uint256(c.decimals) + 2));
        }
    }

    /// @notice Oracle-implied output of selling `amountIn` of `tokenIn` for `tokenOut` (0 if
    ///         either side has no price). Agents use it to set minOut.
    function fairOut(address tokenIn, address tokenOut, uint256 amountIn) external view returns (uint256) {
        TokenCfg memory a = tokenCfg[tokenIn];
        TokenCfg memory b = tokenCfg[tokenOut];
        uint256 pa = _px(a);
        uint256 pb = _px(b);
        if (pa == 0 || pb == 0) return 0;
        return Math.mulDiv(amountIn, pa * 10 ** uint256(b.decimals), pb * 10 ** uint256(a.decimals));
    }

    /// @notice USD 1e6 the agent has traded in the rolling 24 h window (whole-dollar resolution).
    function dailyUsedUsd() public view returns (uint256) {
        return _dailyDollars(block.timestamp / 3600) * 1e6;
    }

    function tokenCount() external view returns (uint256) {
        return tokens.length;
    }

    /// @dev 1e8 USD price of a token; 0 for unpriced; reverts when a feed price is stale.
    function _px(TokenCfg memory c) internal view returns (uint256) {
        if (c.kind == PriceKind.Stable) return 1e8;
        if (c.kind == PriceKind.Feed) {
            uint256 p = oracle.oraclePx(c.asset);
            if (p == 0) revert OracleStale();
            return p;
        }
        return 0;
    }

    function _usd(uint256 amount, uint256 px, uint256 dec) internal pure returns (uint256) {
        return Math.mulDiv(amount, px, 10 ** (dec + 2), Math.Rounding.Ceil);
    }

    function _fee() internal view returns (uint16 bps, address tr) {
        bps = factory.feeBps();
        tr = factory.treasury();
        if (bps > MAX_FEE_BPS) bps = MAX_FEE_BPS;
        if (tr == address(0)) bps = 0;
    }

    /// @dev Applies the drawdown rule before a trade. Returns true (and halts) on a breach.
    function _drawdownPre(uint256 v) internal returns (bool) {
        uint256 hw = highWater;
        if (hw != 0 && _breach(v, limits.maxDrawdownBps)) {
            halted = true;
            emit Halted(v, hw);
            return true;
        }
        if (v > hw) _setHighWater(v);
        return false;
    }

    function _breach(uint256 v, uint16 dd) internal view returns (bool) {
        return v * 10_000 < highWater * (10_000 - dd);
    }

    function _setHighWater(uint256 v) internal {
        highWater = v;
        emit HighWaterSet(v);
    }

    /// @dev Account value without reverting (a stale price or a broken token gives ok = false),
    ///      so owner deposits and withdrawals can never be blocked.
    function _tryValue() internal view returns (uint256 v, bool ok) {
        (bool s, bytes memory r) = address(this).staticcall(abi.encodeCall(this.accountValue, ()));
        if (s && r.length == 32) return (abi.decode(r, (uint256)), true);
        return (0, false);
    }

    /// @dev Keeps the drawdown percentage meaningful across owner deposits and withdrawals:
    ///      scales the mark by value after / value before. Without prices it re-anchors instead.
    function _rescale(uint256 v0, bool ok0) internal {
        uint256 hw = highWater;
        if (hw == 0) return;
        (uint256 v1, bool ok1) = _tryValue();
        if (!ok0 || !ok1 || v0 == 0) {
            _setHighWater(0);
        } else {
            _setHighWater(Math.mulDiv(hw, v1, v0));
        }
    }

    /// @dev Rolling 24 h budget in one-hour buckets. Venue-neutral: a HyperCore order would
    ///      consume the same budget.
    function _consumeDaily(uint256 usd, uint64 maxDailyUsd) internal {
        uint256 hourNow = block.timestamp / 3600;
        uint256 dollars = (usd + 1e6 - 1) / 1e6;
        if ((_dailyDollars(hourNow) + dollars) * 1e6 > maxDailyUsd) revert DailyLimit();
        uint256 idx = hourNow % 24;
        uint256 slot = idx / 4;
        uint256 shift = (idx % 4) * 64;
        uint256 w = _buckets[slot];
        uint256 b = w >> shift;
        uint256 cur = uint24(b) == uint24(hourNow) ? uint40(b >> 24) : 0;
        uint256 packed = uint256(uint24(hourNow)) | (uint256(uint40(cur + dollars)) << 24);
        _buckets[slot] = (w & ~(uint256(type(uint64).max) << shift)) | (packed << shift);
    }

    function _dailyDollars(uint256 hourNow) internal view returns (uint256 sum) {
        for (uint256 s; s < 6; ++s) {
            uint256 w = _buckets[s];
            if (w == 0) continue;
            for (uint256 j; j < 4; ++j) {
                uint256 b = w >> (64 * j);
                uint256 h = uint24(b);
                uint256 d = uint40(b >> 24);
                if (d != 0 && h + 24 > hourNow && h <= hourNow) sum += d;
            }
        }
    }

    function _send(address token, uint256 amount) internal {
        if (token == address(0)) {
            (bool ok,) = owner.call{value: amount}("");
            if (!ok) revert SendFailed();
        } else {
            IERC20(token).safeTransfer(owner, amount);
        }
    }
}
