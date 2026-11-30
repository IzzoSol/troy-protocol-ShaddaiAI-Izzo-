// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @notice The read surface of the deployed Troy Oracle (PoseidonFeed).
///         Prices are 1e8 USD. markPx / oraclePx return 0 once a tick is older than maxAge.
interface IPoseidonFeed {
    function ticks(uint32 asset)
        external
        view
        returns (uint64 mark, uint64 oracle, uint64 bidSz, uint64 askSz, uint40 at);
    function markPx(uint32 asset) external view returns (uint64);
    function oraclePx(uint32 asset) external view returns (uint64);
    function fresh(uint32 asset) external view returns (bool);
    function maxAge() external view returns (uint32);
    function owner() external view returns (address);
    function push(uint32 asset, uint64 mark, uint64 oracle, uint64 bidSz, uint64 askSz) external;
    function setPusher(address p, bool ok) external;
}
