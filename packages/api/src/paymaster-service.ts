import { createHash } from "node:crypto";

import {
  ADDRESS_PATTERN,
  bigIntToHex,
  type ChainName,
  computeServoPaymasterSigningHash,
  encodeServoErc20PaymasterConfig,
  packPaymasterAndData,
  RPC_INVALID_PARAMS,
  RPC_RESOURCE_UNAVAILABLE,
  SERVO_GAS_LIMIT_DEFAULTS,
  type ServoGasLimitCaps,
  UINT48_MAX,
  WEI_PER_ETH,
  type JsonRpcRequest,
  isJsonRpcFailure,
  isObject,
} from "@agent-paymaster/shared";
import { concatHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import type { BundlerClient } from "./bundler-client.js";
import {
  callDataGrantsTokenAllowance,
  CHAIN_CONFIGS,
  type ChainConfig,
  formatUsdcMicros,
  normalizeAddress,
  normalizeOptionalTokenAddresses,
  normalizeSupportedEntryPoints,
  packUint128Pair,
  parseGasEstimate,
  parseQuoteInput,
  toBoundedNumber,
} from "./paymaster-parsing.js";
import {
  findPolicyViolations,
  type OnChainPaymasterPolicy,
  type PaymasterPolicySource,
  type PaymasterPolicyViolation,
} from "./paymaster-policy.js";
import type { PriceProvider } from "./price-provider.js";
import type { TokenStateReader } from "./token-state.js";

const QUOTE_ID_LENGTH = 24;
const BPS_SCALE = 10_000n;
const DEFAULT_BILLED_PAYMASTER_VALIDATION_GAS_LIMIT = 50_000n;
const DEFAULT_BILLED_PAYMASTER_POST_OP_GAS = 50_000n;
const VALID_AFTER_GRACE_SECONDS = 30;

interface PaymasterCapabilityChain {
  name: ChainName;
  chainId: number;
}

interface PaymasterCapabilityToken {
  symbol: "USDC";
  addresses: Partial<Record<ChainName, string>>;
}

interface PaymasterAllowanceRequirements {
  standard: "EIP-2612";
  spender: "paymaster";
  bootstrap: "bundled-userop";
}

export interface GasPriceGuidance {
  /** Current base fee on the target chain (hex wei). */
  baseFeePerGas: `0x${string}`;
  /** Suggested maxFeePerGas for UserOps (hex wei): 2×baseFee + tip. */
  suggestedMaxFeePerGas: `0x${string}`;
  /** Suggested maxPriorityFeePerGas (hex wei). */
  suggestedMaxPriorityFeePerGas: `0x${string}`;
  /** When this snapshot was taken (ISO-8601). */
  fetchedAt: string;
}

interface PaymasterCapabilities {
  supportedChains: PaymasterCapabilityChain[];
  supportedEntryPoints: string[];
  defaultEntryPoint: string | null;
  supportedTokens: [PaymasterCapabilityToken];
  accountFactoryAddress: string | null;
  allowance: PaymasterAllowanceRequirements;
  gasPriceGuidance?: GasPriceGuidance;
}

/**
 * 65-byte placeholder signature used for gas estimation when the caller has
 * not yet produced a real signature.  The bundler requires a non-empty
 * signature field, so we inject this dummy value for stub/estimation calls.
 */
const DUMMY_SIGNATURE: `0x${string}` =
  "0xfffffffffffffffffffffffffffffff0000000000000000000000000000000007aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1c";

export class PaymasterRpcError extends Error {
  readonly code: number;
  readonly data?: Record<string, unknown>;

  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = "PaymasterRpcError";
    this.code = code;
    this.data = data;
  }
}

export type PaymasterPolicyHealthStatus =
  | "ok"
  | "low_headroom"
  | "below_minimum"
  | "mismatch"
  | "unavailable";

/** How close quoting is to failing ServoPaymaster's on-chain validation policy. */
export interface PaymasterPolicyHealth {
  status: PaymasterPolicyHealthStatus;
  settlementToken?: string;
  /** Exchange rate the API would sign right now (market rate plus surcharge). */
  exchangeRate?: string;
  minExchangeRate?: string;
  /** (exchangeRate - minExchangeRate) / minExchangeRate, in basis points. Negative below the floor. */
  headroomBps?: number;
  alertHeadroomBps: number;
  violations?: PaymasterPolicyViolation[];
  error?: string;
}

