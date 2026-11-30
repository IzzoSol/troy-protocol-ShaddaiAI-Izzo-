// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {Deployers} from "v4-core/test/utils/Deployers.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {MockERC20} from "solmate/src/test/utils/mocks/MockERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

import {MandateFactory} from "../../src/mandates/MandateFactory.sol";
import {MandateAccount} from "../../src/mandates/MandateAccount.sol";
import {IMandateOracle} from "../../src/mandates/IMandate.sol";

/// Same read surface and staleness rule as PoseidonFeed: a tick older than maxAge reads 0.
contract MockFeed is IMandateOracle {
    uint32 public maxAge = 30;
    mapping(uint32 => uint64) public px;
    mapping(uint32 => uint40) public at;

    function set(uint32 asset, uint64 p) external {
        px[asset] = p;
        at[asset] = uint40(block.timestamp);
    }

    function oraclePx(uint32 asset) external view returns (uint64) {
        uint40 t = at[asset];
        return t != 0 && block.timestamp <= uint256(t) + maxAge ? px[asset] : 0;
    }
}

/// Local Elysium stand-in: fresh PoolManager, HYPE/USDC, HYPE/USDT (both $65) and HYPE/MEME
/// (1 HYPE = 1000 MEME, MEME has no oracle price), a mock Troy Oracle and one funded account.
abstract contract MandateBase is Test, Deployers {
    uint32 constant HYPE = 159;
    address constant NATIVE = address(0);

    MockFeed feed;
    MandateFactory factory;
    MandateAccount acct;
    MockERC20 usdc;
    MockERC20 usdt;
    MockERC20 meme;
    PoolKey kUsdc;
    PoolKey kUsdt;
    PoolKey kMeme;

    address owner = makeAddr("owner");
    address agentA = makeAddr("agent");
    address protocol = makeAddr("protocol");
    address treasury = makeAddr("treasury");
    address attacker = makeAddr("attacker");

    function setUp() public virtual {
        vm.warp(1_800_000_000);
        deployFreshManagerAndRouters();
        feed = new MockFeed();
        feed.set(HYPE, 65e8);

        usdc = new MockERC20("USDC", "USDC", 6);
        usdt = new MockERC20("USDT", "USDT", 6);
        meme = new MockERC20("MEME", "MEME", 18);
        vm.deal(address(this), 1_000_000 ether);
        for (uint256 i; i < 3; ++i) {
            MockERC20 t = i == 0 ? usdc : i == 1 ? usdt : meme;
            t.mint(address(this), 1e30);
            t.approve(address(modifyLiquidityRouter), type(uint256).max);
            t.approve(address(swapRouter), type(uint256).max);
        }

        kUsdc = _pool(address(usdc), _sqrt(65e6, 1e18), 1e18);
        kUsdt = _pool(address(usdt), _sqrt(65e6, 1e18), 1e18);
        kMeme = _pool(address(meme), _sqrt(1000, 1), 3e23);

        factory = new MandateFactory(manager, feed, protocol);
        vm.deal(owner, 10_000 ether);
        vm.prank(owner);
        acct = factory.create{value: 100 ether}();
        usdc.mint(owner, 1e12);
        meme.mint(owner, 1e24);
        vm.startPrank(owner);
        usdc.approve(address(acct), type(uint256).max);
        meme.approve(address(acct), type(uint256).max);
        acct.deposit(address(usdc), 10_000e6);
        _configure();
        vm.stopPrank();
    }

    /// sqrt(price) in Q96, price = raw token1 per raw token0
    function _sqrt(uint256 num, uint256 den) internal pure returns (uint160) {
        return uint160(Math.sqrt((num << 192) / den));
    }

    function _pool(address token, uint160 sqrtP, int256 liq) internal returns (PoolKey memory k) {
        k = PoolKey(Currency.wrap(NATIVE), Currency.wrap(token), 3000, 60, IHooks(address(0)));
        manager.initialize(k, sqrtP);
        modifyLiquidityRouter.modifyLiquidity{value: 200_000 ether}(
            k, ModifyLiquidityParams(-887220, 887220, liq, 0), ""
        );
    }

    function _limits() internal view returns (MandateAccount.Limits memory) {
        return MandateAccount.Limits({
            maxTradeUsd: 10_000e6,
            maxDailyUsd: 50_000e6,
            maxSlippageBps: 100,
            maxDrawdownBps: 2000,
            cooldown: 0,
            expiry: uint40(block.timestamp + 30 days)
        });
    }

    /// Owner setup in one multicall, the way the website would do it.
    function _configure() internal {
        bytes[] memory c = new bytes[](8);
        c[0] = abi.encodeCall(MandateAccount.setAgent, (agentA));
        c[1] = abi.encodeCall(MandateAccount.setLimits, (_limits()));
        c[2] = abi.encodeCall(MandateAccount.setToken, (NATIVE, true, MandateAccount.PriceKind.Feed, HYPE));
        c[3] = abi.encodeCall(MandateAccount.setToken, (address(usdc), true, MandateAccount.PriceKind.Stable, 0));
        c[4] = abi.encodeCall(MandateAccount.setToken, (address(usdt), true, MandateAccount.PriceKind.Stable, 0));
        c[5] = abi.encodeCall(MandateAccount.setToken, (address(meme), true, MandateAccount.PriceKind.None, 0));
        c[6] = abi.encodeCall(MandateAccount.setPool, (kUsdc, true, false, 0));
        c[7] = abi.encodeCall(MandateAccount.setPool, (kUsdt, true, false, 0));
        acct.multicall(c);
    }

    // ------------------------------------------------------------- helpers

    function _sellHype(uint256 amt) internal returns (uint256) {
        vm.prank(agentA);
        return acct.swap(kUsdc, true, amt, 0, block.timestamp);
    }

    function _buyHype(uint256 usdcAmt) internal returns (uint256) {
        vm.prank(agentA);
        return acct.swap(kUsdc, false, usdcAmt, 0, block.timestamp);
    }

    /// Someone else moves a pool (a sandwicher, or the agent's own second wallet).
    function _push(PoolKey memory k, bool zeroForOne, uint256 amountIn) internal {
        swapRouter.swap{value: zeroForOne ? amountIn : 0}(
            k,
            SwapParams(zeroForOne, -int256(amountIn), zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1),
            PoolSwapTest.TestSettings(false, false),
            ""
        );
    }

    /// Account value at the oracle, USD 1e6, without the contract's own code path.
    function _value() internal view returns (uint256) {
        uint256 p = feed.oraclePx(HYPE);
        return address(acct).balance * p / 1e20 + usdc.balanceOf(address(acct)) + usdt.balanceOf(address(acct));
    }

}
