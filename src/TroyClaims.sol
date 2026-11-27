// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {Currency, CurrencyLibrary} from "v4-core/src/types/Currency.sol";

/// @title TroyClaims
/// @notice Turns Uniswap v4 ERC-6909 claims into the tokens behind them. Hermes pays its
///         cashback and Troy's share, and Poseidon pays Troy's cut, as claims on the PoolManager
///         so that a payout can never block a swap. A claim can only be redeemed inside
///         PoolManager.unlock, which a plain wallet cannot call; this contract does it for the
///         caller.
/// @dev How to use, from the wallet that holds the claims:
///        1. PoolManager.approve(address(TroyClaims), currencyId, amount)   (currencyId = uint160(token))
///           or PoolManager.setOperator(address(TroyClaims), true) once for every currency
///        2. TroyClaims.redeem(currency, amount, to)
///      The contract only ever burns the caller's own claims, so an approval given to it cannot
///      be used by anyone else. It holds no funds and has no owner.
contract TroyClaims is IUnlockCallback {
    using CurrencyLibrary for Currency;

    IPoolManager public immutable poolManager;

    event Redeemed(address indexed holder, Currency indexed currency, uint256 amount, address to);

    error NotPoolManager();
    error ZeroAmount();

    /// @param _poolManager the Uniswap v4 PoolManager that holds the claims
    constructor(IPoolManager _poolManager) {
        poolManager = _poolManager;
    }

    /// @notice Claims of `currency` held by `holder`.
    function claimsOf(address holder, Currency currency) public view returns (uint256) {
        return poolManager.balanceOf(holder, currency.toId());
    }

    /// @notice Burn `amount` of the caller's claims on `currency` and send the tokens to `to`.
    function redeem(Currency currency, uint256 amount, address to) public {
        if (amount == 0) revert ZeroAmount();
        poolManager.unlock(abi.encode(msg.sender, currency, amount, to));
        emit Redeemed(msg.sender, currency, amount, to);
    }

    /// @notice Redeem every claim the caller holds on `currency`.
    /// @return amount the amount redeemed
    function redeemAll(Currency currency, address to) external returns (uint256 amount) {
        amount = claimsOf(msg.sender, currency);
        redeem(currency, amount, to);
    }

    /// @inheritdoc IUnlockCallback
    /// @dev Only reachable through redeem(): the PoolManager calls back whoever called unlock.
    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (address holder, Currency currency, uint256 amount, address to) = abi.decode(data, (address, Currency, uint256, address));
        poolManager.burn(holder, currency.toId(), amount); // needs the holder's approval
        poolManager.take(currency, to, amount);
        return "";
    }
}