export interface PaymasterQuote {
  quoteId: string;
  chain: ChainName;
  chainId: number;
  token: "USDC";
  paymaster: string;
  paymasterData: `0x${string}`;
  paymasterAndData: `0x${string}`;
  callGasLimit: `0x${string}`;
  verificationGasLimit: `0x${string}`;
  preVerificationGas: `0x${string}`;
  paymasterVerificationGasLimit: `0x${string}`;
  paymasterPostOpGasLimit: `0x${string}`;
  estimatedGasLimit: `0x${string}`;
  estimatedGasWei: `0x${string}`;
  maxTokenCostMicros: string;
  maxTokenCost: string;
  validUntil: number;
  entryPoint: string;
  sender: string;
  tokenAddress: string;
  gasPriceGuidance?: GasPriceGuidance;
}

/**
 * Fetches current gas price data from the target chain.  Used to provide
 * agents with a suggested maxFeePerGas so they don't wildly overshoot.
 */
export interface GasPriceOracle {
  getGasPriceGuidance(): Promise<GasPriceGuidance | null>;
}

interface PaymasterServiceConfig {
  paymasterAddress: string;
  quoteTtlSeconds: number;
  surchargeBps: number;
  quoteSignerPrivateKey: `0x${string}`;
  supportedEntryPoints: string[];
  accountFactoryAddress: string | null;
  defaultPaymasterVerificationGasLimit: bigint;
  defaultPaymasterPostOpGasLimit: bigint;
  tokenAddresses: Partial<Record<ChainName, string>>;
  priceProvider: PriceProvider;
  gasPriceOracle?: GasPriceOracle;
  /** Hard ceiling on the signed maxFeePerGas, applied even when gas guidance is unavailable. */
  maxFeePerGasWei: bigint;
  /** When guidance is available, maxFeePerGas may be at most suggestedMaxFeePerGas × this multiplier. */
  maxFeeGuidanceMultiplier: bigint;
  gasLimitCaps: ServoGasLimitCaps;
  /** Checks sender balance/allowance before signing a final quote. */
  tokenStateReader: TokenStateReader;
  /** ServoPaymaster's on-chain policy. When set, quotes the contract would reject are refused. */
  policySource?: PaymasterPolicySource;
  /** /health degrades when the signed exchange rate is less than this far above the on-chain floor. */
  exchangeRateHeadroomAlertBps: number;
}

export type PaymasterServiceConfigInput = Omit<
  Partial<PaymasterServiceConfig>,
  | "tokenAddresses"
  | "priceProvider"
  | "supportedEntryPoints"
  | "accountFactoryAddress"
  | "gasLimitCaps"
  | "tokenStateReader"
  | "policySource"
> & {
  supportedEntryPoints?: string[];
  accountFactoryAddress?: string;
  tokenAddresses?: Partial<Record<ChainName, string>>;
  priceProvider?: PriceProvider;
  gasPriceOracle?: GasPriceOracle;
  gasLimitCaps?: Partial<ServoGasLimitCaps>;
  tokenStateReader?: TokenStateReader;
  /** `null` disables on-chain policy checks. */
  policySource?: PaymasterPolicySource | null;
};

type QuoteMode = "final" | "stub";

const OPERATIONAL_DEFAULTS = {
  quoteTtlSeconds: 90,
  surchargeBps: 500,
  defaultPaymasterVerificationGasLimit: 150_000n,
  defaultPaymasterPostOpGasLimit: 80_000n,
  maxFeePerGasWei: 1_000_000_000n, // 1 gwei; Taiko base fee is typically ~0.01 gwei
  maxFeeGuidanceMultiplier: 10n,
  exchangeRateHeadroomAlertBps: 2_000,
} as const;

const GAS_LIMIT_FIELDS = [
  ["callGasLimit", "maxCallGasLimit"],
  ["verificationGasLimit", "maxVerificationGasLimit"],
  ["preVerificationGas", "maxPreVerificationGas"],
  ["paymasterVerificationGasLimit", "maxPaymasterVerificationGasLimit"],
  ["paymasterPostOpGasLimit", "maxPaymasterPostOpGasLimit"],
] as const;

const assertSupportedEntryPoint = (entryPoint: string, supportedEntryPoints: string[]): void => {
  if (supportedEntryPoints.includes(entryPoint)) {
    return;
  }

  throw new PaymasterRpcError(RPC_INVALID_PARAMS, "Unsupported entryPoint", {
    reason: "entrypoint_unsupported",
    entryPoint,
    supportedEntryPoints,
  });
};

