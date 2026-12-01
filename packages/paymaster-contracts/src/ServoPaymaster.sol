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
/// sign quotes that any EOA can submit, sponsor gas for free (verifying mode or a near-zero exchange rate),
/// redirect payment, or carry an unbounded gas budget. `getHash` runs during validation before the
/// signature is checked, so the policy is enforced there. What remains signer-controlled: the exchange
/// rate above `minExchangeRate`, the validity window (validation cannot read the clock), and which
/// senders get quotes; every sponsored op still settles in the configured token to this contract.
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
    error SettlementPolicyUnset();
    error InvalidSettlementPolicy();
    error SettlementFlagsForbidden(uint8 flags);
    error SettlementTokenMismatch(address token);
    error SettlementTreasuryMismatch(address treasury);
    error ExchangeRateBelowMinimum(uint256 exchangeRate, uint256 minimum);

    event SponsorshipLimitsUpdated(SponsorshipLimits limits);
    event SettlementPolicyUpdated(address token, uint256 minExchangeRate);

    /// @dev Field ids reported by `SponsorshipLimitExceeded`.
    uint8 internal constant FIELD_MAX_FEE_PER_GAS = 0;
    uint8 internal constant FIELD_CALL_GAS_LIMIT = 1;
    uint8 internal constant FIELD_VERIFICATION_GAS_LIMIT = 2;
    uint8 internal constant FIELD_PRE_VERIFICATION_GAS = 3;
    uint8 internal constant FIELD_PAYMASTER_VERIFICATION_GAS_LIMIT = 4;
    uint8 internal constant FIELD_PAYMASTER_POST_OP_GAS_LIMIT = 5;

    uint8 internal constant FIELD_BILLED_POST_OP_GAS = 6;
    uint8 internal constant FIELD_BILLED_PAYMASTER_VALIDATION_GAS = 7;

    uint8 internal constant SERVO_ERC20_MODE = 1;

    /// @dev Byte offsets in paymasterAndData of the fixed ERC-20 config (Pimlico `_parseErc20Config`),
    /// valid when the flags byte is zero (no constantFee / recipient / preFund fields).
    uint256 internal constant FLAGS_OFFSET = UserOperationLib.PAYMASTER_DATA_OFFSET + 1; // 53
    uint256 internal constant TOKEN_OFFSET = FLAGS_OFFSET + 1 + 6 + 6; // 66
    uint256 internal constant POST_OP_GAS_OFFSET = TOKEN_OFFSET + 20; // 86
    uint256 internal constant EXCHANGE_RATE_OFFSET = POST_OP_GAS_OFFSET + 16; // 102
    uint256 internal constant VALIDATION_GAS_OFFSET = EXCHANGE_RATE_OFFSET + 32; // 134
    uint256 internal constant TREASURY_OFFSET = VALIDATION_GAS_OFFSET + 16; // 150

    SponsorshipLimits public sponsorshipLimits;

    /// @notice Token every quote must settle in. Unset (zero) rejects all quotes until configured.
    address public settlementToken;
    /// @notice Lowest accepted exchangeRate (token base units per 1 ETH) so quotes cannot be near-free.
    uint256 public minExchangeRate;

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

    /// @notice Sets the settlement token and exchange-rate floor. Admin only.
    /// @dev A configured token requires a non-zero floor; set the token to zero to disable sponsorship.
    function setSettlementPolicy(address _token, uint256 _minExchangeRate) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (_token != address(0) && _minExchangeRate == 0) {
            revert InvalidSettlementPolicy();
        }
        settlementToken = _token;
        minExchangeRate = _minExchangeRate;
        emit SettlementPolicyUpdated(_token, _minExchangeRate);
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

        _enforceSettlementTerms(_userOp.paymasterAndData);
    }

    /// @dev Payment terms must not depend solely on the quote signer: fixed token, treasury = this contract,
    /// no optional fee/recipient/prefund fields, an exchange-rate floor, and bounded billed gas.
    function _enforceSettlementTerms(bytes calldata _paymasterAndData) internal view {
        address token = settlementToken;
        if (token == address(0)) {
            revert SettlementPolicyUnset();
        }

        uint8 flags = uint8(_paymasterAndData[FLAGS_OFFSET]);
        if (flags != 0) {
            revert SettlementFlagsForbidden(flags);
        }

        address quotedToken = address(bytes20(_paymasterAndData[TOKEN_OFFSET:TOKEN_OFFSET + 20]));
        if (quotedToken != token) {
            revert SettlementTokenMismatch(quotedToken);
        }

        address treasury = address(bytes20(_paymasterAndData[TREASURY_OFFSET:TREASURY_OFFSET + 20]));
        if (treasury != address(this)) {
            revert SettlementTreasuryMismatch(treasury);
        }

        uint256 exchangeRate = uint256(bytes32(_paymasterAndData[EXCHANGE_RATE_OFFSET:EXCHANGE_RATE_OFFSET + 32]));
        if (exchangeRate < minExchangeRate) {
            revert ExchangeRateBelowMinimum(exchangeRate, minExchangeRate);
        }

        SponsorshipLimits memory limits = sponsorshipLimits;
        _requireWithin(
            FIELD_BILLED_POST_OP_GAS,
            uint128(bytes16(_paymasterAndData[POST_OP_GAS_OFFSET:POST_OP_GAS_OFFSET + 16])),
            limits.maxPaymasterPostOpGasLimit
        );
        _requireWithin(
            FIELD_BILLED_PAYMASTER_VALIDATION_GAS,
            uint128(bytes16(_paymasterAndData[VALIDATION_GAS_OFFSET:VALIDATION_GAS_OFFSET + 16])),
            limits.maxPaymasterVerificationGasLimit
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
