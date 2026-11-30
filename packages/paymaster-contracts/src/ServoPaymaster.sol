// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {PackedUserOperation} from "@account-abstraction-v7/interfaces/PackedUserOperation.sol";
import {UserOperationLib} from "@account-abstraction-v7/core/UserOperationLib.sol";

import {SingletonPaymasterV7} from "pimlico-singleton-paymaster/src/SingletonPaymasterV7.sol";

/// @title ServoPaymaster
/// @author Agent Paymaster
/// @notice Thin wrapper over Pimlico's audited SingletonPaymasterV7 that adds an ERC-20 sweep for the treasury
/// and on-chain bounds on every sponsored UserOperation.
/// @dev The paymaster itself is the pooled treasury for Servo: the off-chain signer sets
/// `treasury = address(this)` in every quote, and the admin uses `withdrawToken` to sweep accumulated USDC.
/// Pimlico's `_expectedPenaltyGasCost` is intentionally inherited unchanged: EntryPoint v0.7 charges its
/// 10% unused-execution-gas penalty to the paymaster deposit after `postOp` runs, and that hook is what
/// recovers the penalty in tokens. Overriding it to zero leaves the deposit absorbing the penalty.
///
/// The off-chain signer already bounds quotes, but a leaked signer key or an API bug must not be able to
/// sign quotes that any EOA can submit, sponsor gas for free (verifying mode), or carry an unbounded gas
/// budget. `getHash` runs during validation before the signature is checked, so the bounds are enforced there.
/// @custom:security-contact security@agent-paymaster.dev
contract ServoPaymaster is SingletonPaymasterV7 {
    using SafeERC20 for IERC20;
    using UserOperationLib for PackedUserOperation;

    /// @notice Upper bounds applied to every sponsored UserOperation. Packed into one storage slot.
    struct SponsorshipLimits {
        uint64 maxFeePerGas;
        uint32 maxCallGasLimit;
        uint32 maxVerificationGasLimit;
        uint32 maxPreVerificationGas;
        uint32 maxPaymasterVerificationGasLimit;
        uint32 maxPaymasterPostOpGasLimit;
    }

    error InvalidRecipient();
    error AllowAllBundlersForbidden();
    error PaymasterModeForbidden(uint8 mode);
    error SponsorshipLimitExceeded(uint8 field, uint256 value, uint256 limit);

    event SponsorshipLimitsUpdated(SponsorshipLimits limits);

    /// @dev Field ids reported by `SponsorshipLimitExceeded`.
    uint8 internal constant FIELD_MAX_FEE_PER_GAS = 0;
    uint8 internal constant FIELD_CALL_GAS_LIMIT = 1;
    uint8 internal constant FIELD_VERIFICATION_GAS_LIMIT = 2;
    uint8 internal constant FIELD_PRE_VERIFICATION_GAS = 3;
    uint8 internal constant FIELD_PAYMASTER_VERIFICATION_GAS_LIMIT = 4;
    uint8 internal constant FIELD_PAYMASTER_POST_OP_GAS_LIMIT = 5;

    uint8 internal constant SERVO_ERC20_MODE = 1;

    SponsorshipLimits public sponsorshipLimits;

    constructor(address _entryPoint, address _owner, address _manager, address[] memory _signers)
        SingletonPaymasterV7(_entryPoint, _owner, _manager, _signers)
    {
        // Mirrors the API/bundler defaults (SERVO_GAS_LIMIT_DEFAULTS, 1 gwei fee ceiling).
        _setSponsorshipLimits(
            SponsorshipLimits({
                maxFeePerGas: 1 gwei,
                maxCallGasLimit: 3_000_000,
                maxVerificationGasLimit: 1_500_000,
                maxPreVerificationGas: 300_000,
                maxPaymasterVerificationGasLimit: 500_000,
                maxPaymasterPostOpGasLimit: 200_000
            })
        );
    }

    /// @notice Sweeps ERC-20 tokens held by the paymaster to an arbitrary recipient.
    /// @dev Restricted to the admin role. Servo signs quotes with `treasury = address(this)`, so collected USDC
    /// accumulates on this contract and is swept out by operators via this function.
    /// @param _token Token to sweep.
    /// @param _to Recipient of the withdrawal.
    /// @param _amount Amount to sweep in token base units.
    function withdrawToken(address _token, address _to, uint256 _amount) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_to == address(0)) {
            revert InvalidRecipient();
        }

        IERC20(_token).safeTransfer(_to, _amount);
    }

    /// @notice Updates the on-chain sponsorship bounds. Admin only.
    function setSponsorshipLimits(SponsorshipLimits calldata _limits) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setSponsorshipLimits(_limits);
    }

    /// @inheritdoc SingletonPaymasterV7
    /// @dev Enforces Servo's sponsorship policy before delegating to Pimlico. Called from validation for every
    /// mode, so a violating UserOperation reverts validation regardless of who signed the quote.
    function getHash(uint8 _mode, PackedUserOperation calldata _userOp) public view override returns (bytes32) {
        _enforceSponsorshipPolicy(_userOp);
        return super.getHash(_mode, _userOp);
    }

    function _enforceSponsorshipPolicy(PackedUserOperation calldata _userOp) internal view {
        uint8 modeAndAllowAll = uint8(_userOp.paymasterAndData[UserOperationLib.PAYMASTER_DATA_OFFSET]);
        if (modeAndAllowAll & 0x01 != 0) {
            revert AllowAllBundlersForbidden();
        }
        uint8 mode = modeAndAllowAll >> 1;
        if (mode != SERVO_ERC20_MODE) {
            revert PaymasterModeForbidden(mode);
        }

        SponsorshipLimits memory limits = sponsorshipLimits;
        _requireWithin(FIELD_MAX_FEE_PER_GAS, _userOp.unpackMaxFeePerGas(), limits.maxFeePerGas);
        _requireWithin(FIELD_CALL_GAS_LIMIT, _userOp.unpackCallGasLimit(), limits.maxCallGasLimit);
        _requireWithin(
            FIELD_VERIFICATION_GAS_LIMIT, _userOp.unpackVerificationGasLimit(), limits.maxVerificationGasLimit
        );
        _requireWithin(FIELD_PRE_VERIFICATION_GAS, _userOp.preVerificationGas, limits.maxPreVerificationGas);
        _requireWithin(
            FIELD_PAYMASTER_VERIFICATION_GAS_LIMIT,
            _userOp.unpackPaymasterVerificationGasLimit(),
            limits.maxPaymasterVerificationGasLimit
        );
        _requireWithin(
            FIELD_PAYMASTER_POST_OP_GAS_LIMIT, _userOp.unpackPostOpGasLimit(), limits.maxPaymasterPostOpGasLimit
        );
    }

    function _requireWithin(uint8 _field, uint256 _value, uint256 _limit) internal pure {
        if (_value > _limit) {
            revert SponsorshipLimitExceeded(_field, _value, _limit);
        }
    }

    function _setSponsorshipLimits(SponsorshipLimits memory _limits) internal {
        sponsorshipLimits = _limits;
        emit SponsorshipLimitsUpdated(_limits);
    }
}