export class PaymasterService {
  private readonly bundlerClient: BundlerClient;
  private readonly config: PaymasterServiceConfig;
  private readonly nowMs: () => number;
  private readonly quoteSigner: ReturnType<typeof privateKeyToAccount>;
  /**
   * Throwaway key for pm_getPaymasterStubData. Stub data must be structurally valid for gas estimation
   * but must never pass on-chain validation, so it is signed by a key that is not a paymaster signer.
   */
  private readonly stubSigner = privateKeyToAccount(generatePrivateKey());

  constructor(
    bundlerClient: BundlerClient,
    config: PaymasterServiceConfigInput = {},
    nowMs: () => number = () => Date.now(),
  ) {
    this.bundlerClient = bundlerClient;
    this.nowMs = nowMs;

    const tokenAddresses = config.tokenAddresses ?? {};
    const quoteSignerPrivateKey = config.quoteSignerPrivateKey;

    if (
      typeof quoteSignerPrivateKey !== "string" ||
      !/^0x[a-fA-F0-9]{64}$/u.test(quoteSignerPrivateKey)
    ) {
      throw new Error("quoteSignerPrivateKey must be a 32-byte hex private key");
    }

    if (!config.paymasterAddress) {
      throw new Error("paymasterAddress is required");
    }

    if (config.priceProvider === undefined) {
      throw new Error("priceProvider is required");
    }

    if (config.tokenStateReader === undefined) {
      throw new Error("tokenStateReader is required");
    }

    const normalizedTokenAddresses = normalizeOptionalTokenAddresses(tokenAddresses);
    const supportedEntryPoints = normalizeSupportedEntryPoints(config.supportedEntryPoints);
    if (Object.keys(normalizedTokenAddresses).length === 0) {
      throw new Error("At least one chain token address must be configured");
    }

    const surchargeBps = Math.max(0, config.surchargeBps ?? OPERATIONAL_DEFAULTS.surchargeBps);
    if (surchargeBps > 10_000) {
      throw new Error("surchargeBps must be between 0 and 10000");
    }

    this.config = {
      paymasterAddress: normalizeAddress(config.paymasterAddress, "paymasterAddress"),
      quoteTtlSeconds: Math.max(15, config.quoteTtlSeconds ?? OPERATIONAL_DEFAULTS.quoteTtlSeconds),
      surchargeBps,
      quoteSignerPrivateKey,
      supportedEntryPoints,
      accountFactoryAddress:
        config.accountFactoryAddress !== undefined
          ? normalizeAddress(config.accountFactoryAddress, "accountFactoryAddress")
          : null,
      defaultPaymasterVerificationGasLimit:
        config.defaultPaymasterVerificationGasLimit ??
        OPERATIONAL_DEFAULTS.defaultPaymasterVerificationGasLimit,
      defaultPaymasterPostOpGasLimit:
        config.defaultPaymasterPostOpGasLimit ??
        OPERATIONAL_DEFAULTS.defaultPaymasterPostOpGasLimit,
      tokenAddresses: normalizedTokenAddresses,
      priceProvider: config.priceProvider,
      gasPriceOracle: config.gasPriceOracle,
      maxFeePerGasWei: config.maxFeePerGasWei ?? OPERATIONAL_DEFAULTS.maxFeePerGasWei,
      maxFeeGuidanceMultiplier:
        config.maxFeeGuidanceMultiplier !== undefined && config.maxFeeGuidanceMultiplier > 0n
          ? config.maxFeeGuidanceMultiplier
          : OPERATIONAL_DEFAULTS.maxFeeGuidanceMultiplier,
      gasLimitCaps: { ...SERVO_GAS_LIMIT_DEFAULTS, ...config.gasLimitCaps },
      tokenStateReader: config.tokenStateReader,
      policySource: config.policySource ?? undefined,
      exchangeRateHeadroomAlertBps: Math.max(
        0,
        config.exchangeRateHeadroomAlertBps ?? OPERATIONAL_DEFAULTS.exchangeRateHeadroomAlertBps,
      ),
    };

    this.quoteSigner = privateKeyToAccount(this.config.quoteSignerPrivateKey);
  }

  private getSupportedChains(): ChainConfig[] {
    return CHAIN_CONFIGS.filter((chain) => this.config.tokenAddresses[chain.name] !== undefined);
  }

