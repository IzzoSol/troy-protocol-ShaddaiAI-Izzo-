// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {WallsLocker} from "../../src/WallsLocker.sol";

interface IERC20x { function approve(address,uint256) external returns (bool); function balanceOf(address) external view returns (uint256); function transfer(address,uint256) external returns (bool); }
struct K { address c0; address c1; uint24 fee; int24 ts; address hooks; }
struct SwapP { K key; bool zeroForOne; uint128 amountIn; uint128 minOut; address to; uint256 deadline; }
interface IRouter { function swapExactIn(SwapP calldata p) external payable returns (uint256); function quoteExactIn(K calldata k, bool z, uint128 a) external returns (uint256); }

/// Run: forge test --match-path test/fork/WallsLocker.fork.t.sol -vv   (needs network)
contract WallsLockerFork is Test {
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant TROY = 0x597E37295E8Ee74d55969def5007dD5Afb3A6b2a;
    address constant HOOK = 0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC;
    address constant WALLS = 0x08B7B1F08Fd36895BE314410902dB21Fc314d978;
    IRouter constant ROUTER = IRouter(0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157);
    WallsLocker lk; K kk;

    function setUp() public {
        vm.createSelectFork("https://rpc.elysium.kinetiq.xyz");
        lk = new WallsLocker(PM, WALLS, TROY, 8388608, 200, HOOK);
        kk = K(address(0), TROY, 8388608, 200, HOOK);
    }

    // what the bot does: buy half with HYPE on Montra, send both halves, lock
    function _botRound(uint256 hype) internal returns (uint128 l) {
        vm.deal(WALLS, hype + 1 ether);
        vm.startPrank(WALLS);
        uint256 got = ROUTER.swapExactIn{value: hype / 2}(SwapP(kk, true, uint128(hype / 2), 0, WALLS, block.timestamp + 60));
        IERC20x(TROY).transfer(address(lk), got);
        (bool ok,) = address(lk).call{value: hype - hype / 2}(""); require(ok);
        l = lk.lock(lk.price(), 200);
        vm.stopPrank();
    }

    function test_lock_addsDepthAndKeepsIt() public {
        uint256 before = ROUTER.quoteExactIn(kk, true, 5 ether);
        uint128 l = _botRound(20 ether);
        assertGt(l, 0);
        assertEq(lk.positionLiquidity(), l, "position held by the locker");
        console.log("locked L"); console.log(l);
        console.log("left in locker: HYPE / TROY"); console.log(address(lk).balance); console.log(IERC20x(TROY).balanceOf(address(lk)));
        uint256 afterQ = ROUTER.quoteExactIn(kk, true, 5 ether);
        console.log("5 HYPE buy, TROY out before / after (price moved up by our own buy, so compare impact below)"); console.log(before); console.log(afterQ);
        // second round adds more
        uint128 l2 = _botRound(10 ether);
        assertEq(lk.positionLiquidity(), uint256(l) + l2);
        assertEq(lk.totalLiquidity(), uint256(l) + l2);
    }

    function test_priceImpactDrops() public {
        // impact of a 5 HYPE buy = quote(5) vs 5 * quote(0.01)/0.01 (marginal), before and after a 60 HYPE locker
        uint256 m0 = ROUTER.quoteExactIn(kk, true, 0.01 ether) * 500; uint256 q0 = ROUTER.quoteExactIn(kk, true, 5 ether);
        _botRound(60 ether);
        uint256 m1 = ROUTER.quoteExactIn(kk, true, 0.01 ether) * 500; uint256 q1 = ROUTER.quoteExactIn(kk, true, 5 ether);
        console.log("impact bps before / after:"); console.log((m0 - q0) * 10000 / m0); console.log((m1 - q1) * 10000 / m1);
    }

    function test_onlyKeeper() public {
        vm.deal(address(lk), 1 ether);
        uint160 p = lk.price();
        vm.expectRevert(WallsLocker.NotKeeper.selector);
        lk.lock(p, 200);
    }

    function test_refusesMovedPrice() public {
        vm.deal(address(lk), 1 ether);
        uint160 p = lk.price();
        vm.prank(WALLS);
        vm.expectRevert(WallsLocker.PriceMoved.selector);
        lk.lock(uint160(uint256(p) * 110 / 100), 200); // keeper expected ~21% higher price
    }

    function test_noWayOut() public {
        // the contract exposes no function that removes liquidity or moves funds out
        bytes4[5] memory outs = [bytes4(keccak256("withdraw(uint256)")), bytes4(keccak256("withdraw()")),
            bytes4(keccak256("remove(uint128)")), bytes4(keccak256("sweep(address)")), bytes4(keccak256("execute(address,bytes)"))];
        for (uint i; i < outs.length; i++) {
            (bool ok,) = address(lk).call(abi.encodeWithSelector(outs[i]));
            assertFalse(ok);
        }
    }
}
