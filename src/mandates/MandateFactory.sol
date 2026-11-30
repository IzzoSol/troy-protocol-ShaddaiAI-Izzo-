// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";

import {IMandateOracle, IMandateFactory} from "./IMandate.sol";
import {MandateAccount} from "./MandateAccount.sol";

/// @title MandateFactory (Troy Mandates)
/// @notice Deploys one MandateAccount per user mandate and holds the only protocol-level
///         setting: an optional fee on agent trades, at most 10 bps of output, 0 by default.
///         The PoolManager and the oracle are fixed here for every account it makes; moving to
///         a new oracle means a new factory, never a switch under live accounts.
contract MandateFactory is IMandateFactory {
    uint16 public constant MAX_FEE_BPS = 10;

    IPoolManager public immutable pm;
    IMandateOracle public immutable oracle;

    address public protocolOwner;
    address public treasury;
    uint16 public feeBps;

    mapping(address owner => address[]) internal _accounts;
    mapping(address account => bool) public isAccount;

    event AccountCreated(address indexed owner, address indexed account, uint256 index);
    event FeeSet(address treasury, uint16 feeBps);
    event ProtocolOwnerSet(address protocolOwner);

    error NotProtocolOwner();
    error FeeTooHigh();

    constructor(IPoolManager _pm, IMandateOracle _oracle, address _protocolOwner) {
        pm = _pm;
        oracle = _oracle;
        protocolOwner = _protocolOwner;
        emit ProtocolOwnerSet(_protocolOwner);
    }

    /// @notice Create an account owned by the caller, funded with any HYPE sent. Configure it
    ///         next (agent, limits, tokens, pools), in one transaction with its `multicall`.
    function create() external payable returns (MandateAccount a) {
        uint256 i = _accounts[msg.sender].length;
        a = new MandateAccount{salt: keccak256(abi.encode(msg.sender, i)), value: msg.value}(pm, oracle, msg.sender);
        _accounts[msg.sender].push(address(a));
        isAccount[address(a)] = true;
        emit AccountCreated(msg.sender, address(a), i);
    }

    function accountsOf(address owner) external view returns (address[] memory) {
        return _accounts[owner];
    }

    // ---------------------------------------------------------------- protocol

    /// @notice Set the protocol fee and where it goes. Capped at MAX_FEE_BPS; accounts cap it
    ///         again on their side.
    function setFee(address _treasury, uint16 _feeBps) external {
        if (msg.sender != protocolOwner) revert NotProtocolOwner();
        if (_feeBps > MAX_FEE_BPS) revert FeeTooHigh();
        treasury = _treasury;
        feeBps = _feeBps;
        emit FeeSet(_treasury, _feeBps);
    }

    /// @notice Hand the protocol role on. The zero address renounces it (fee frozen as is).
    function setProtocolOwner(address o) external {
        if (msg.sender != protocolOwner) revert NotProtocolOwner();
        protocolOwner = o;
        emit ProtocolOwnerSet(o);
    }
}
