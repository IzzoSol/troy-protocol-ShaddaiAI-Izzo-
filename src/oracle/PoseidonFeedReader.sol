// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IHyperCoreReader} from "./IHyperCoreReader.sol";
import {IPoseidonFeed} from "./IPoseidonFeed.sol";

/// @title PoseidonFeedReader
/// @notice Lets PriceHistory record Troy Oracle (PoseidonFeed) prices. Stateless and ownerless.
/// @dev The feed already reads 0 once a tick is older than its maxAge, and PriceHistory skips a
///      zero, so a dead keeper leaves gaps in the record instead of old prices. coreTimestamp is
///      the block time: freshness is enforced by the feed, not by PriceHistory's lag check.
///      Funding is not served; a funding feed cannot be created on this reader.
contract PoseidonFeedReader is IHyperCoreReader {
    IPoseidonFeed public immutable feed;

    error ZeroAddress();
    error NotServed();

    constructor(IPoseidonFeed feed_) {
        if (address(feed_) == address(0)) revert ZeroAddress();
        feed = feed_;
    }

    function oraclePx(uint32 asset) external view returns (uint64) {
        return feed.oraclePx(asset);
    }

    function markPx(uint32 asset) external view returns (uint64) {
        return feed.markPx(asset);
    }

    function fundingRate(uint32) external pure returns (int64) {
        revert NotServed();
    }

    function coreTimestamp() external view returns (uint64) {
        return uint64(block.timestamp);
    }
}
