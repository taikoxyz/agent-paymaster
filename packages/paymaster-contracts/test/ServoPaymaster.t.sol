// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {PackedUserOperation} from "account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";

import {ServoPaymaster} from "../src/ServoPaymaster.sol";
import {PostOpMode} from "pimlico-singleton-paymaster/src/interfaces/PostOpMode.sol";
import {BaseSingletonPaymaster} from "pimlico-singleton-paymaster/src/base/BaseSingletonPaymaster.sol";
import {MockEntryPoint} from "./mocks/MockEntryPoint.sol";
import {MockERC20Permit} from "./mocks/MockERC20Permit.sol";

/// @notice Tests for `ServoPaymaster`, the thin wrapper over Pimlico's SingletonPaymasterV7.
/// @dev Covers ERC-20 mode happy path, signature failures, postOp settlement, treasury routing, and the
/// `withdrawToken` admin sweep. Tests drive `validatePaymasterUserOp` / `postOp` directly under
/// `vm.prank(address(entryPoint))` to avoid the account-abstraction <-> Pimlico interface type mismatch.
contract ServoPaymasterTest is Test {
    MockEntryPoint internal entryPoint;
    MockERC20Permit internal usdc;
    ServoPaymaster internal paymaster;

    address internal admin;
    address internal manager;
    uint256 internal signerKey;
    address internal signer;
    uint256 internal senderKey;
    address internal sender;
    address internal other;
    address internal receiver;

    bytes32 internal constant USER_OP_HASH = keccak256("servo-test-op");

    // Reasonable v0.7 defaults (fits within a 1 ETH cap).
    uint256 internal constant CALL_GAS_LIMIT = 120_000;
    uint256 internal constant VERIFICATION_GAS_LIMIT = 150_000;
    uint256 internal constant PRE_VERIFICATION_GAS = 30_000;
    uint128 internal constant PAYMASTER_VERIFICATION_GAS = 200_000;
    uint128 internal constant PAYMASTER_POSTOP_GAS = 50_000;
    uint256 internal constant MAX_PRIORITY_FEE = 1 gwei;
    uint256 internal constant MAX_FEE = 2 gwei;

    // Quote-time inputs: exchange rate is "tokens per 1 ETH (1e18 wei)" in USDC base units
    // (USDC has 6 decimals, so 2000 USDC/ETH = 2000 * 1e6 = 2e9).
    uint256 internal constant EXCHANGE_RATE = 2_000_000_000; // 2000 USDC per ETH
    uint128 internal constant POST_OP_GAS = 40_000;
    uint128 internal constant PAYMASTER_VALIDATION_GAS_LIMIT = 150_000;

    function setUp() public {
        admin = address(this);
        manager = makeAddr("manager");
        signerKey = 0xA11CE;
        signer = vm.addr(signerKey);
        senderKey = 0xB0B;
        sender = vm.addr(senderKey);
        other = makeAddr("other");
        receiver = makeAddr("receiver");

        entryPoint = new MockEntryPoint();
        usdc = new MockERC20Permit();

        address[] memory signers = new address[](1);
        signers[0] = signer;

        paymaster = new ServoPaymaster(address(entryPoint), admin, manager, signers);

        // Servo quotes enforce the bundler allowlist; tests submit with Foundry's default tx.origin.
        address[] memory bundlers = new address[](1);
        bundlers[0] = tx.origin;
        paymaster.updateBundlerAllowlist(bundlers, true);

        // Generous limits for the generic fixtures; the policy tests below tighten them explicitly.
        paymaster.setSponsorshipLimits(_limits(100 gwei, 20_000_000));
        paymaster.setSettlementPolicy(address(usdc), 1);

        // Give the sender USDC and a max approval to the paymaster.
        usdc.mint(sender, 100_000_000); // 100 USDC
        vm.prank(sender);
        usdc.approve(address(paymaster), type(uint256).max);
    }

    // -------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------

    function _packAccountGasLimits(uint256 _verificationGas, uint256 _callGas) internal pure returns (bytes32) {
        return bytes32((_verificationGas << 128) | _callGas);
    }

    function _packGasFees(uint256 _maxPriority, uint256 _maxFee) internal pure returns (bytes32) {
        return bytes32((_maxPriority << 128) | _maxFee);
    }

    /// @dev Builds the ERC-20 mode paymasterConfig excluding the signature, using no optional flags.
    function _buildErc20ConfigNoSig(uint48 _validUntil, uint48 _validAfter) internal view returns (bytes memory) {
        return abi.encodePacked(
            uint8(0x00), // flags: no constantFee, no recipient, no prefund
            bytes6(_validUntil),
            bytes6(_validAfter),
            bytes20(address(usdc)),
            POST_OP_GAS,
            EXCHANGE_RATE,
            PAYMASTER_VALIDATION_GAS_LIMIT,
            bytes20(address(paymaster)) // treasury = paymaster itself (pooled)
        );
    }

    /// @dev Encodes outer [paymaster(20) | verificationGas(16) | postOpGas(16) | modeByte | erc20ConfigNoSig]
    /// for hashing. Length is exactly 170 bytes — Pimlico computes the hash over bytes [:170].
    function _assembleUnsignedPaymasterAndData(uint48 _validUntil, uint48 _validAfter, uint8 _modeByte)
        internal
        view
        returns (bytes memory)
    {
        bytes memory erc20ConfigNoSig = _buildErc20ConfigNoSig(_validUntil, _validAfter);
        return abi.encodePacked(
            address(paymaster), PAYMASTER_VERIFICATION_GAS, PAYMASTER_POSTOP_GAS, _modeByte, erc20ConfigNoSig
        );
    }

    function _limits(uint64 _maxFee, uint32 _maxGas) internal pure returns (ServoPaymaster.SponsorshipLimits memory) {
        return ServoPaymaster.SponsorshipLimits({
            maxFeePerGas: _maxFee,
            maxCallGasLimit: _maxGas,
            maxVerificationGasLimit: _maxGas,
            maxPreVerificationGas: _maxGas,
            maxPaymasterVerificationGasLimit: _maxGas,
            maxPaymasterPostOpGasLimit: _maxGas
        });
    }

    function _executionGasLimit() internal pure returns (uint256) {
        return CALL_GAS_LIMIT + PAYMASTER_POSTOP_GAS;
    }

    function _preOpGasApproximation() internal pure returns (uint256) {
        return PRE_VERIFICATION_GAS + VERIFICATION_GAS_LIMIT + PAYMASTER_VALIDATION_GAS_LIMIT;
    }

    /// @dev Re-signs paymasterAndData after the caller mutated signed UserOp fields.
    function _resign(PackedUserOperation memory userOp) internal view returns (PackedUserOperation memory) {
        bytes memory pmd = userOp.paymasterAndData;
        bytes memory unsigned = new bytes(pmd.length - 65);
        for (uint256 i = 0; i < unsigned.length; i++) {
            unsigned[i] = pmd[i];
        }
        userOp.paymasterAndData = unsigned;
        bytes32 ethSigned = MessageHashUtils.toEthSignedMessageHash(paymaster.getHash(1, userOp));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, ethSigned);
        userOp.paymasterAndData = abi.encodePacked(unsigned, r, s, v);
        return userOp;
    }

    /// @dev Builds a full UserOp with signed paymasterAndData (ERC-20 mode, no prefund).
    function _buildSignedUserOp(bytes memory _callData, uint48 _validUntil, uint48 _validAfter)
        internal
        view
        returns (PackedUserOperation memory)
    {
        // modeByte = (mode=1 << 1) | allowAllBundlers=0 = 0x02
        return _buildSignedUserOpWithMode(_callData, _validUntil, _validAfter, 0x02);
    }

    function _buildSignedUserOpWithMode(
        bytes memory _callData,
        uint48 _validUntil,
        uint48 _validAfter,
        uint8 _modeByte
    ) internal view returns (PackedUserOperation memory userOp) {
        bytes memory unsignedPmAndData = _assembleUnsignedPaymasterAndData(_validUntil, _validAfter, _modeByte);

        userOp = PackedUserOperation({
            sender: sender,
            nonce: 1,
            initCode: "",
            callData: _callData,
            accountGasLimits: _packAccountGasLimits(VERIFICATION_GAS_LIMIT, CALL_GAS_LIMIT),
            preVerificationGas: PRE_VERIFICATION_GAS,
            gasFees: _packGasFees(MAX_PRIORITY_FEE, MAX_FEE),
            paymasterAndData: unsignedPmAndData,
            signature: ""
        });

        // Hash with a compliant mode byte (getHash itself enforces the policy), then restore the requested
        // byte so policy violations surface during validation exactly as a submitted op would.
        bytes memory hashable = abi.encodePacked(unsignedPmAndData);
        hashable[52] = bytes1(0x02);
        userOp.paymasterAndData = hashable;
        bytes32 ethSigned = MessageHashUtils.toEthSignedMessageHash(paymaster.getHash(1, userOp));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(signerKey, ethSigned);

        userOp.paymasterAndData = abi.encodePacked(unsignedPmAndData, r, s, v);
    }

    // -------------------------------------------------------------
    // Access control
    // -------------------------------------------------------------

    function test_rejectsValidateFromNonEntrypoint() public {
        PackedUserOperation memory userOp =
            _buildSignedUserOp(hex"00", uint48(block.timestamp + 60), uint48(block.timestamp));

        vm.expectRevert(bytes("Sender not EntryPoint"));
        paymaster.validatePaymasterUserOp(userOp, USER_OP_HASH, 0.001 ether);
    }

    function test_rejectsPostOpFromNonEntrypoint() public {
        bytes memory emptyContext;
        vm.expectRevert(bytes("Sender not EntryPoint"));
        paymaster.postOp(PostOpMode.opSucceeded, emptyContext, 0, 0);
    }

    // -------------------------------------------------------------
    // ERC-20 mode validation + postOp
    // -------------------------------------------------------------

    function test_validatesAndSettlesErc20ModeHappyPath() public {
        uint48 validUntil = uint48(block.timestamp + 120);
        uint48 validAfter = uint48(block.timestamp);
        PackedUserOperation memory userOp = _buildSignedUserOp(hex"1234", validUntil, validAfter);

        uint256 requiredPreFund = 0.0005 ether;

        vm.prank(address(entryPoint));
        (bytes memory context, uint256 validationData) =
            paymaster.validatePaymasterUserOp(userOp, USER_OP_HASH, requiredPreFund);

        // validation succeeds: low 160 bits (signer valid) == 0
        assertEq(validationData & uint256(type(uint160).max), 0, "signer should validate");

        // No prefund was taken because preFundInToken = 0.
        assertEq(usdc.balanceOf(address(paymaster)), 0);

        // postOp settles to treasury (= paymaster).
        uint256 actualGasCost = 0.0003 ether;
        uint256 actualFeePerGas = MAX_FEE; // bundler bills at maxFeePerGas in this test

        vm.prank(address(entryPoint));
        paymaster.postOp(PostOpMode.opSucceeded, context, actualGasCost, actualFeePerGas);

        uint256 paymasterBalance = usdc.balanceOf(address(paymaster));
        assertGt(paymasterBalance, 0, "treasury should have received USDC");

        uint256 penalty = paymaster._expectedPenaltyGasCost(
            actualGasCost, actualFeePerGas, POST_OP_GAS, _preOpGasApproximation(), _executionGasLimit()
        );
        assertGt(penalty, 0, "unused execution gas should carry EntryPoint's penalty");

        uint256 expectedCharge =
            paymaster.getCostInToken(actualGasCost + penalty, POST_OP_GAS, actualFeePerGas, EXCHANGE_RATE);
        assertEq(paymasterBalance, expectedCharge, "Servo should bill actual gas, postOp gas and the unused-gas penalty");
    }

    function test_expectedPenaltyGasCostMatchesEntryPointUnusedGasPenalty() public view {
        // 150k gas spent before postOp + 40k billed postOp gas stays below the 330k pre-op approximation,
        // so the whole 170k execution limit counts as unused and EntryPoint charges 10% of it.
        uint256 penalty = paymaster._expectedPenaltyGasCost(
            0.0003 ether, 2 gwei, POST_OP_GAS, _preOpGasApproximation(), _executionGasLimit()
        );

        assertEq(penalty, (_executionGasLimit() * 10 / 100) * 2 gwei);
    }

    function test_expectedPenaltyGasCostShrinksAsExecutionGasIsUsed() public view {
        uint256 executionGasUsed = 100_000;
        uint256 actualGasCost = (_preOpGasApproximation() + executionGasUsed - POST_OP_GAS) * 2 gwei;

        uint256 penalty = paymaster._expectedPenaltyGasCost(
            actualGasCost, 2 gwei, POST_OP_GAS, _preOpGasApproximation(), _executionGasLimit()
        );

        assertEq(penalty, ((_executionGasLimit() - executionGasUsed) * 10 / 100) * 2 gwei);
    }

    function test_postOpChargesPenaltyForOversizedCallGasLimit() public {
        uint48 validUntil = uint48(block.timestamp + 120);
        PackedUserOperation memory userOp = _buildSignedUserOp(hex"1234", validUntil, uint48(block.timestamp));
        // Inflate callGasLimit far above what the call needs and re-sign.
        userOp.accountGasLimits = _packAccountGasLimits(VERIFICATION_GAS_LIMIT, 10_000_000);
        userOp = _resign(userOp);

        vm.prank(address(entryPoint));
        (bytes memory context,) = paymaster.validatePaymasterUserOp(userOp, USER_OP_HASH, 0.05 ether);

        uint256 actualGasCost = 0.0003 ether;
        vm.prank(address(entryPoint));
        paymaster.postOp(PostOpMode.opSucceeded, context, actualGasCost, MAX_FEE);

        uint256 noPenaltyCharge = paymaster.getCostInToken(actualGasCost, POST_OP_GAS, MAX_FEE, EXCHANGE_RATE);
        // ~1M gas of penalty at 2 gwei is ~0.002 ETH = ~4 USDC, far above the ~0.68 USDC actual cost.
        assertGt(usdc.balanceOf(address(paymaster)), noPenaltyCharge * 5, "penalty must be recovered in USDC");
    }

    function test_rejectsErc20ModeWithInvalidSigner() public {
        uint48 validUntil = uint48(block.timestamp + 60);
        uint48 validAfter = uint48(block.timestamp);
        PackedUserOperation memory userOp = _buildSignedUserOp(hex"5566", validUntil, validAfter);

        // Sign with a different key to flip the signer.
        bytes memory pmd = userOp.paymasterAndData;
        bytes memory unsignedLen = new bytes(pmd.length - 65);
        for (uint256 i = 0; i < unsignedLen.length; i++) {
            unsignedLen[i] = pmd[i];
        }
        bytes32 toSign = paymaster.getHash(1, userOp);
        bytes32 ethSigned = MessageHashUtils.toEthSignedMessageHash(toSign);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(uint256(0xDEAD), ethSigned);
        userOp.paymasterAndData = abi.encodePacked(unsignedLen, abi.encodePacked(r, s, v));

        vm.prank(address(entryPoint));
        (, uint256 validationData) = paymaster.validatePaymasterUserOp(userOp, USER_OP_HASH, 0.0005 ether);

        // Low byte of validationData is 1 when signer is unknown (SIG_VALIDATION_FAILED).
        assertEq(validationData & uint256(type(uint160).max), 1, "bad signer should fail validation");
    }

    function test_rejectsErc20ModeWhenTokenMissingFromConfig() public {
        // Build a config with token = address(0) — should revert with TokenAddressInvalid.
        bytes memory badConfig = abi.encodePacked(
            uint8(0x00), // flags
            bytes6(uint48(block.timestamp + 60)),
            bytes6(uint48(block.timestamp)),
            bytes20(address(0)), // bad token
            POST_OP_GAS,
            EXCHANGE_RATE,
            PAYMASTER_VALIDATION_GAS_LIMIT,
            bytes20(address(paymaster))
        );
        bytes memory unsignedPmAndData = abi.encodePacked(
            address(paymaster), PAYMASTER_VERIFICATION_GAS, PAYMASTER_POSTOP_GAS, uint8(0x02), badConfig
        );
        bytes memory padded = abi.encodePacked(unsignedPmAndData, new bytes(65)); // 65-byte sig placeholder

        PackedUserOperation memory userOp = PackedUserOperation({
            sender: sender,
            nonce: 1,
            initCode: "",
            callData: hex"77",
            accountGasLimits: _packAccountGasLimits(VERIFICATION_GAS_LIMIT, CALL_GAS_LIMIT),
            preVerificationGas: PRE_VERIFICATION_GAS,
            gasFees: _packGasFees(MAX_PRIORITY_FEE, MAX_FEE),
            paymasterAndData: padded,
            signature: ""
        });

        vm.prank(address(entryPoint));
        vm.expectRevert(BaseSingletonPaymaster.TokenAddressInvalid.selector);
        paymaster.validatePaymasterUserOp(userOp, USER_OP_HASH, 0.0005 ether);
    }

    function test_returnsValidUntilValidAfterInValidationData() public {
        uint48 validUntil = uint48(block.timestamp + 200);
        uint48 validAfter = uint48(block.timestamp + 5);
        PackedUserOperation memory userOp = _buildSignedUserOp(hex"ab", validUntil, validAfter);

        vm.prank(address(entryPoint));
        (, uint256 validationData) = paymaster.validatePaymasterUserOp(userOp, USER_OP_HASH, 0.0005 ether);

        // validationData layout: sigAuth(20 bytes) | validUntil(6 bytes) | validAfter(6 bytes).
        uint48 decodedValidUntil = uint48(validationData >> 160);
        uint48 decodedValidAfter = uint48(validationData >> (160 + 48));
        assertEq(decodedValidUntil, validUntil);
        assertEq(decodedValidAfter, validAfter);
    }

    // -------------------------------------------------------------
    // On-chain sponsorship policy
    // -------------------------------------------------------------

    function _validate(PackedUserOperation memory userOp) internal {
        vm.prank(address(entryPoint));
        paymaster.validatePaymasterUserOp(userOp, USER_OP_HASH, 0.0005 ether);
    }

    function test_rejectsQuotesThatAllowAnyBundler() public {
        PackedUserOperation memory userOp =
            _buildSignedUserOpWithMode(hex"1234", uint48(block.timestamp + 60), uint48(block.timestamp), 0x03);

        vm.expectRevert(ServoPaymaster.AllowAllBundlersForbidden.selector);
        _validate(userOp);
    }

    function test_rejectsVerifyingModeSponsorship() public {
        // Verifying mode = free gas; Servo never uses it, so even a validly signed one must fail.
        PackedUserOperation memory userOp =
            _buildSignedUserOp(hex"1234", uint48(block.timestamp + 60), uint48(block.timestamp));
        // Verifying-mode layout: [paymaster | pmVerificationGas | pmPostOpGas | 0x00 | validUntil | validAfter | sig]
        userOp.paymasterAndData = abi.encodePacked(
            address(paymaster),
            PAYMASTER_VERIFICATION_GAS,
            PAYMASTER_POSTOP_GAS,
            uint8(0x00),
            bytes6(uint48(block.timestamp + 60)),
            bytes6(uint48(block.timestamp)),
            new bytes(65)
        );

        vm.expectRevert(abi.encodeWithSelector(ServoPaymaster.PaymasterModeForbidden.selector, uint8(0)));
        _validate(userOp);
    }

    function test_rejectsMaxFeePerGasAboveLimit() public {
        PackedUserOperation memory userOp =
            _buildSignedUserOp(hex"1234", uint48(block.timestamp + 60), uint48(block.timestamp));
        paymaster.setSponsorshipLimits(_limits(uint64(MAX_FEE - 1), 20_000_000));

        vm.expectRevert(
            abi.encodeWithSelector(ServoPaymaster.SponsorshipLimitExceeded.selector, uint8(0), MAX_FEE, MAX_FEE - 1)
        );
        _validate(userOp);
    }

    function test_rejectsGasLimitsAboveLimit() public {
        // Every fixture gas field is <= 200k; cap below the 150k verification / 120k call limits.
        PackedUserOperation memory userOp =
            _buildSignedUserOp(hex"1234", uint48(block.timestamp + 60), uint48(block.timestamp));
        paymaster.setSponsorshipLimits(_limits(100 gwei, 100_000));

        vm.expectRevert(
            abi.encodeWithSelector(
                ServoPaymaster.SponsorshipLimitExceeded.selector, uint8(1), CALL_GAS_LIMIT, uint256(100_000)
            )
        );
        _validate(userOp);
    }

    function test_rejectsPreVerificationGasAboveLimit() public {
        PackedUserOperation memory userOp =
            _buildSignedUserOp(hex"1234", uint48(block.timestamp + 60), uint48(block.timestamp));
        ServoPaymaster.SponsorshipLimits memory limits = _limits(100 gwei, 20_000_000);
        limits.maxPreVerificationGas = uint32(PRE_VERIFICATION_GAS - 1);
        paymaster.setSponsorshipLimits(limits);

        vm.expectRevert(
            abi.encodeWithSelector(
                ServoPaymaster.SponsorshipLimitExceeded.selector,
                uint8(3),
                PRE_VERIFICATION_GAS,
                PRE_VERIFICATION_GAS - 1
            )
        );
        _validate(userOp);
    }

    function _signedOp() internal view returns (PackedUserOperation memory) {
        return _buildSignedUserOp(hex"1234", uint48(block.timestamp + 60), uint48(block.timestamp));
    }

    function _overwrite(bytes memory _data, uint256 _offset, bytes memory _value) internal pure {
        for (uint256 i = 0; i < _value.length; i++) {
            _data[_offset + i] = _value[i];
        }
    }

    function test_rejectsQuotesUntilSettlementPolicyIsConfigured() public {
        PackedUserOperation memory userOp = _signedOp();
        paymaster.setSettlementPolicy(address(0), 0);

        vm.expectRevert(ServoPaymaster.SettlementPolicyUnset.selector);
        _validate(userOp);
    }

    function test_rejectsQuotesSettlingInAnotherToken() public {
        PackedUserOperation memory userOp = _signedOp();
        address otherToken = makeAddr("otherToken");
        paymaster.setSettlementPolicy(otherToken, 1);

        vm.expectRevert(abi.encodeWithSelector(ServoPaymaster.SettlementTokenMismatch.selector, address(usdc)));
        _validate(userOp);
    }

    function test_rejectsQuotesPayingAnotherTreasury() public {
        PackedUserOperation memory userOp = _signedOp();
        address attacker = makeAddr("attacker");
        _overwrite(userOp.paymasterAndData, 150, abi.encodePacked(attacker));

        vm.expectRevert(abi.encodeWithSelector(ServoPaymaster.SettlementTreasuryMismatch.selector, attacker));
        _validate(userOp);
    }

    function test_rejectsOptionalSettlementFields() public {
        PackedUserOperation memory userOp = _signedOp();
        // constantFee / recipient / preFund flags would let the signer redirect or alter payment. Build a
        // well-formed recipient config (flag 0x02 + 20-byte recipient before the signature) so Pimlico parses it.
        bytes memory pmd = userOp.paymasterAndData;
        bytes memory head = new bytes(170);
        bytes memory signature = new bytes(65);
        for (uint256 i = 0; i < 170; i++) {
            head[i] = pmd[i];
        }
        for (uint256 i = 0; i < 65; i++) {
            signature[i] = pmd[170 + i];
        }
        head[53] = bytes1(0x02);
        userOp.paymasterAndData = abi.encodePacked(head, makeAddr("recipient"), signature);

        vm.expectRevert(abi.encodeWithSelector(ServoPaymaster.SettlementFlagsForbidden.selector, uint8(0x02)));
        _validate(userOp);
    }

    function test_rejectsExchangeRateBelowFloor() public {
        PackedUserOperation memory userOp = _signedOp();
        paymaster.setSettlementPolicy(address(usdc), EXCHANGE_RATE + 1);

        vm.expectRevert(
            abi.encodeWithSelector(ServoPaymaster.ExchangeRateBelowMinimum.selector, EXCHANGE_RATE, EXCHANGE_RATE + 1)
        );
        _validate(userOp);
    }

    function test_rejectsBilledPostOpGasAboveLimit() public {
        PackedUserOperation memory userOp = _signedOp();
        ServoPaymaster.SponsorshipLimits memory limits = _limits(100 gwei, 20_000_000);
        limits.maxPaymasterPostOpGasLimit = uint32(POST_OP_GAS - 1);
        // Keep the outer postOp gas limit within the cap so the billed (inner) field is what trips.
        _overwrite(userOp.paymasterAndData, 36, abi.encodePacked(uint128(POST_OP_GAS - 1)));
        paymaster.setSponsorshipLimits(limits);

        vm.expectRevert(
            abi.encodeWithSelector(
                ServoPaymaster.SponsorshipLimitExceeded.selector, uint8(6), uint256(POST_OP_GAS), POST_OP_GAS - 1
            )
        );
        _validate(userOp);
    }

    function test_rejectsSettlementPolicyWithoutExchangeRateFloor() public {
        vm.expectRevert(ServoPaymaster.InvalidSettlementPolicy.selector);
        paymaster.setSettlementPolicy(address(usdc), 0);
    }

    function test_onlyAdminCanUpdateSettlementPolicy() public {
        vm.prank(manager);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, manager, bytes32(0))
        );
        paymaster.setSettlementPolicy(address(usdc), 1);
    }

    function test_deploysWithConservativeDefaultLimits() public {
        address[] memory signers = new address[](1);
        signers[0] = signer;
        ServoPaymaster fresh = new ServoPaymaster(address(entryPoint), admin, manager, signers);

        (uint64 maxFee, uint32 maxCall, uint32 maxVerification, uint32 maxPvg, uint32 maxPmVerification, uint32 maxPostOp)
        = fresh.sponsorshipLimits();
        assertEq(maxFee, 1 gwei);
        assertEq(maxCall, 3_000_000);
        assertEq(maxVerification, 1_500_000);
        assertEq(maxPvg, 300_000);
        assertEq(maxPmVerification, 500_000);
        assertEq(maxPostOp, 200_000);
    }

    function test_onlyAdminCanUpdateLimits() public {
        vm.prank(manager);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, manager, bytes32(0))
        );
        paymaster.setSponsorshipLimits(_limits(1, 1));
    }

    // -------------------------------------------------------------
    // withdrawToken admin sweep
    // -------------------------------------------------------------

    function test_adminCanWithdrawAccumulatedToken() public {
        usdc.mint(address(paymaster), 10_000_000);

        paymaster.withdrawToken(address(usdc), receiver, 10_000_000);
        assertEq(usdc.balanceOf(receiver), 10_000_000);
    }

    function test_nonAdminCannotWithdrawToken() public {
        usdc.mint(address(paymaster), 10_000_000);

        vm.prank(other);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, other, bytes32(0))
        );
        paymaster.withdrawToken(address(usdc), receiver, 1);
    }

    function test_managerCannotWithdrawTokenWithoutAdminRole() public {
        usdc.mint(address(paymaster), 10_000_000);

        vm.prank(manager);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, manager, bytes32(0))
        );
        paymaster.withdrawToken(address(usdc), receiver, 1);
    }

    function test_withdrawTokenRejectsZeroRecipient() public {
        usdc.mint(address(paymaster), 1);
        vm.expectRevert(ServoPaymaster.InvalidRecipient.selector);
        paymaster.withdrawToken(address(usdc), address(0), 1);
    }

    // -------------------------------------------------------------
    // Signer rotation
    // -------------------------------------------------------------

    function test_managerCanAddAndRemoveSigners() public {
        address newSigner = makeAddr("newSigner");

        vm.prank(manager);
        paymaster.addSigner(newSigner);
        assertTrue(paymaster.signers(newSigner));

        vm.prank(manager);
        paymaster.removeSigner(newSigner);
        assertFalse(paymaster.signers(newSigner));
    }

    function test_nonAdminOrManagerCannotRotateSigners() public {
        vm.prank(other);
        vm.expectRevert();
        paymaster.addSigner(other);
    }

    // -------------------------------------------------------------
    // EntryPoint deposit / stake via BasePaymaster
    // -------------------------------------------------------------

    function test_paymasterDepositAndWithdraw() public {
        vm.deal(address(this), 1 ether);
        paymaster.deposit{value: 0.1 ether}();
        assertEq(entryPoint.deposits(address(paymaster)), 0.1 ether);

        paymaster.withdrawTo(payable(receiver), 0.05 ether);
        assertEq(entryPoint.deposits(address(paymaster)), 0.05 ether);
    }
}
