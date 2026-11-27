// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

/// @notice MODEL of Kinetiq's ElysiumCoreWriter predeploy, written from the public docs
///         (elysium.kinetiq.xyz/docs/trading-on-hypercore-from-elysium, updated 2026-11-03).
///         The real ABI ships with the ArbOS upgrade ~4 weeks after mainnet. Everything
///         Troy touches goes through this one interface so the swap is a single file.
/// @dev Docs flow: a contract binds its HyperCore account and names a registrar (Kinetiq's
///      signer or our own), emits order intents, and the registrar signs each intent as the
///      account's trade-only API agent. Outcomes can be called back if a gas escrow is funded.
interface IElysiumCoreWriter {
    /// @notice Bind `coreAccount` to the caller and name the registrar that signs its intents.
    function bind(address coreAccount, address registrar) external;
    /// @notice Publish an order intent for `coreAccount`.
    /// @return nonce identifies the intent in the later callback
    function emitIntent(address coreAccount, bytes calldata action) external returns (uint64 nonce);
    /// @notice Fund the gas escrow that pays for outcome callbacks.
    function fundCallbackEscrow() external payable;
}

/// @notice Receiver for asynchronous HyperCore outcomes. There is no atomicity between
///         Elysium and HyperCore, so results arrive in a later block and may be partial.
interface ICoreCallback {
    /// @notice Outcome of the intent `nonce`. `result` is venue-specific.
    function onCoreResult(uint64 nonce, bool ok, bytes calldata result) external;
}

/// @notice MODEL of the HyperCore read precompile (same upgrade). Units follow HyperCore:
///         prices and sizes are 1e8 fixed point, account value is USD with 6 decimals.
interface ICoreRead {
    /// @notice Perp mark price, 1e8.
    function markPx(uint32 asset) external view returns (uint64);
    /// @return funding rate per hour in 1e-8 (positive = longs pay shorts)
    function fundingRate(uint32 asset) external view returns (int64);
    /// @notice Account value in USD, 6 decimals.
    function accountValue(address coreAccount) external view returns (uint64);
    /// @return signed position size, 1e8 (negative = short)
    function position(address coreAccount, uint32 asset) external view returns (int64);
    /// @notice Oracle (index) price, 1e8. Mark below oracle = perp sellers in control.
    function oraclePx(uint32 asset) external view returns (uint64);
    /// @notice Resting size on each side within `bps` of mid, 1e8. Docs list depth and
    ///         imbalance aggregates; this is the shape Troy assumes.
    function depth(uint32 asset, uint16 bps) external view returns (uint64 bidSz, uint64 askSz);
    /// @notice Average fill price for a taker order of `sz` against the live book, 1e8.
    ///         0 when the book cannot fill it. Docs list "slippage aggregates".
    function quoteImpact(uint32 asset, bool isBuy, uint64 sz) external view returns (uint64 avgPx);
}

/// @notice ASSUMPTION, not in Kinetiq's docs yet: moving tokens between an Elysium contract
///         and its bound HyperCore account. Both legs are asynchronous in reality; Troy only
///         relies on them eventually completing, never on them completing in the same block.
interface ICoreBridge {
    /// @notice Move `amount` of `token` from the caller to its HyperCore account.
    function toCore(address token, uint256 amount) external;
    /// @notice Move `amount` of `token` from the caller's HyperCore account to `to` on Elysium.
    function fromCore(address token, uint256 amount, address to) external;
}
