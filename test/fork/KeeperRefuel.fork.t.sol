// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {TroyClaims} from "../../src/TroyClaims.sol";

interface IERC6909PM {
    function balanceOf(address owner, uint256 id) external view returns (uint256);
    function setOperator(address operator, bool approved) external returns (bool);
    function approve(address spender, uint256 id, uint256 amount) external returns (bool);
    function allowance(address owner, address spender, uint256 id) external view returns (uint256);
    function transferFrom(address sender, address receiver, uint256 id, uint256 amount) external returns (bool);
}

/// @notice The keeper refuel path on a fork of Elysium mainnet, with the keeper's and the treasury's REAL
///         Hermes claims: (1) the keeper redeems its own cashback claims into native HYPE through
///         TroyClaims; (2) the treasury gives the keeper a capped allowance, the keeper pulls up to it
///         and no more.
/// forge test --match-contract KeeperRefuel --fork-url https://rpc.elysium.kinetiq.xyz -vv
contract KeeperRefuelFork is Test {
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    IERC6909PM constant C = IERC6909PM(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant KEEPER = 0x339066429e076CD40E4e59fD1A2624181f65c37D;
    address constant TREASURY = 0xc975eaAD1412338AA882506C39114B82c00654eD;
    Currency constant HYPE = Currency.wrap(address(0));

    TroyClaims tc;

    function setUp() public {
        tc = new TroyClaims(PM);
    }

    function test_keeperRedeemsItsOwnCashback() public {
        uint256 claims = C.balanceOf(KEEPER, 0);
        assertGt(claims, 0, "keeper holds cashback claims");
        uint256 gas0 = KEEPER.balance;
        vm.startPrank(KEEPER);
        C.setOperator(address(tc), true);
        tc.redeem(HYPE, claims, KEEPER);
        vm.stopPrank();
        assertEq(KEEPER.balance - gas0, claims, "claims became native HYPE in the keeper wallet");
        assertEq(C.balanceOf(KEEPER, 0), 0);
        console.log("keeper cashback redeemed (micro-HYPE):", claims / 1e12);
    }

    function test_treasuryAllowanceIsCapped() public {
        uint256 cap = 0.5 ether;
        vm.prank(TREASURY);
        C.approve(KEEPER, 0, cap);
        uint256 t0 = C.balanceOf(TREASURY, 0);
        vm.startPrank(KEEPER);
        C.transferFrom(TREASURY, KEEPER, 0, 0.1 ether);           // a normal refuel
        assertEq(C.allowance(TREASURY, KEEPER, 0), cap - 0.1 ether);
        vm.expectRevert();
        C.transferFrom(TREASURY, KEEPER, 0, cap);                  // more than what is left: refused
        C.setOperator(address(tc), true);
        tc.redeem(HYPE, 0.1 ether, KEEPER);
        vm.stopPrank();
        assertEq(t0 - C.balanceOf(TREASURY, 0), 0.1 ether, "treasury lost exactly the refuel");
        console.log("treasury claims (milli-HYPE):", t0 / 1e15);
    }
}
