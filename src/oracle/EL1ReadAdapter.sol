// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IHyperCoreReader} from "./IHyperCoreReader.sol";

/// @notice ASSUMED shape of the EL1Read precompile: the three calls PriceHistory needs, with
///         the same signatures and units as the ICoreRead model in src/interfaces/IElysiumCore.sol.
///         Declared here (not imported) so the oracle has no dependency on the rest of the repo.
interface IEL1Read {
    function oraclePx(uint32 asset) external view returns (uint64);
    function markPx(uint32 asset) external view returns (uint64);
    function fundingRate(uint32 asset) external view returns (int64);
}

/// @title EL1ReadAdapter
/// @notice Stateless, ownerless pass-through from IHyperCoreReader to the EL1Read precompile.
/// @dev REWRITE THIS FILE when the real ABI ships (selectors, units, struct returns). If the
///      precompile exposes the time of the attested HyperCore state, return it from
///      coreTimestamp(); the model does not, so this version assumes reads are live and
///      returns block.timestamp, which makes PriceHistory's source-lag check a no-op.
///      If the precompile reports time in milliseconds, convert to seconds here: PriceHistory
///      rejects a reader time that is further than maxSourceLag from block.timestamp in either
///      direction. Reverts of the precompile pass through; PriceHistory skips the sample.
contract EL1ReadAdapter is IHyperCoreReader {
    /// @notice The EL1Read precompile this adapter forwards to.
    IEL1Read public immutable el1Read;

    error ZeroAddress();

    constructor(address el1Read_) {
        if (el1Read_ == address(0)) revert ZeroAddress();
        el1Read = IEL1Read(el1Read_);
    }

    /// @inheritdoc IHyperCoreReader
    function oraclePx(uint32 asset) external view returns (uint64) {
        return el1Read.oraclePx(asset);
    }

    /// @inheritdoc IHyperCoreReader
    function markPx(uint32 asset) external view returns (uint64) {
        return el1Read.markPx(asset);
    }

    /// @inheritdoc IHyperCoreReader
    function fundingRate(uint32 asset) external view returns (int64) {
        return el1Read.fundingRate(asset);
    }

    /// @inheritdoc IHyperCoreReader
    function coreTimestamp() external view returns (uint64) {
        return uint64(block.timestamp);
    }
}
