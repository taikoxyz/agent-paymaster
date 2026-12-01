// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {ServoPaymaster} from "../src/ServoPaymaster.sol";

/// @notice Deploys ServoPaymaster (Pimlico SingletonPaymasterV7 + Servo treasury sweep) to the target chain.
/// @dev Required env vars: DEPLOYER_PRIVATE_KEY, ENTRYPOINT_ADDRESS, QUOTE_SIGNER_ADDRESS,
/// SETTLEMENT_TOKEN_ADDRESS (USDC) and MIN_EXCHANGE_RATE (lowest accepted USDC base units per 1 ETH, e.g.
/// 1000000000 = 1000 USDC/ETH). Without a settlement policy the paymaster rejects every quote.
/// Optional: PAYMASTER_MANAGER_ADDRESS (defaults to deployer), BUNDLER_ADDRESS (the bundler submitter
/// EOA to allowlist; Servo quotes set allowAllBundlers = false, so an un-allowlisted bundler cannot land ops).
contract DeployServoPaymaster is Script {
    function run() external {
        uint256 deployerPrivateKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(deployerPrivateKey);
        address entryPointAddr = vm.envAddress("ENTRYPOINT_ADDRESS");
        address quoteSigner = vm.envAddress("QUOTE_SIGNER_ADDRESS");
        address manager = vm.envOr("PAYMASTER_MANAGER_ADDRESS", deployer);
        address settlementToken = vm.envAddress("SETTLEMENT_TOKEN_ADDRESS");
        uint256 minExchangeRate = vm.envUint("MIN_EXCHANGE_RATE");

        address[] memory signers = new address[](1);
        signers[0] = quoteSigner;

        vm.startBroadcast(deployerPrivateKey);
        ServoPaymaster paymaster = new ServoPaymaster(entryPointAddr, deployer, manager, signers);
        paymaster.setSettlementPolicy(settlementToken, minExchangeRate);
        address bundler = vm.envOr("BUNDLER_ADDRESS", address(0));
        if (bundler != address(0)) {
            address[] memory bundlers = new address[](1);
            bundlers[0] = bundler;
            paymaster.updateBundlerAllowlist(bundlers, true);
        }
        vm.stopBroadcast();

        console.log("ServoPaymaster deployed");
        console.log("  deployer:", deployer);
        console.log("  contract:", address(paymaster));
        console.log("  entryPoint:", entryPointAddr);
        console.log("  admin(owner):", deployer);
        console.log("  manager:", manager);
        console.log("  signer:", quoteSigner);
        console.log("  settlement token:", settlementToken);
        console.log("  min exchange rate:", minExchangeRate);
        if (bundler == address(0)) {
            console.log("  ACTION REQUIRED: admin/manager must call updateBundlerAllowlist([bundler], true)");
        } else {
            console.log("  allowlisted bundler:", bundler);
        }
    }
}
