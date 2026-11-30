// SPDX-License-Identifier: BUSL-1.1
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";

import {MandateFactory} from "../../src/mandates/MandateFactory.sol";
import {MandateAccount} from "../../src/mandates/MandateAccount.sol";
import {IMandateOracle} from "../../src/mandates/IMandate.sol";

/// @notice DRY RUN ONLY. Simulates deploying the Troy Mandates factory on Elysium and creating
///         one example account (HYPE + USDC, the hookless HYPE/USDC 0.3% pool). Refuses to run
///         with --broadcast: Troy Mandates is a tested prototype, not audited, not deployed.
/// Run: forge script script/mandates/DeployMandates.s.sol --fork-url https://rpc.elysium.kinetiq.xyz
/// env (optional): PROTOCOL_OWNER (default: the script sender), AGENT (example agent address)
contract DeployMandates is Script {
    IPoolManager constant PM = IPoolManager(0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1);
    address constant TROY_ORACLE = 0x289eCEa47D1342EF099c1E46a3501b74B488dB22; // PoseidonFeed
    address constant USDC = 0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65;
    uint32 constant HYPE = 159;

    function run() external {
        require(
            !vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) && !vm.isContext(VmSafe.ForgeContext.ScriptResume),
            "DeployMandates is dry-run only: remove --broadcast"
        );
        address sender = msg.sender;
        address protocolOwner = vm.envOr("PROTOCOL_OWNER", sender);
        address agent = vm.envOr("AGENT", address(0xA9E17));

        vm.startPrank(sender);
        MandateFactory factory = new MandateFactory(PM, IMandateOracle(TROY_ORACLE), protocolOwner);
        console.log("MandateFactory (simulated):", address(factory));
        console.log("  protocol owner:          ", protocolOwner);
        console.log("  fee bps:                 ", factory.feeBps());

        MandateAccount acct = factory.create();
        PoolKey memory key = PoolKey(Currency.wrap(address(0)), Currency.wrap(USDC), 3000, 60, IHooks(address(0)));
        bytes[] memory c = new bytes[](5);
        c[0] = abi.encodeCall(MandateAccount.setAgent, (agent));
        c[1] = abi.encodeCall(
            MandateAccount.setLimits,
            (
                MandateAccount.Limits({
                    maxTradeUsd: 1_000e6,
                    maxDailyUsd: 5_000e6,
                    maxSlippageBps: 100,
                    maxDrawdownBps: 1500,
                    cooldown: 30,
                    expiry: uint40(block.timestamp + 30 days)
                })
            )
        );
        c[2] = abi.encodeCall(MandateAccount.setToken, (address(0), true, MandateAccount.PriceKind.Feed, HYPE));
        c[3] = abi.encodeCall(MandateAccount.setToken, (USDC, true, MandateAccount.PriceKind.Stable, 0));
        c[4] = abi.encodeCall(MandateAccount.setPool, (key, true, false, 0));
        acct.multicall(c);
        vm.stopPrank();

        console.log("Example account (simulated):", address(acct));
        console.log("  owner:                    ", acct.owner());
        console.log("  agent:                    ", acct.agent());
        console.log("  pool id:");
        console.logBytes32(keccak256(abi.encode(key)));
        console.log("Nothing was broadcast.");
    }
}