  getConfigSummary(): Record<string, unknown> {
    const supportedChains = this.getSupportedChains();

    return {
      paymasterAddress: this.config.paymasterAddress,
      quoteTtlSeconds: this.config.quoteTtlSeconds,
      supportedChains,
      supportedTokens: ["USDC"],
      supportedEntryPoints: this.config.supportedEntryPoints,
      signerAddress: this.quoteSigner.address,
      priceSource: this.config.priceProvider.describe(),
    };
  }

  getSupportedEntryPoints(): string[] {
    return [...this.config.supportedEntryPoints];
  }

  getChainId(): number {
    const supportedChains = this.getSupportedChains();
    return supportedChains[0]?.chainId ?? CHAIN_CONFIGS[0].chainId;
  }

  async getCapabilities(): Promise<PaymasterCapabilities> {
    const supportedChains = this.getSupportedChains();

    const gasPriceGuidance = await this.fetchGasPriceGuidance();

    return {
      supportedChains,
      supportedEntryPoints: this.getSupportedEntryPoints(),
      defaultEntryPoint: this.config.supportedEntryPoints[0] ?? null,
      supportedTokens: [
        {
          symbol: "USDC",
          addresses: { ...this.config.tokenAddresses },
        },
      ],
      accountFactoryAddress: this.config.accountFactoryAddress,
      allowance: {
        standard: "EIP-2612",
        spender: "paymaster",
        bootstrap: "bundled-userop",
      },
      ...(gasPriceGuidance !== null ? { gasPriceGuidance } : {}),
    };
  }

  validateUserOperationEntryPoint(entryPoint: unknown, method: string): string {
    if (typeof entryPoint !== "string" || !ADDRESS_PATTERN.test(entryPoint)) {
      throw new PaymasterRpcError(RPC_INVALID_PARAMS, "Invalid entryPoint", {
        reason: "entrypoint_invalid",
        method,
      });
    }

    const normalizedEntryPoint = entryPoint.toLowerCase();
    assertSupportedEntryPoint(normalizedEntryPoint, this.config.supportedEntryPoints);
    return normalizedEntryPoint;
  }

  private async fetchGasPriceGuidance(): Promise<GasPriceGuidance | null> {
    return this.config.gasPriceOracle
      ? await this.config.gasPriceOracle.getGasPriceGuidance().catch(() => null)
      : null;
  }

  /** Signed rate = market rate × (1 + surcharge), rounded up so the paymaster never under-collects. */
  private applySurcharge(marketRate: bigint): bigint {
    return (
      (marketRate * (BPS_SCALE + BigInt(this.config.surchargeBps)) + (BPS_SCALE - 1n)) / BPS_SCALE
    );
  }

  private policyViolations(
    policy: OnChainPaymasterPolicy,
    tokenAddress: string,
  ): PaymasterPolicyViolation[] {
    return findPolicyViolations(policy, {
      tokenAddress,
      maxFeePerGasWei: this.config.maxFeePerGasWei,
      gasLimitCaps: this.config.gasLimitCaps,
    });
  }

  /**
   * Loads the on-chain policy and refuses to quote when the API's config would let it sign quotes the
   * contract rejects. Returns null when no policy source is configured.
   */
  private async loadQuotablePolicy(tokenAddress: string): Promise<OnChainPaymasterPolicy | null> {
    const source = this.config.policySource;
    if (source === undefined) {
      return null;
    }

    let policy: OnChainPaymasterPolicy;
    try {
      policy = await source.getPolicy();
    } catch (error) {
      throw new PaymasterRpcError(
        RPC_RESOURCE_UNAVAILABLE,
        "Unable to read the paymaster's on-chain policy",
        {
          reason: "paymaster_policy_unavailable",
          detail: error instanceof Error ? error.message : undefined,
        },
      );
    }

    const violations = this.policyViolations(policy, tokenAddress);
    if (violations.length > 0) {
      throw new PaymasterRpcError(
        RPC_RESOURCE_UNAVAILABLE,
        "Servo's quoting config does not match the paymaster's on-chain policy",
        { reason: "paymaster_policy_mismatch", violations },
      );
    }

    return policy;
  }

  private assertExchangeRateAboveMinimum(
    exchangeRate: bigint,
    policy: OnChainPaymasterPolicy | null,
  ): void {
    if (policy === null || exchangeRate >= policy.minExchangeRate) {
      return;
    }

    throw new PaymasterRpcError(
      RPC_RESOURCE_UNAVAILABLE,
      "Exchange rate is below the paymaster's on-chain minimum",
      {
        reason: "exchange_rate_below_minimum",
        exchangeRate: exchangeRate.toString(),
        minExchangeRate: policy.minExchangeRate.toString(),
      },
    );
  }

