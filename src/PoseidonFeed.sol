// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.26;

import {ICoreRead} from "./interfaces/IElysiumCore.sol";

/// @title PoseidonFeed
/// @notice Bridge until Elysium's native HyperCore reads ship: an approved pusher posts
///         Hyperliquid's mark, oracle and near-mid book depth for each asset. Implements the
///         same ICoreRead surface Poseidon reads, so switching to the native precompile is a
///         one-address change. Stale data reads as missing (0), which makes Poseidon charge its
///         base fee: a dead pusher can never raise fees.
/// @dev Centralised by design for this phase. What a pusher key can do is bounded on-chain:
///      - each push moves a price at most `maxStepBps` from the previous tick, and
///      - at most `maxWindowBps` from the price at the start of the current `windowSecs` window.
///      A push beyond a bound is clamped to it, never rejected, so the feed stays fresh and a
///      real fast move is followed over a few pushes. Only the owner can re-anchor a price
///      without bounds (`reseed`). The first tick of an asset is taken as pushed.
///      Depth is measured off-chain at the window the pusher is configured for; the `bps`
///      argument of depth() is ignored.
contract PoseidonFeed is ICoreRead {
    struct Tick {
        uint64 mark;   // 1e8
        uint64 oracle; // 1e8
        uint64 bidSz;  // 1e8, resting bids within the window
        uint64 askSz;  // 1e8, resting asks within the window
        uint40 at;     // block timestamp of the push
    }

    /// Prices at the start of the current deviation window.
    struct Anchor {
        uint64 mark;
        uint64 oracle;
        uint40 at;
    }

    /// @notice Hard ceilings the owner cannot lift.
    uint32 public constant MAX_MAX_AGE = 300;      // seconds
    uint16 public constant MAX_STEP_BPS = 2000;    // 20% per push
    uint16 public constant MAX_WINDOW_BPS = 5000;  // 50% per window
    uint32 public constant MIN_WINDOW_SECS = 60;

    address public owner;
    /// @notice Seconds after which a tick reads as missing.
    uint32 public maxAge = 30;
    /// @notice Largest move of mark or oracle in one push, in bps of the previous tick.
    uint16 public maxStepBps = 500;
    /// @notice Largest move of mark or oracle inside one window, in bps of the window's first price.
    uint16 public maxWindowBps = 2000;
    /// @notice Length of the deviation window in seconds.
    uint32 public windowSecs = 300;

    mapping(address => bool) public pusher;
    mapping(uint32 => Tick) public ticks;
    mapping(uint32 => Anchor) public anchors;

    event Pushed(uint32 indexed asset, uint64 mark, uint64 oracle, uint64 bidSz, uint64 askSz);
    /// @notice A push asked for prices outside the bounds; `Pushed` carries what was stored.
    event PushClamped(uint32 indexed asset, uint64 wantedMark, uint64 wantedOracle);
    event Reseeded(uint32 indexed asset, uint64 mark, uint64 oracle);
    event PusherSet(address pusher, bool ok);
    event MaxAgeSet(uint32 maxAge);
    event BoundsSet(uint16 maxStepBps, uint16 maxWindowBps, uint32 windowSecs);
    event OwnerSet(address owner);

    error NotOwner();
    error NotPusher();
    error BadTick();
    error BadParams();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// @param _owner sets pushers and bounds, can re-anchor a price
    /// @param _pusher the first approved pusher key
    constructor(address _owner, address _pusher) {
        owner = _owner;
        pusher[_pusher] = true;
        emit OwnerSet(_owner);
        emit PusherSet(_pusher, true);
    }

    // ----------------------------------------------------------------- pushes

    /// @notice Post a tick for one asset. Prices are 1e8 and must be non-zero; a price outside
    ///         the step or window bound is clamped to the bound.
    function push(uint32 asset, uint64 mark, uint64 oracle, uint64 bidSz, uint64 askSz) public {
        if (!pusher[msg.sender]) revert NotPusher();
        if (mark == 0 || oracle == 0) revert BadTick();
        Tick memory last = ticks[asset];
        uint64 m = mark;
        uint64 o = oracle;
        if (last.at == 0) {
            anchors[asset] = Anchor(mark, oracle, uint40(block.timestamp));
        } else {
            Anchor memory a = anchors[asset];
            if (block.timestamp >= uint256(a.at) + windowSecs) {
                a = Anchor(last.mark, last.oracle, uint40(block.timestamp));
                anchors[asset] = a;
            }
            m = _bound(mark, last.mark, a.mark);
            o = _bound(oracle, last.oracle, a.oracle);
            if (m != mark || o != oracle) emit PushClamped(asset, mark, oracle);
        }
        ticks[asset] = Tick(m, o, bidSz, askSz, uint40(block.timestamp));
        emit Pushed(asset, m, o, bidSz, askSz);
    }

    /// @notice Post ticks for several assets. `data` holds mark, oracle, bidSz, askSz per asset.
    function pushMany(uint32[] calldata assets, uint64[] calldata data) external {
        if (data.length != assets.length * 4) revert BadTick();
        for (uint256 i; i < assets.length; ++i) {
            push(assets[i], data[4 * i], data[4 * i + 1], data[4 * i + 2], data[4 * i + 3]);
        }
    }

    /// @notice Owner re-anchors an asset without bounds, e.g. after a long outage. Depth is
    ///         cleared; the next push restores it.
    function reseed(uint32 asset, uint64 mark, uint64 oracle) external onlyOwner {
        if (mark == 0 || oracle == 0) revert BadTick();
        anchors[asset] = Anchor(mark, oracle, uint40(block.timestamp));
        ticks[asset] = Tick(mark, oracle, 0, 0, uint40(block.timestamp));
        emit Reseeded(asset, mark, oracle);
    }

    /// @dev Clamps `want` to the overlap of the step band around `last` and the window band
    ///      around `anchor`. Each band is at least one unit wide so tiny prices can still move.
    function _bound(uint64 want, uint64 last, uint64 anchor) internal view returns (uint64) {
        uint256 step = uint256(last) * maxStepBps / 10_000;
        if (step == 0) step = 1;
        uint256 win = uint256(anchor) * maxWindowBps / 10_000;
        if (win == 0) win = 1;
        uint256 lo = last > step ? last - step : 1;
        uint256 hi = uint256(last) + step;
        uint256 wLo = anchor > win ? anchor - win : 1;
        uint256 wHi = uint256(anchor) + win;
        if (wLo > lo) lo = wLo;
        if (wHi < hi) hi = wHi;
        if (hi > type(uint64).max) hi = type(uint64).max;
        // bands no longer overlap (bounds were tightened mid-window): hold until the next window
        if (lo > hi) return last;
        if (want < lo) return uint64(lo);
        if (want > hi) return uint64(hi);
        return want;
    }

    // ------------------------------------------------------------------ views

    /// @notice Whether the asset has a tick younger than `maxAge`.
    function fresh(uint32 asset) public view returns (bool) {
        uint40 at = ticks[asset].at;
        return at != 0 && block.timestamp <= uint256(at) + maxAge;
    }

    /// @notice Block timestamp of the asset's last tick (0 = never pushed).
    function updatedAt(uint32 asset) external view returns (uint40) {
        return ticks[asset].at;
    }

    // ------------------------------------------------------------ ICoreRead

    /// @inheritdoc ICoreRead
    function markPx(uint32 asset) external view returns (uint64) {
        return fresh(asset) ? ticks[asset].mark : 0;
    }

    /// @inheritdoc ICoreRead
    function oraclePx(uint32 asset) external view returns (uint64) {
        return fresh(asset) ? ticks[asset].oracle : 0;
    }

    /// @inheritdoc ICoreRead
    function depth(uint32 asset, uint16) external view returns (uint64, uint64) {
        if (!fresh(asset)) return (0, 0);
        Tick memory t = ticks[asset];
        return (t.bidSz, t.askSz);
    }

    /// @notice Not served by the feed (always 0): Poseidon does not use it.
    function fundingRate(uint32) external pure returns (int64) { return 0; }

    /// @notice Not served by the feed (always 0): Poseidon does not use it.
    function accountValue(address) external pure returns (uint64) { return 0; }

    /// @notice Not served by the feed (always 0): Poseidon does not use it.
    function position(address, uint32) external pure returns (int64) { return 0; }

    /// @notice Not served by the feed (always 0): Poseidon does not use it.
    function quoteImpact(uint32, bool, uint64) external pure returns (uint64) { return 0; }

    // ---------------------------------------------------------------- admin

    /// @notice Approve or remove a pusher key.
    function setPusher(address p, bool ok) external onlyOwner {
        pusher[p] = ok;
        emit PusherSet(p, ok);
    }

    /// @notice Seconds after which a tick reads as missing, 1 to MAX_MAX_AGE.
    function setMaxAge(uint32 s) external onlyOwner {
        if (s == 0 || s > MAX_MAX_AGE) revert BadParams();
        maxAge = s;
        emit MaxAgeSet(s);
    }

    /// @notice Set the per-push and per-window deviation bounds, within the hard ceilings.
    function setBounds(uint16 _maxStepBps, uint16 _maxWindowBps, uint32 _windowSecs) external onlyOwner {
        if (
            _maxStepBps == 0 || _maxStepBps > MAX_STEP_BPS || _maxWindowBps < _maxStepBps
                || _maxWindowBps > MAX_WINDOW_BPS || _windowSecs < MIN_WINDOW_SECS
        ) revert BadParams();
        maxStepBps = _maxStepBps;
        maxWindowBps = _maxWindowBps;
        windowSecs = _windowSecs;
        emit BoundsSet(_maxStepBps, _maxWindowBps, _windowSecs);
    }

    /// @notice Hand the feed to a new owner. The zero address gives up ownership for good.
    function setOwner(address o) external onlyOwner {
        owner = o;
        emit OwnerSet(o);
    }
}
