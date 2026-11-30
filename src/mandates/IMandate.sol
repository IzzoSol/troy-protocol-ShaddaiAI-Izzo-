// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice The one price read a mandate account needs. Troy Oracle (PoseidonFeed) serves it
///         today and returns 0 once a tick is older than its maxAge (30 s). Elysium's native
///         HyperCore read precompile (ICoreRead.oraclePx) has the same shape, so moving to it
///         is a new factory pointing at a new address, nothing else.
interface IMandateOracle {
    /// @notice Hyperliquid oracle price of `asset`, 1e8 USD. 0 = missing or stale.
    function oraclePx(uint32 asset) external view returns (uint64);
}

/// @notice What an account reads from the factory that made it: the protocol fee.
interface IMandateFactory {
    /// @notice Protocol fee on agent trades, bps of the output. Never above 10.
    function feeBps() external view returns (uint16);
    /// @notice Where the protocol fee goes. 0 = no fee.
    function treasury() external view returns (address);
}