  /**
   * Reports whether quoting is about to fail on-chain validation: config/limit mismatches, or a market
   * exchange rate drifting toward `minExchangeRate`. Undefined when no policy source is configured.
   */
  async getPolicyHealth(): Promise<PaymasterPolicyHealth | undefined> {
    const source = this.config.policySource;
    if (source === undefined) {
      return undefined;
    }

    const alertHeadroomBps = this.config.exchangeRateHeadroomAlertBps;
    const chain = this.getSupportedChains()[0];
    const tokenAddress = chain === undefined ? undefined : this.config.tokenAddresses[chain.name];
    if (chain === undefined || tokenAddress === undefined) {
      return { status: "unavailable", alertHeadroomBps, error: "no_supported_chain" };
    }

    let policy: OnChainPaymasterPolicy;
    try {
      policy = await source.getPolicy();
    } catch (error) {
      return {
        status: "unavailable",
        alertHeadroomBps,
        error: error instanceof Error ? error.message : "policy_read_failed",
      };
    }

    const base = {
      settlementToken: policy.settlementToken,
      minExchangeRate: policy.minExchangeRate.toString(),
      alertHeadroomBps,
    };
    const violations = this.policyViolations(policy, tokenAddress);
    if (violations.length > 0) {
      return { status: "mismatch", ...base, violations };
    }

    let exchangeRate: bigint;
    try {
      exchangeRate = this.applySurcharge(
        await this.config.priceProvider.getUsdcPerEthMicros(chain.name),
      );
    } catch (error) {
      return {
        status: "unavailable",
        ...base,
        error: error instanceof Error ? error.message : "price_unavailable",
      };
    }

    // The contract requires a non-zero floor whenever a token is set; guard anyway.
    const floor = policy.minExchangeRate > 0n ? policy.minExchangeRate : 1n;
    const headroomBps = Number(((exchangeRate - floor) * BPS_SCALE) / floor);
    const status: PaymasterPolicyHealthStatus =
      exchangeRate < policy.minExchangeRate
        ? "below_minimum"
        : headroomBps < alertHeadroomBps
          ? "low_headroom"
          : "ok";

    return { status, ...base, exchangeRate: exchangeRate.toString(), headroomBps };
  }

  private assertGasLimitsWithinCaps(gas: ReturnType<typeof parseGasEstimate>): void {
    for (const [field, capKey] of GAS_LIMIT_FIELDS) {
      const limit = this.config.gasLimitCaps[capKey];
      if (gas[field] > limit) {
        throw new PaymasterRpcError(
          RPC_INVALID_PARAMS,
          `${field} exceeds Servo's sponsorship cap`,
          {
            reason: "gas_limit_exceeded",
            field,
            requested: bigIntToHex(gas[field]),
            limit: bigIntToHex(limit),
          },
        );
      }
    }
  }

  private assertGasFeesWithinCaps(
    maxFeePerGas: bigint,
    maxPriorityFeePerGas: bigint,
    guidance: GasPriceGuidance | null,
  ): void {
    if (maxPriorityFeePerGas > maxFeePerGas) {
      throw new PaymasterRpcError(
        RPC_INVALID_PARAMS,
        "maxPriorityFeePerGas must not exceed maxFeePerGas",
        { reason: "gas_fee_invalid" },
      );
    }

    const suggested = guidance === null ? 0n : BigInt(guidance.suggestedMaxFeePerGas);
    // With an oracle configured, missing or zero guidance must not silently loosen the cap to the
    // hard ceiling (~50x normal on Taiko); refuse to quote until guidance is back.
    if (this.config.gasPriceOracle !== undefined && suggested === 0n) {
      throw new PaymasterRpcError(RPC_RESOURCE_UNAVAILABLE, "Gas price guidance is unavailable", {
        reason: "gas_guidance_unavailable",
      });
    }
    const guidanceCap = suggested > 0n ? suggested * this.config.maxFeeGuidanceMultiplier : null;
    const cap =
      guidanceCap !== null && guidanceCap < this.config.maxFeePerGasWei
        ? guidanceCap
        : this.config.maxFeePerGasWei;

    if (maxFeePerGas > cap) {
      throw new PaymasterRpcError(
        RPC_INVALID_PARAMS,
        "maxFeePerGas exceeds Servo's sponsorship cap",
        {
          reason: "max_fee_per_gas_too_high",
          requested: bigIntToHex(maxFeePerGas),
          limit: bigIntToHex(cap),
          ...(guidance !== null ? { gasPriceGuidance: guidance } : {}),
        },
      );
    }
  }

