// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {IElysiumCoreWriter, ICoreCallback, ICoreRead, ICoreBridge} from "../interfaces/IElysiumCore.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Test double for the predeploy + precompile. Records intents; tests play the
///         keeper by calling fill() later, which mirrors the async HyperCore result.
contract MockElysiumCore is IElysiumCoreWriter, ICoreRead, ICoreBridge {
    struct Intent {
        address caller;
        address coreAccount;
        bytes action;
    }

    uint64 public nextNonce = 1;
    mapping(uint64 => Intent) public intents;
    mapping(address => address) public registrarOf;
    mapping(uint32 => uint64) public mark;
    mapping(uint32 => int64) public funding;
    mapping(address => uint64) public value;
    mapping(address => mapping(uint32 => int64)) public pos;

    function bind(address coreAccount, address registrar) external {
        registrarOf[coreAccount] = registrar;
    }

    function emitIntent(address coreAccount, bytes calldata action) external returns (uint64 nonce) {
        nonce = nextNonce++;
        intents[nonce] = Intent(msg.sender, coreAccount, action);
    }

    function fundCallbackEscrow() external payable {}

    function actionOf(uint64 nonce) external view returns (bytes memory) {
        return intents[nonce].action;
    }

    /// @notice Keeper result: deliver to the contract that emitted the intent.
    function fill(uint64 nonce, bool ok, uint64 filledSz) external {
        ICoreCallback(intents[nonce].caller).onCoreResult(nonce, ok, abi.encode(filledSz));
    }

    /// @notice Keeper result that also reports the average fill price.
    function fillAt(uint64 nonce, bool ok, uint64 filledSz, uint64 avgPx) external {
        ICoreCallback(intents[nonce].caller).onCoreResult(nonce, ok, abi.encode(filledSz, avgPx));
    }

    // --------------------------------------------------------------- bridge
    // Instant in the mock; asynchronous in reality. HyperCore balances are held by this contract.
    function toCore(address token, uint256 amount) external {
        IERC20(token).transferFrom(msg.sender, address(this), amount);
    }

    function fromCore(address token, uint256 amount, address to) external {
        IERC20(token).transfer(to, amount);
    }

    // ---------------------------------------------------------------- reads
    function setMark(uint32 a, uint64 px) external { mark[a] = px; }
    function setFunding(uint32 a, int64 f) external { funding[a] = f; }
    function setValue(address acct, uint64 v) external { value[acct] = v; }
    mapping(uint32 => uint64) public oracle;
    mapping(uint32 => uint64[2]) public book;      // bid, ask size near mid
    mapping(uint32 => uint64) public impact;       // avg fill price returned for any size
    bool public readsBroken;
    function setOracle(uint32 a, uint64 px) external { oracle[a] = px; }
    function setDepth(uint32 a, uint64 bid, uint64 ask) external { book[a] = [bid, ask]; }
    function setImpact(uint32 a, uint64 px) external { impact[a] = px; }
    function breakReads(bool b) external { readsBroken = b; }

    function markPx(uint32 a) external view returns (uint64) { require(!readsBroken, "read down"); return mark[a]; }
    function oraclePx(uint32 a) external view returns (uint64) { require(!readsBroken, "read down"); return oracle[a]; }
    function depth(uint32 a, uint16) external view returns (uint64, uint64) { require(!readsBroken, "read down"); return (book[a][0], book[a][1]); }
    function quoteImpact(uint32 a, bool, uint64) external view returns (uint64) { return impact[a]; }
    function fundingRate(uint32 a) external view returns (int64) { return funding[a]; }
    function accountValue(address acct) external view returns (uint64) { return value[acct]; }
    function position(address acct, uint32 a) external view returns (int64) { return pos[acct][a]; }
}
