// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IHyperCoreReader} from "./IHyperCoreReader.sol";

/// @notice Test double for IHyperCoreReader (also usable as a fake EL1Read precompile behind
///         EL1ReadAdapter, since the three value selectors match). Not for production.
contract MockHyperCoreReader is IHyperCoreReader {
    mapping(uint32 => uint64) public oraclePx;
    mapping(uint32 => uint64) public markPx;
    mapping(uint32 => int64) public fundingRate;
    /// @dev Seconds the reported core time trails block.timestamp.
    uint64 public lag;
    bool public broken;

    function setOracle(uint32 a, uint64 px) external { oraclePx[a] = px; }
    function setMark(uint32 a, uint64 px) external { markPx[a] = px; }
    function setFunding(uint32 a, int64 r) external { fundingRate[a] = r; }
    function setLag(uint64 s) external { lag = s; }
    function setBroken(bool b) external { broken = b; }

    function coreTimestamp() external view returns (uint64) {
        require(!broken, "reader down");
        return block.timestamp > lag ? uint64(block.timestamp) - lag : 0;
    }
}