  /**
   * Refuses to sign a final quote unless, at quote time, the sender holds `maxTokenCostMicros` and either
   * already has the allowance or grants it inside this same UserOp. This is a snapshot, not a guarantee:
   * execution can still move funds or fail the permit. The bundler's pre-submission postOp simulation and
   * circuit breaker are what stop such ops from being paid for by the deposit.
   */
  private async assertSenderCanPay(
    tokenAddress: string,
    sender: string,
    callData: `0x${string}`,
    maxTokenCostMicros: bigint,
  ): Promise<void> {
    const reader = this.config.tokenStateReader;

    let state: Awaited<ReturnType<TokenStateReader["getTokenState"]>>;
    try {
      state = await reader.getTokenState(tokenAddress, sender, this.config.paymasterAddress);
    } catch (error) {
      throw new PaymasterRpcError(
        RPC_RESOURCE_UNAVAILABLE,
        "Unable to verify sender token balance",
        {
          reason: "token_state_unavailable",
          detail: error instanceof Error ? error.message : undefined,
        },
      );
    }

    if (state.balance < maxTokenCostMicros) {
      throw new PaymasterRpcError(RPC_INVALID_PARAMS, "Sender USDC balance is below maxTokenCost", {
        reason: "insufficient_token_balance",
        balance: state.balance.toString(),
        maxTokenCostMicros: maxTokenCostMicros.toString(),
      });
    }

    if (
      state.allowance < maxTokenCostMicros &&
      !callDataGrantsTokenAllowance(callData, {
        token: tokenAddress,
        owner: sender,
        spender: this.config.paymasterAddress,
        minValue: maxTokenCostMicros,
      })
    ) {
      throw new PaymasterRpcError(
        RPC_INVALID_PARAMS,
        "Sender USDC allowance to the paymaster is below maxTokenCost and the UserOperation does not grant it",
        {
          reason: "insufficient_token_allowance",
          allowance: state.allowance.toString(),
          maxTokenCostMicros: maxTokenCostMicros.toString(),
          spender: this.config.paymasterAddress,
        },
      );
    }
  }

