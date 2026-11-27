// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/// @title IHyperCoreReader
/// @notice The only surface PriceHistory needs from HyperCore: three current values per perp
///         asset index and the time of the HyperCore state they were read from.
/// @dev The real EL1Read precompile ABI is not published yet. PriceHistory never talks to the
///      precompile directly; it talks to an adapter that implements this interface, so the
///      precompile's final shape only changes the adapter. Units follow the model in
///      src/interfaces/IElysiumCore.sol (ICoreRead): prices are 1e8 fixed point, funding is
///      the hourly rate in 1e-8 (positive = longs pay shorts).
///
///      What PriceHistory does with an implementation's answers:
///      - a call that reverts, or returns fewer than 32 bytes, is treated as "no reading" and
///        the sample is skipped (it never reverts the poke);
///      - a returned word that does not fit the declared type (a price above uint64, funding
///        outside int64) is treated the same way;
///      - a failing precompile usually consumes all the gas it was given. An adapter that can
///        hit that case should catch it cheaply, or pokers lose the gas of that transaction.
interface IHyperCoreReader {
    /// @return Oracle (index) price of `asset`, 1e8. 0 means "no price".
    function oraclePx(uint32 asset) external view returns (uint64);

    /// @return Mark price of `asset`, 1e8. 0 means "no price".
    function markPx(uint32 asset) external view returns (uint64);

    /// @return Current funding rate of `asset` per hour, 1e-8, positive = longs pay shorts.
    function fundingRate(uint32 asset) external view returns (int64);

    /// @return Unix time, in SECONDS, of the HyperCore state the values above come from.
    ///         PriceHistory skips samples when this is more than its `maxSourceLag` away from
    ///         block.timestamp in either direction, so a millisecond value disables every feed.
    function coreTimestamp() external view returns (uint64);
}
