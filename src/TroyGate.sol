// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {IElysiumCoreWriter, ICoreCallback, ICoreRead} from "./interfaces/IElysiumCore.sol";

/// @title TroyGate
/// @notice The gate between Elysium contracts and HyperCore. An account owner writes a
///         mandate for an operator contract (a vault, a hook, an agent): which assets, how
///         big, how much per day, how far the account may fall, until when. Every order the
///         operator sends is checked here first, then published as an intent that carries
///         Troy's builder code. Troy's registrar signs only intents that came through here.
/// @dev The registrar re-checks the mandate off-chain before signing, and anyone can halt an
///      operator whose HyperCore account breaches its drawdown line (read from the precompile).
contract TroyGate is ICoreCallback {
    // ------------------------------------------------------------------ types

    struct Mandate {
        address owner;          // who can change or revoke this mandate
        address coreAccount;    // the HyperCore account the operator trades for
        uint64 maxOrderSz;      // 1e8, per order
        uint64 maxAbsPosition;  // 1e8, per asset, worst case including in-flight orders
        uint64 maxDailyNotional; // USD 1e6, sum of order notional per UTC day
        uint16 maxDrawdownBps;  // halt when account value falls this far below its high-water mark
        uint40 expiry;          // unix seconds
        bool active;
        bool halted;
    }

    struct Order {
        address operator;
        uint32 asset;
        bool isBuy;
        uint64 sz;
    }

    // ---------------------------------------------------------------- storage

    uint8 public constant ACTION_LIMIT_ORDER = 1; // HyperCore action id for a limit order
    uint16 public constant MAX_BUILDER_FEE = 10;   // tenths of a bp => 1 bp hard ceiling

    IElysiumCoreWriter public immutable coreWriter;
    ICoreRead public immutable coreRead;

    address public admin;
    address public registrar;       // Troy's signer, bound for every account that joins
    address public builder;         // receives the builder fee on HyperCore
    uint16 public builderFee;       // tenths of a bp

    mapping(address operator => Mandate) public mandates;
    /// @notice Who may write a mandate over a HyperCore account, set by the account itself.
    mapping(address coreAccount => mapping(address manager => bool)) public accountManager;
    /// @dev Asset allow-lists are kept per mandate generation, so a released mandate's list
    ///      does not carry over to the next owner (see release()).
    mapping(address operator => uint32) internal _generation;
    mapping(address operator => mapping(uint32 generation => mapping(uint32 asset => bool))) internal _assetAllowed;
    mapping(address operator => mapping(uint32 asset => int64)) public filledPosition; // confirmed, 1e8
    mapping(address operator => mapping(uint32 asset => uint64)) public pendingBuy;     // in flight, 1e8
    mapping(address operator => mapping(uint32 asset => uint64)) public pendingSell;
    mapping(address operator => mapping(uint256 day => uint64)) public dailyNotional;
    mapping(address operator => uint64) public highWater;
    mapping(uint64 nonce => Order) public orders;

    // ----------------------------------------------------------------- events

    event MandateSet(address indexed operator, address indexed owner, address coreAccount, uint40 expiry);
    event AssetSet(address indexed operator, uint32 asset, bool allowed);
    event Revoked(address indexed operator);
    event Resumed(address indexed operator, uint64 highWater);
    event Released(address indexed operator);
    event AccountManagerSet(address indexed coreAccount, address indexed manager, bool ok);
    event AdminSet(address admin);
    event Halted(address indexed operator, uint64 accountValue, uint64 highWater);
    event GateOrder(
        address indexed operator, uint64 indexed nonce, uint32 asset, bool isBuy, uint64 limitPx, uint64 sz,
        bool reduceOnly, address builder, uint16 builderFee
    );
    event GateResult(address indexed operator, uint64 indexed nonce, bool ok, uint64 filledSz);
    event BuilderSet(address builder, uint16 fee);

    // ----------------------------------------------------------------- errors

    error NotAdmin();
    error NotOwner();
    error NotAccount();
    error NoPrice();
    error NotCoreWriter();
    error NoMandate();
    error MandateExpired();
    error OperatorHalted();
    error AssetNotAllowed();
    error OrderTooBig();
    error PositionLimit();
    error DailyLimit();
    error FeeAboveCeiling();
    error ZeroSize();

    /// @param _coreWriter the ElysiumCoreWriter predeploy
    /// @param _coreRead the HyperCore read precompile
    /// @param _registrar Troy's signer, bound for every account that joins
    /// @param _builder receives the builder fee on HyperCore
    /// @param _fee builder fee in tenths of a bp, at most MAX_BUILDER_FEE
    constructor(IElysiumCoreWriter _coreWriter, ICoreRead _coreRead, address _registrar, address _builder, uint16 _fee) {
        if (_fee > MAX_BUILDER_FEE) revert FeeAboveCeiling();
        coreWriter = _coreWriter;
        coreRead = _coreRead;
        admin = msg.sender;
        emit AdminSet(msg.sender);
        registrar = _registrar;
        builder = _builder;
        builderFee = _fee;
    }

    // ------------------------------------------------------------- mandates

    /// @notice A HyperCore account names (or removes) an address allowed to write mandates
    ///         over it. Called by the account itself.
    function setAccountManager(address manager, bool ok) external {
        accountManager[msg.sender][manager] = ok;
        emit AccountManagerSet(msg.sender, manager, ok);
    }

    /// @notice Whether `operator` may trade `asset` under its current mandate.
    function assetAllowed(address operator, uint32 asset) public view returns (bool) {
        return _assetAllowed[operator][_generation[operator]][asset];
    }

    /// @notice Write (or rewrite) the mandate for an operator. The caller becomes its owner and
    ///         must be the HyperCore account itself or a manager that account named: nobody
    ///         else can point an operator at an account. `assets` are added to the allow-list
    ///         (remove with setAsset).
    function setMandate(
        address operator,
        address coreAccount,
        uint64 maxOrderSz,
        uint64 maxAbsPosition,
        uint64 maxDailyNotional,
        uint16 maxDrawdownBps,
        uint40 expiry,
        uint32[] calldata assets
    ) external {
        Mandate storage m = mandates[operator];
        if (m.owner != address(0) && m.owner != msg.sender) revert NotOwner();
        if (coreAccount != msg.sender && !accountManager[coreAccount][msg.sender]) revert NotAccount();
        bool first = m.coreAccount != coreAccount;
        mandates[operator] = Mandate({
            owner: msg.sender,
            coreAccount: coreAccount,
            maxOrderSz: maxOrderSz,
            maxAbsPosition: maxAbsPosition,
            maxDailyNotional: maxDailyNotional,
            maxDrawdownBps: maxDrawdownBps,
            expiry: expiry,
            active: true,
            halted: false
        });
        uint32 gen = _generation[operator];
        for (uint256 i; i < assets.length; ++i) {
            _assetAllowed[operator][gen][assets[i]] = true;
            emit AssetSet(operator, assets[i], true);
        }
        if (first) {
            coreWriter.bind(coreAccount, registrar);
            highWater[operator] = coreRead.accountValue(coreAccount);
        }
        emit MandateSet(operator, msg.sender, coreAccount, expiry);
    }

    /// @notice Owner allows or removes one asset for the operator.
    function setAsset(address operator, uint32 asset, bool allowed) external {
        if (mandates[operator].owner != msg.sender) revert NotOwner();
        _assetAllowed[operator][_generation[operator]][asset] = allowed;
        emit AssetSet(operator, asset, allowed);
    }

    /// @notice Stop the operator immediately. The owner can also revoke the HyperCore agent
    ///         itself with one native action, which no Elysium code can override.
    function revoke(address operator) external {
        if (mandates[operator].owner != msg.sender) revert NotOwner();
        mandates[operator].active = false;
        emit Revoked(operator);
    }

    /// @notice Owner lifts a drawdown halt after review and resets the high-water mark.
    function resume(address operator) external {
        Mandate storage m = mandates[operator];
        if (m.owner != msg.sender) revert NotOwner();
        m.halted = false;
        uint64 v = coreRead.accountValue(m.coreAccount);
        highWater[operator] = v;
        emit Resumed(operator, v);
    }

    /// @notice Called by an operator to drop the mandate written for it, whoever wrote it. The
    ///         mandate, its owner and its asset list are cleared, so a stranger who wrote a
    ///         mandate for someone else's operator first cannot lock that operator out.
    ///         Orders already in flight still settle.
    function release() external {
        delete mandates[msg.sender];
        _generation[msg.sender] += 1;
        emit Released(msg.sender);
    }

    // --------------------------------------------------------------- orders

    /// @notice Called by an operator. Reverts on any mandate breach, so callers that must not
    ///         fail (a swap hook) wrap it in try/catch.
    function submitOrder(uint32 asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, uint8 tif)
        external
        returns (uint64 nonce)
    {
        Mandate storage m = mandates[msg.sender];
        if (m.owner == address(0) || !m.active) revert NoMandate();
        if (block.timestamp >= m.expiry) revert MandateExpired();
        if (m.halted) revert OperatorHalted();
        // a fresh breach halts and returns 0 instead of reverting, so the halt sticks
        if (_drawdownCheck(msg.sender, m)) return 0;
        if (!assetAllowed(msg.sender, asset)) revert AssetNotAllowed();
        if (sz == 0) revert ZeroSize();
        if (sz > m.maxOrderSz || sz > uint64(type(int64).max)) revert OrderTooBig();

        // worst case position if every in-flight order on this side fills
        int256 worst = int256(filledPosition[msg.sender][asset]);
        worst += isBuy ? int256(uint256(pendingBuy[msg.sender][asset]) + sz) : -int256(uint256(pendingSell[msg.sender][asset]) + sz);
        if (_abs(worst) > m.maxAbsPosition && !(reduceOnly && _reduces(msg.sender, asset, isBuy))) revert PositionLimit();

        _countNotional(m, asset, isBuy, limitPx, sz);

        if (isBuy) pendingBuy[msg.sender][asset] += sz;
        else pendingSell[msg.sender][asset] += sz;

        bytes memory action = encodeLimitOrder(asset, isBuy, limitPx, sz, reduceOnly, tif);
        nonce = coreWriter.emitIntent(m.coreAccount, action);
        orders[nonce] = Order(msg.sender, asset, isBuy, sz);
        emit GateOrder(msg.sender, nonce, asset, isBuy, limitPx, sz, reduceOnly, builder, builderFee);
    }

    /// @dev Adds the order's notional to today's total and reverts past the daily limit. A buy
    ///      counts at its limit price (it cannot fill above it). A sell fills at the market or
    ///      better, so it counts at the higher of its limit and the mark: a sell with a token
    ///      limit price cannot slip under the limit.
    function _countNotional(Mandate storage m, uint32 asset, bool isBuy, uint64 limitPx, uint64 sz) internal {
        uint256 px = limitPx;
        if (!isBuy) {
            uint64 mark = coreRead.markPx(asset);
            if (mark == 0) revert NoPrice();
            if (mark > px) px = mark;
        }
        uint256 day = block.timestamp / 1 days;
        uint256 used = uint256(dailyNotional[msg.sender][day]) + (uint256(sz) * px) / 1e10; // 1e8 * 1e8 -> USD 1e6
        if (used > m.maxDailyNotional) revert DailyLimit();
        dailyNotional[msg.sender][day] = uint64(used);
    }

    /// @notice HyperCore action bytes: version 1, action id, then the order fields, then the
    ///         builder fields the registrar attaches when it signs.
    function encodeLimitOrder(uint32 asset, bool isBuy, uint64 limitPx, uint64 sz, bool reduceOnly, uint8 tif)
        public
        view
        returns (bytes memory)
    {
        return abi.encodePacked(
            uint8(1), uint24(ACTION_LIMIT_ORDER), abi.encode(asset, isBuy, limitPx, sz, reduceOnly, tif, builder, builderFee)
        );
    }

    /// @inheritdoc ICoreCallback
    /// @dev result = abi.encode(uint64 filledSz). A miss or a reject releases the pending size.
    function onCoreResult(uint64 nonce, bool ok, bytes calldata result) external {
        if (msg.sender != address(coreWriter)) revert NotCoreWriter();
        Order memory o = orders[nonce];
        if (o.operator == address(0)) return; // unknown or already settled: idempotent
        delete orders[nonce];
        uint64 filled = ok && result.length >= 32 ? abi.decode(result, (uint64)) : 0;
        if (filled > o.sz) filled = o.sz;
        if (o.isBuy) {
            pendingBuy[o.operator][o.asset] -= o.sz;
            filledPosition[o.operator][o.asset] += int64(filled);
        } else {
            pendingSell[o.operator][o.asset] -= o.sz;
            filledPosition[o.operator][o.asset] -= int64(filled);
        }
        emit GateResult(o.operator, nonce, ok, filled);
        // tell the operator; a failing operator must not block settlement
        try ICoreCallback(o.operator).onCoreResult(nonce, ok, result) {} catch {}
    }

    // -------------------------------------------------------------- drawdown

    /// @notice Anyone may poke. Halts the operator if its HyperCore account value fell more
    ///         than maxDrawdownBps below its high-water mark.
    function checkDrawdown(address operator) external returns (bool halted) {
        return _drawdownCheck(operator, mandates[operator]);
    }

    /// @return true if this call halted the operator
    function _drawdownCheck(address operator, Mandate storage m) internal returns (bool) {
        if (m.halted || m.maxDrawdownBps == 0) return false;
        uint64 v = coreRead.accountValue(m.coreAccount);
        uint64 hw = highWater[operator];
        if (v > hw) {
            highWater[operator] = v;
            return false;
        }
        if (uint256(hw - v) * 10_000 > uint256(hw) * m.maxDrawdownBps) {
            m.halted = true;
            emit Halted(operator, v, hw);
            return true;
        }
        return false;
    }

    // ---------------------------------------------------------------- admin

    /// @notice Set the builder address and fee. The fee can never exceed the 1 bp ceiling.
    function setBuilder(address _builder, uint16 _fee) external {
        if (msg.sender != admin) revert NotAdmin();
        if (_fee > MAX_BUILDER_FEE) revert FeeAboveCeiling();
        builder = _builder;
        builderFee = _fee;
        emit BuilderSet(_builder, _fee);
    }

    /// @notice Hand the admin role (builder settings only) to a new address.
    function setAdmin(address a) external {
        if (msg.sender != admin) revert NotAdmin();
        admin = a;
        emit AdminSet(a);
    }

    // -------------------------------------------------------------- helpers

    function _reduces(address operator, uint32 asset, bool isBuy) internal view returns (bool) {
        int64 p = filledPosition[operator][asset];
        return isBuy ? p < 0 : p > 0;
    }

    function _abs(int256 x) internal pure returns (uint256) {
        return x < 0 ? uint256(-x) : uint256(x);
    }
}