  async quote(input: unknown, mode: QuoteMode = "final"): Promise<PaymasterQuote> {
    const parsed = parseQuoteInput(input);
    assertSupportedEntryPoint(parsed.entryPoint, this.config.supportedEntryPoints);
    const tokenAddress = this.config.tokenAddresses[parsed.chain.name];

    if (tokenAddress === undefined) {
      throw new Error(`Chain ${parsed.chain.name} is not configured`);
    }

    const policy = await this.loadQuotablePolicy(tokenAddress);

    // Normalize deployment fields to packed initCode before forwarding to the
    // bundler so v0.7 factory/factoryData callers don't become ambiguous when
    // we inject estimation defaults.
    const estimationUserOpBase: Record<string, unknown> = { ...parsed.userOperation };
    delete estimationUserOpBase.factory;
    delete estimationUserOpBase.factoryData;
    const estimationUserOp = {
      ...estimationUserOpBase,
      initCode: parsed.initCode,
      signature:
        parsed.userOperation.signature && parsed.userOperation.signature !== "0x"
          ? parsed.userOperation.signature
          : DUMMY_SIGNATURE,
    };

    const gasEstimateResponse = await this.bundlerClient.rpc({
      jsonrpc: "2.0",
      id: "pm-estimate",
      method: "eth_estimateUserOperationGas",
      params: [estimationUserOp, parsed.entryPoint],
    } satisfies JsonRpcRequest);

    if (isJsonRpcFailure(gasEstimateResponse)) {
      throw new Error(`Bundler gas estimate failed: ${gasEstimateResponse.error.message}`);
    }

    const gas = parseGasEstimate(gasEstimateResponse.result, {
      paymasterVerificationGasLimit: this.config.defaultPaymasterVerificationGasLimit,
      paymasterPostOpGasLimit: this.config.defaultPaymasterPostOpGasLimit,
    });
    this.assertGasLimitsWithinCaps(gas);

    const gasPriceGuidance = await this.fetchGasPriceGuidance();
    this.assertGasFeesWithinCaps(
      parsed.maxFeePerGas,
      parsed.maxPriorityFeePerGas,
      gasPriceGuidance,
    );

    const totalGasLimit =
      gas.callGasLimit +
      gas.verificationGasLimit +
      gas.preVerificationGas +
      gas.paymasterVerificationGasLimit +
      gas.paymasterPostOpGasLimit;

    const estimatedGasWei = totalGasLimit * parsed.maxFeePerGas;
    const marketRate = await this.config.priceProvider.getUsdcPerEthMicros(parsed.chain.name);
    if (marketRate <= 0n) {
      throw new Error("priceProvider returned a non-positive exchange rate");
    }

    // Pimlico's SingletonPaymasterV7 has no percentage-surcharge field; Servo bakes its margin into
    // the signed exchangeRate by multiplying the market rate by (1 + surchargeBps/10000). Ceiling
    // division ensures the paymaster never under-collects.
    const exchangeRate = this.applySurcharge(marketRate);
    this.assertExchangeRateAboveMinimum(exchangeRate, policy);

    const maxTokenCostMicros = (estimatedGasWei * exchangeRate) / WEI_PER_ETH;
    const boundedMaxTokenCostMicros = maxTokenCostMicros > 0n ? maxTokenCostMicros : 1n;

    if (mode === "final") {
      await this.assertSenderCanPay(
        tokenAddress,
        parsed.sender,
        parsed.callData,
        boundedMaxTokenCostMicros,
      );
    }

    const nowSeconds = Math.floor(this.nowMs() / 1000);
    const validAfterSeconds = nowSeconds - VALID_AFTER_GRACE_SECONDS;
    const validUntilSeconds = nowSeconds + this.config.quoteTtlSeconds;

    const accountGasLimits = packUint128Pair(
      gas.verificationGasLimit,
      gas.callGasLimit,
      "verificationGasLimit",
      "callGasLimit",
    );
    const gasFees = packUint128Pair(
      parsed.maxPriorityFeePerGas,
      parsed.maxFeePerGas,
      "maxPriorityFeePerGas",
      "maxFeePerGas",
    );
    const billedPaymasterValidationGasLimit =
      gas.paymasterVerificationGasLimit < DEFAULT_BILLED_PAYMASTER_VALIDATION_GAS_LIMIT
        ? gas.paymasterVerificationGasLimit
        : DEFAULT_BILLED_PAYMASTER_VALIDATION_GAS_LIMIT;
    const billedPaymasterPostOpGas =
      gas.paymasterPostOpGasLimit < DEFAULT_BILLED_PAYMASTER_POST_OP_GAS
        ? gas.paymasterPostOpGasLimit
        : DEFAULT_BILLED_PAYMASTER_POST_OP_GAS;

    // Build the inner ERC-20 mode paymasterConfig bytes. The outer gas fields remain conservative
    // execution caps, but Servo bills against smaller fixed inner values to avoid overcharging in
    // token settlement. The paymaster pools funds on itself, so treasury = paymasterAddress.
    const erc20ConfigBytes = encodeServoErc20PaymasterConfig({
      validUntil: toBoundedNumber(BigInt(validUntilSeconds), UINT48_MAX, "validUntil"),
      validAfter: toBoundedNumber(BigInt(validAfterSeconds), UINT48_MAX, "validAfter"),
      token: tokenAddress as `0x${string}`,
      postOpGas: billedPaymasterPostOpGas,
      exchangeRate,
      paymasterValidationGasLimit: billedPaymasterValidationGasLimit,
      treasury: this.config.paymasterAddress as `0x${string}`,
    });

    // The "paymasterAndData-without-signature" buffer that Pimlico hashes over. 170 bytes: 52 bytes
    // of outer envelope (paymaster + vGas + pmPostOpGas) + 118 bytes of inner config.
    const paymasterAndDataNoSig = packPaymasterAndData({
      paymaster: this.config.paymasterAddress as `0x${string}`,
      paymasterVerificationGasLimit: gas.paymasterVerificationGasLimit,
      paymasterPostOpGasLimit: gas.paymasterPostOpGasLimit,
      paymasterData: erc20ConfigBytes,
    });

    const signingHash = computeServoPaymasterSigningHash({
      userOp: {
        sender: parsed.sender as `0x${string}`,
        nonce: parsed.userOperationNonce,
        initCode: parsed.initCode,
        callData: parsed.callData,
        accountGasLimits,
        preVerificationGas: gas.preVerificationGas,
        gasFees,
      },
      paymasterAndDataNoSig,
      chainId: parsed.chain.chainId,
    });

    // personal_sign (EIP-191) — MessageHashUtils.toEthSignedMessageHash on-chain matches
    // signMessage({ raw: hash }) off-chain. Stub data is signed by a non-signer key so it estimates
    // like a real quote but fails validation (SIG_VALIDATION_FAILED) if anyone submits it.
    const signer = mode === "final" ? this.quoteSigner : this.stubSigner;
    const quoteSignature = (await signer.signMessage({
      message: { raw: signingHash },
    })) as `0x${string}`;

    // Final paymasterData = inner ERC-20 config + signature. The outer envelope is already part of
    // paymasterAndDataNoSig; append the signature to form the full paymasterAndData.
    const paymasterData = concatHex([erc20ConfigBytes, quoteSignature]) as `0x${string}`;
    const paymasterAndData = concatHex([paymasterAndDataNoSig, quoteSignature]) as `0x${string}`;

    const quoteId = createHash("sha256")
      .update(paymasterData.slice(2))
      .digest("hex")
      .slice(0, QUOTE_ID_LENGTH);

    return {
      quoteId,
      chain: parsed.chain.name,
      chainId: parsed.chain.chainId,
      token: parsed.token,
      paymaster: this.config.paymasterAddress,
      paymasterData,
      paymasterAndData,
      callGasLimit: bigIntToHex(gas.callGasLimit),
      verificationGasLimit: bigIntToHex(gas.verificationGasLimit),
      preVerificationGas: bigIntToHex(gas.preVerificationGas),
      paymasterVerificationGasLimit: bigIntToHex(gas.paymasterVerificationGasLimit),
      paymasterPostOpGasLimit: bigIntToHex(gas.paymasterPostOpGasLimit),
      estimatedGasLimit: bigIntToHex(totalGasLimit),
      estimatedGasWei: bigIntToHex(estimatedGasWei),
      maxTokenCostMicros: boundedMaxTokenCostMicros.toString(),
      maxTokenCost: formatUsdcMicros(boundedMaxTokenCostMicros),
      validUntil: validUntilSeconds,
      entryPoint: parsed.entryPoint,
      sender: parsed.sender,
      tokenAddress,
      ...(gasPriceGuidance !== null ? { gasPriceGuidance } : {}),
    };
  }

  async handleRpc(method: string, params: unknown): Promise<unknown> {
    if (method === "pm_supportedEntryPoints") {
      return this.getSupportedEntryPoints();
    }

    if (method === "pm_getCapabilities") {
      return await this.getCapabilities();
    }

    if (method !== "pm_getPaymasterData" && method !== "pm_getPaymasterStubData") {
      throw new Error(`Unsupported paymaster method: ${method}`);
    }

    if (!Array.isArray(params) || params.length < 2) {
      throw new PaymasterRpcError(
        RPC_INVALID_PARAMS,
        "Paymaster RPC params must be [userOperation, entryPoint, chain]",
        {
          reason: "params_invalid",
          method,
        },
      );
    }

    const [userOperation, entryPoint, chainMaybe] = params;

    const quote = await this.quote(
      {
        userOperation,
        sender: isObject(userOperation) ? userOperation.sender : undefined,
        entryPoint,
        chain: chainMaybe,
        token: "USDC",
      },
      method === "pm_getPaymasterStubData" ? "stub" : "final",
    );

    return {
      paymaster: quote.paymaster,
      paymasterData: quote.paymasterData,
      paymasterAndData: quote.paymasterAndData,
      callGasLimit: quote.callGasLimit,
      verificationGasLimit: quote.verificationGasLimit,
      preVerificationGas: quote.preVerificationGas,
      paymasterVerificationGasLimit: quote.paymasterVerificationGasLimit,
      paymasterPostOpGasLimit: quote.paymasterPostOpGasLimit,
      quoteId: quote.quoteId,
      token: quote.token,
      tokenAddress: quote.tokenAddress,
      maxTokenCost: quote.maxTokenCost,
      maxTokenCostMicros: quote.maxTokenCostMicros,
      validUntil: quote.validUntil,
      isStub: method === "pm_getPaymasterStubData",
      ...(quote.gasPriceGuidance !== undefined ? { gasPriceGuidance: quote.gasPriceGuidance } : {}),
    };
  }
}
